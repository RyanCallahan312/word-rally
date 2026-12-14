import { namespaceAt } from "@alchemy.run/rivet";
import {
  Admission,
  Code,
  Connection,
  Failure,
  Grant,
} from "@word-rally/core/protocol";
import type {
  AdmissionData,
  FailureData,
  GrantData,
} from "@word-rally/core/protocol";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Effect, Layer, Redacted, Result, Schema } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import type { HttpServerRequest } from "effect/http";
import {
  FetchHttpClient,
  Headers,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpServerResponse,
} from "effect/http";

import { proof } from "../rooms/broker.ts";
import type { GameRoom } from "../rooms/rooms.ts";

export const Bindings = Schema.Struct({
  RIVET_ENDPOINT: Schema.NonEmptyString,
  RIVET_NAMESPACE: Schema.NonEmptyString,
  RIVET_POOL: Schema.NonEmptyString,
  RIVET_TOKEN: Schema.RedactedFromValue(Schema.NonEmptyString),
  RIVET_ACTOR: Schema.NonEmptyString,
  TRANSPORT: Schema.Literals(["direct", "relay"]),
});

type Settings = typeof Bindings.Type;

const relay = Schema.is(Bindings.fields.TRANSPORT.pick(["relay"]));

export const rooms = (env: Settings) =>
  namespaceAt<GameRoom>(env.RIVET_ACTOR, {
    endpoint: env.RIVET_ENDPOINT,
    namespace: env.RIVET_NAMESPACE,
    pool: env.RIVET_POOL,
    token: Redacted.value(env.RIVET_TOKEN),
  });

const list = Schema.Struct({
  actors: Schema.Array(
    Schema.Struct({
      actor_id: Schema.NonEmptyString,
      namespace: Schema.String,
      name: Schema.String,
      key: Schema.NullOr(Schema.String),
      destroy_ts: Schema.NullOr(Schema.Int),
      pool: Schema.String,
    })
  ),
});

const token = Schema.Struct({ token: Schema.NonEmptyString });

const api = (env: Settings, request: HttpClientRequest.HttpClientRequest) =>
  request.pipe(
    HttpClientRequest.bearerToken(env.RIVET_TOKEN),
    HttpClientRequest.setUrlParams({ namespace: env.RIVET_NAMESPACE }),
    HttpClient.execute,
    Effect.flatMap(HttpClientResponse.filterStatusOk)
  );

const resolve = Effect.fn("Admission.resolve")(function* resolve(
  env: Settings,
  code: string
) {
  const { actors } = yield* api(
    env,
    HttpClientRequest.get(`${env.RIVET_ENDPOINT}/actors`, {
      urlParams: { name: env.RIVET_ACTOR, key: code },
    })
  ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(list)));

  const [actor] = actors;

  if (
    actors.length === 1 &&
    actor &&
    actor.key === code &&
    actor.name === env.RIVET_ACTOR &&
    actor.namespace === env.RIVET_NAMESPACE &&
    actor.pool === env.RIVET_POOL &&
    actor.destroy_ts === null
  ) {
    return actor.actor_id;
  }
});

const connect = Effect.fn("Admission.connect")(function* connect(
  env: Settings,
  grant: GrantData,
  id: string
) {
  if (relay(env.TRANSPORT)) {
    return Connection.make({
      ...grant,
      url: `/api/rooms/${grant.code}/socket`,
      protocols: [],
    });
  }

  const body = {
    namespace: env.RIVET_NAMESPACE,
    duration: 60,
    grants: [
      { resource: "actor_gateway", target: { id }, operations: ["read"] },
    ],
  };

  const request = yield* HttpClientRequest.post(
    `${env.RIVET_ENDPOINT}/auth/tokens`
  ).pipe(HttpClientRequest.bodyJson(body));

  const jwt = yield* api(env, request).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(token))
  );

  const url = new URL(
    `/gateway/${encodeURIComponent(id)}/websocket/socket`,
    env.RIVET_ENDPOINT
  );

  url.protocol = url.protocol.replace("http", "ws");
  url.searchParams.set("rvt-namespace", env.RIVET_NAMESPACE);

  return Connection.make({
    ...grant,
    url: url.href,
    protocols: ["rivet", `rivet_token.${jwt.token}`],
  });
});

