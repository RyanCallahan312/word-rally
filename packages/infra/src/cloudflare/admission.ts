import {
  Admission,
  Code,
  Connection,
  Failure,
  Grant,
} from "@word-rally/core/protocol";
import type { AdmissionData, FailureData } from "@word-rally/core/protocol";
import type { RpcCallError } from "alchemy/Rpc";
import { ByteSize, Effect, Result, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import type { HttpServerError } from "effect/http";
import {
  HttpIncomingMessage,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

export interface RoomNamespace<R = never> {
  readonly getByName: (code: string) => {
    readonly admit: (
      code: string,
      request: AdmissionData
    ) => Effect.Effect<unknown, RpcCallError, R>;
    readonly info: (code: string) => Effect.Effect<unknown, RpcCallError, R>;
    readonly fetch: (
      request: HttpServerRequest.HttpServerRequest
    ) => Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      HttpServerError.HttpServerError,
      R
    >;
  };
}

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

export const unavailable = () => denied("Try again", 503);

const reserve = Effect.fn("Admission.reserve")(function* reserve<R>(
  request: AdmissionData,
  namespace: RoomNamespace<R>,
  requested?: typeof Code.Type
) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = requested ?? (yield* randomCode);

    if (!code) {
      continue;
    }

    const raw = yield* namespace.getByName(code).admit(code, request);

    const grant = yield* Schema.decodeUnknownEffect(
      Schema.Union([Grant, Failure])
    )(raw);

    if (Schema.is(Failure)(grant)) {
      if (!requested && Schema.is(Failure.pick(["Room exists"]))(grant)) {
        continue;
      }

      return denied(grant, grant === "Unknown room" ? 404 : 409);
    }

    if (code !== grant.code) {
      return unavailable();
    }

    const connection = Connection.make({
      ...grant,
      url: `/api/rooms/${grant.code}/socket`,
      protocols: [],
    });

    return HttpServerResponse.jsonUnsafe(connection, { headers });
  }

  return unavailable();
});

const route =
  /^\/api\/rooms(?:\/(?<code>[A-Z]{4})\/(?<action>admissions|socket))?$/u;

const json = Schema.fromJsonString(Admission);
const maxBodyBytes = 1024;

const isJson = (contentType = "") => {
  const [media = ""] = contentType.split(";", 1);

  return media.trim().toLowerCase() === "application/json";
};

const get = Schema.is(Schema.Literal("GET"));
const post = Schema.is(Schema.Literal("POST"));
const socket = Schema.is(Schema.Literal("socket"));
const upgrade = Schema.is(Schema.Literal("websocket"));

export const handle = Effect.fn("Admission.handle")(function* handle<R>(
  req: HttpServerRequest.HttpServerRequest,
  namespace: RoomNamespace<R>,
  origin: string
) {
  const match = route.exec(req.url)?.groups;

  if (!match) {
    return HttpServerResponse.empty({ status: 404 });
  }

  if (req.headers["origin"] !== origin) {
    return denied("Unauthorized", 403);
  }

  const { code, action } = match;

  if (socket(action)) {
    if (
      !get(req.method) ||
      !Schema.is(Code)(code) ||
      !upgrade(req.headers["upgrade"]?.toLowerCase())
    ) {
      return denied("Unauthorized", 403);
    }

    // Compat: The native fetch adapter preserves the original URL of a modified request.
    const clean = HttpServerRequest.fromWeb(
      new Request(new URL("/socket", origin).href, {
        headers: { upgrade: "websocket" },
      })
    );

    return yield* namespace.getByName(code).fetch(clean);
  }

  if (
    !post(req.method) ||
    !isJson(req.headers["content-type"]) ||
    Number(req.headers["content-length"]) > maxBodyBytes
  ) {
    return denied("Invalid input");
  }

  const body = yield* req.arrayBuffer.pipe(
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.bytes(maxBodyBytes)
    ),
    Effect.orElseSucceed(() => null)
  );

  if (!body || body.byteLength > maxBodyBytes) {
    return denied("Invalid input");
  }

  const parsed = Schema.decodeResult(json)(new TextDecoder().decode(body));

  if (Result.isFailure(parsed)) {
    return denied("Invalid input");
  }

  const request = parsed.success;

  if (Admission.guards.Create(request)) {
    return code !== undefined && code !== ""
      ? denied("Invalid input")
      : yield* reserve(request, namespace);
  }

  return Schema.is(Code)(code)
    ? yield* reserve(request, namespace, code)
    : denied("Invalid input");
}, Effect.orElseSucceed(unavailable));