const randomCode = Effect.gen(function* randomCode() {
  const random = yield* SecureRandom.SecureRandom;

  const letters = [...(yield* random.randomBytes(10))]
    .filter((n) => n < 234)
    .slice(0, 4)
    .map((n) => String.fromCodePoint(65 + (n % 26)))
    .join("");

  return Schema.is(Code)(letters) ? letters : undefined;
});

const headers = { "cache-control": "no-store" };

const denied = (error: FailureData, status = 400) =>
  HttpServerResponse.jsonUnsafe(error, { headers, status });

const reserve = Effect.fn("Admission.reserve")(function* reserve(
  env: Settings,
  request: AdmissionData,
  requested?: typeof Code.Type
) {
  const broker = yield* proof(env.RIVET_TOKEN);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = requested ?? (yield* randomCode);

    if (!code) {
      continue;
    }

    const existing = requested ? yield* resolve(env, code) : undefined;

    if (requested && !existing) {
      return denied("Unknown room", 404);
    }

    const raw = yield* rooms(env).getByName(code).admit(broker, request);

    const grant = yield* Schema.decodeEffect(Schema.Union([Grant, Failure]))(
      raw
    );

    if (Schema.is(Failure)(grant)) {
      if (!requested && Schema.is(Failure.pick(["Room exists"]))(grant)) {
        continue;
      }

      return denied(grant, 409);
    }

    const id = existing ?? (yield* resolve(env, code));

    if (!id || code !== grant.code) {
      return denied("Try again", 503);
    }

    const connection = yield* connect(env, grant, id);

    return HttpServerResponse.jsonUnsafe(connection, { headers, status: 200 });
  }

  return denied("Try again", 503);
});

const route =
  /^\/api\/rooms(?:\/(?<code>[A-Z]{4})\/(?<action>admissions|socket))?$/u;

const json = Schema.fromJsonString(Admission);
const post = Schema.is(Schema.Literal("POST"));
const socket = Schema.is(Schema.Literal("socket"));
const upgrade = Schema.is(Schema.Literal("websocket"));

const services = Layer.mergeAll(
  FetchHttpClient.layer,
  Digest.layerWebCrypto,
  SecureRandom.layerWebCrypto
);

export const handle = Effect.fn("Admission.handle")(
  function* handle(
    req: HttpServerRequest.HttpServerRequest,
    env: Settings,
    origin: string
  ) {
    const match = route.exec(req.url);

    if (!match) {
      return HttpServerResponse.empty({ status: 404 });
    }

    if (req.headers["origin"] !== origin) {
      return denied("Unauthorized", 403);
    }

    const code = match.groups?.["code"];

    if (socket(match.groups?.["action"])) {
      if (
        !relay(env.TRANSPORT) ||
        !Schema.is(Code)(code) ||
        !upgrade(req.headers["upgrade"]?.toLowerCase())
      ) {
        return denied("Unauthorized", 403);
      }

      if (!(yield* resolve(env, code))) {
        return denied("Unknown room", 404);
      }

      const clean = req.modify({
        url: "/socket",
        headers: Headers.fromInput({ upgrade: "websocket" }),
      });

      return yield* rooms(env)
        .getByName(code)
        .fetch(clean)
        .pipe(Effect.provide(RuntimeContext.phantom));
    }

    if (
      !post(req.method) ||
      !req.headers["content-type"]?.startsWith("application/json") ||
      Number(req.headers["content-length"]) > 1024
    ) {
      return denied("Invalid input");
    }

    const text = yield* req.text;
    const parsed = Schema.decodeResult(json)(text);

    if (text.length > 1024 || Result.isFailure(parsed)) {
      return denied("Invalid input");
    }

    const request = parsed.success;

    if (Admission.guards.Create(request)) {
      return code ? denied("Invalid input") : yield* reserve(env, request);
    }

    return Schema.is(Code)(code)
      ? yield* reserve(env, request, code)
      : denied("Invalid input");
  },
  (task) =>
    task.pipe(
      Effect.provide(services),
      // Compat: Workers support manual redirects. Reject any non-2xx response before decoding.
      Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "manual",
      }),
      Effect.orElseSucceed(() => denied("Try again", 503))
    )
);
