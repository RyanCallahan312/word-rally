/**
 * The public Worker in src/cloudflare/gateway.ts and admission.ts gives
 * browsers only same-origin room connections. At fetch settlement we check
 * both the public response and the complete private GameRoom call transcript.
 *
 * ```
 * GET /health                     // → healthy only for PING.info("PING")
 * POST /api/rooms                 // → host connection within five draws
 * POST /api/rooms/ABCD/admissions // → connection, 404 unknown or 409 refusal
 * GET /api/rooms/ABCD/socket      // → GameRoom's /socket response on upgrade
 * ```
 *
 * Can a collision on the fourth draw hide an earlier unusable draw? Both
 * spend the same budget. Only a collision permits retry after an RPC;
 * a mismatched code could bind a different room and must fail privately.
 *
 * For every compiled Gateway the custom domain routes /api/* and /health
 * to the bound Worker before static assets, as required by Cloud deployments.
 * For every public GET the root describes the service, only /health probes
 * PING, and unknown paths return 404. Other public methods get 405.
 * For every admission the origin, POST action, JSON media type and wire
 * envelope must agree before any RPC. Both declared and actual UTF-8
 * lengths must fit 1024 bytes; padding and multibyte characters count.
 * An oversized stream must be cancelled at the first excess chunk.
 * For every Create at most five draws can be spent, skipping reserved
 * codes and insufficient unbiased letters. A named room gets one call.
 * For every grant the socket URL is relative, with no secrets or protocols.
 * Unknown room gets 404, other refusals 409, internal failures a generic 503.
 * For every upgrade only same-origin GET with a valid code and WebSocket
 * header may reach /socket. No caller credentials cross that boundary.
 * Aborting during a binding call interrupts it without an HTTP fallback.
 *
 * Constructed requests vary whitespace, entropy, collisions and replies.
 * The model counts the collision prefix and predicts the binding names,
 * arguments and responses. The driver records every draw and binding call,
 * including the rewritten request, and suspends RPCs at an abort barrier.
 * Scripted socket refusals exercise forwarding; live frames, persistence
 * and entropy quality belong to other boundaries.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { OraclePropertyOptions } from "@tanstack/oracles";
import { Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import { RpcCallError } from "alchemy/Rpc";
import { Stage } from "alchemy/Stage";
import { inMemoryState } from "alchemy/State";
import {
  ConfigProvider,
  Context,
  Predicate,
  Deferred,
  Effect,
  Exit,
  Layer,
  Result,
  Schema,
} from "effect";
import { SecureRandom } from "effect/crypto";
import {
  Headers as HttpHeaders,
  HttpServerRequest,
  HttpServerResponse,
  HttpServerError,
} from "effect/http";
import * as fc from "fast-check";

import type { RoomNamespace } from "../src/cloudflare/admission.ts";
import { loadModule } from "./support/load-module.ts";

const worker = await loadModule(import("../src/cloudflare/gateway.ts"));

const origin = "https://game.test";
const rooms = "/api/rooms";
const admission = `${rooms}/ABCD/admissions`;
const socket = `${rooms}/ABCD/socket`;
const json = "application/json";

const Wire = Schema.TaggedUnion({
  Join: { name: Schema.String },
  Create: {},
  Resume: { credential: Schema.String },
});

const join = Wire.cases.Join.make({ name: "Ada" });
const create = Wire.cases.Create.make({});
const resume = Wire.cases.Resume.make({ credential: "returning" });

const ExchangeSchema = Schema.Struct({
  path: Schema.String,
  source: Schema.Literals(["web", "proxy", "stream"]),
  method: Schema.String,
  origin: Schema.String,
  mime: Schema.String,
  body: Schema.String,
  length: Schema.String,
  upgrade: Schema.String,
  reply: Schema.Literals([
    "grant",
    "Room full",
    "Room exists",
    "Unknown room",
    "mismatch",
    "malformed",
    "failure",
  ]),
  abort: Schema.Boolean,
  ping: Schema.Literals(["PING", "PONG", "error"]),
  collisions: Schema.Int,
  letter: Schema.Int,
  firstDraw: Schema.Literals(["letters", "reserved", "short", "threshold"]),
});

type Exchange = typeof ExchangeSchema.Type;

const base: Exchange = {
  path: admission,
  source: "web",
  method: "POST",
  origin,
  mime: json,
  body: JSON.stringify(join),
  length: "",
  upgrade: "",
  reply: "grant",
  abort: false,
  ping: "PING",
  collisions: 0,
  letter: 0,
  firstDraw: "letters",
};

const upgradeRequest = {
  path: socket,
  method: "GET",
  upgrade: "WebSocket",
} as const;

const opening = { path: rooms, body: JSON.stringify(create) };
const health = { path: "/health", method: "GET" };

const payload = (bytes: number, wide = false) => {
  const prefix = JSON.stringify({ ...resume, padding: "" });
  const count = bytes - prefix.length;

  return JSON.stringify({
    ...resume,
    padding: wide
      ? "é".repeat(Math.floor(count / 2)) + " ".repeat(count % 2)
      : " ".repeat(count),
  });
};

const failure = (method: string) =>
  Effect.fail(new RpcCallError({ method, cause: "binding secret" }));

const drive = async (
  plan: Exchange,
  observe: Parameters<OraclePropertyOptions<Exchange, unknown>["driver"]>[1]
) => {
  const calls: unknown[] = [];

  const headers = new Headers({
    cookie: "private",
    authorization: "caller",
    "cf-access-jwt-assertion": "access-secret",
  });

  for (const [name, value] of Object.entries({
    origin: plan.origin,
    "content-type": plan.mime,
    "content-length": plan.source === "proxy" ? "" : plan.length,
    upgrade: plan.upgrade,
  })) {
    if (value) {
      headers.set(name, value);
    }
  }

  const controller = new AbortController();
  const entered = Deferred.makeUnsafe<undefined>();
  const release = Deferred.makeUnsafe<undefined>();
  let interrupted = false;

  // A reverse proxy can supply the declared length independently of the
  // underlying stream. Pulling past the first excess chunk is observable
  // even when the final response would also have been 400.
  const chunks = [new TextEncoder().encode(plan.body), new Uint8Array([32])];
  const streamed = plan.source === "stream";

  const body = streamed
    ? new ReadableStream<Uint8Array>(
        {
          pull(stream) {
            const chunk = chunks.shift();

            if (chunk) {
              stream.enqueue(chunk);
            } else {
              stream.close();
            }
          },
          cancel() {
            calls.push({ target: "cancel" });
          },
        },
        { highWaterMark: 0 }
      )
    : plan.body;

  const init = {
    signal: controller.signal,
    method: plan.method,
    headers,
    body: plan.method === "GET" ? null : body,
    duplex: "half" as const,
  };

  const request = new Request(origin + plan.path, init);

  if (!plan.mime) {
    request.headers.delete("content-type");
  }

  let draw = 0;

  const entropy = (size: number) => {
    calls.push({ target: "draw", size });

    if (draw > 5) {
      throw new Error("unbounded draws");
    }

    const bytes = new Uint8Array(size);
    bytes.fill((plan.letter + draw) % 26);

    if (draw === 0) {
      if (plan.firstDraw === "reserved") {
        bytes.set([15, 8, 13, 6]);
      }

      if (plan.firstDraw === "short") {
        bytes.fill(255, 3);
      }

      if (plan.firstDraw === "threshold") {
        bytes.set([234, 233, 26, 1, 2]);
      }
    }

    draw += 1;

    return bytes;
  };

  let attempts = 0;

  const pause = plan.abort
    ? Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.onExit((exit) =>
          Effect.sync(() => {
            interrupted = Exit.hasInterrupts(exit);
          })
        )
      )
    : Effect.void;

  const namespace: RoomNamespace = {
    getByName: (name) => ({
      info: (code) => {
        calls.push({ target: "info", name, code });

        return pause.pipe(
          Effect.andThen(
            plan.ping === "error"
              ? failure("info")
              : Effect.succeed({ roomCode: plan.ping })
          )
        );
      },
      admit: (code, input) => {
        calls.push({ target: "admit", name, code, input });
        attempts += 1;

        if (plan.reply === "failure") {
          return failure("admit");
        }

        const reply = attempts <= plan.collisions ? "Room exists" : plan.reply;

        const grant = {
          code: reply === "mismatch" ? "WXYZ" : code,
          credential: "secret",
          ticket: "once",
          player: plan.path === rooms ? null : "Ada",
        };

        const data = reply === "grant" || reply === "mismatch" ? grant : reply;

        return pause.pipe(Effect.as(data));
      },
      fetch: (req) => {
        calls.push({
          target: "fetch",
          name,
          method: req.method,
          url: req.originalUrl,
          path: req.url,
          headers: { ...req.headers },
        });

        if (plan.reply === "failure") {
          return Effect.fail(
            new HttpServerError.HttpServerError({
              reason: new HttpServerError.InternalError({
                request: req,
                cause: "binding secret",
              }),
            })
          );
        }

        return Effect.succeed(
          plan.reply === "Unknown room"
            ? HttpServerResponse.jsonUnsafe("Unknown room", {
                status: 404,
                headers: { "cache-control": "no-store" },
              })
            : HttpServerResponse.empty({ status: 426 })
        );
      },
    }),
  };

  let response;

  try {
    const { makeGateway } = await Effect.runPromise(worker);

    const random = Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make(entropy)
    );

    const raw = HttpServerRequest.fromWeb(request);

    const incoming =
      plan.source === "proxy"
        ? raw.modify({
            headers: HttpHeaders.set(
              raw.headers,
              "content-length",
              plan.length
            ),
          })
        : raw;

    const pending = Effect.runPromise(
      makeGateway(namespace, random).fetch.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, incoming)
      ),
      { signal: request.signal }
    );

    // Wait for the RPC to suspend, not for wall time. A mutant that skips
    // the RPC can settle first; one ignoring abort gets the ordinary reply.
    if (plan.abort) {
      await Effect.runPromise(
        Effect.raceFirst(
          Deferred.await(entered),
          Effect.exit(
            Effect.tryPromise({ try: async () => await pending, catch: String })
          )
        )
      );
      controller.abort();
      Deferred.doneUnsafe(release, Effect.undefined);
    }

    const result = HttpServerResponse.toWeb(await pending);
    const text = await result.text();
    response = {
      status: result.status,
      body:
        text === ""
          ? null
          : Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(text),
      media:
        result.headers.get("content-type")?.split(";").at(0)?.toLowerCase() ??
        null,
      cache: result.headers.get("cache-control"),
      allow: result.headers.get("allow"),
    };
  } catch (error) {
    response = controller.signal.aborted
      ? { interrupted }
      : { rejected: String(error) };
  }

  observe("settled", { calls, response });
};

const answer = (
  calls: unknown[],
  status: number,
  body: Schema.Json = null
) => ({
  calls,
  response: {
    status,
    body,
    media: body === null ? null : json,
    cache: body === null ? null : "no-store",
    allow: status === 405 ? "GET" : null,
  },
});

const unavailable = (calls: unknown[]) => answer(calls, 503, "Try again");
const denied = () => answer([], 403, "Unauthorized");
const invalid = () => answer([], 400, "Invalid input");

const publicRoute = (p: Exchange) => {
  if (p.method !== "GET") {
    return answer([], 405);
  }

  if (p.path === "/") {
    return answer([], 200, { service: "word-rally", health: "/health" });
  }

  if (p.path !== "/health") {
    return answer([], 404);
  }

  const ok = p.ping === "PING";
  const calls = [{ target: "info", name: "PING", code: "PING" }];

  return p.abort
    ? { calls, response: { interrupted: true } }
    : answer(calls, ok ? 200 : 503, { ok });
};

// A collision prefix and at most one unusable first draw determine exactly
// which names can be contacted. The candidate letters come from the history.
const reserve = (p: Exchange, input: typeof Wire.Type) => {
  const creating = p.path === rooms;
  const calls: unknown[] = [];

  const skipped =
    creating && ["reserved", "short"].includes(p.firstDraw) ? 1 : 0;

  const needed = skipped + p.collisions + 1;
  let code = "ABCD";

  for (let i = 0; i < Math.min(5, needed); i += 1) {
    if (creating) {
      calls.push({ target: "draw", size: 10 });

      if (i < skipped) {
        continue;
      }

      code =
        i === 0 && p.firstDraw === "threshold"
          ? "ZABC"
          : String.fromCodePoint(65 + ((p.letter + i) % 26)).repeat(4);
    }

    calls.push({ target: "admit", name: code, code, input });
  }

  if (p.abort) {
    return { calls, response: { interrupted: true } };
  }

  if (needed > 5 || ["mismatch", "malformed", "failure"].includes(p.reply)) {
    return unavailable(calls);
  }

  if (p.reply !== "grant") {
    return answer(calls, p.reply === "Unknown room" ? 404 : 409, p.reply);
  }

  return answer(calls, 200, {
    code,
    credential: "secret",
    ticket: "once",
    player: creating ? null : "Ada",
    protocols: [],
    url: `/api/rooms/${code}/socket`,
  });
};

const forward = (p: Exchange) => {
  const calls = [
    {
      target: "fetch",
      name: "ABCD",
      method: "GET",
      url: `${origin}/socket`,
      path: "/socket",
      headers: { upgrade: "websocket" },
    },
  ];

  if (p.reply === "failure") {
    return unavailable(calls);
  }

  return p.reply === "Unknown room"
    ? answer(calls, 404, "Unknown room")
    : answer(calls, 426);
};

// The grammar supplies canonical wire bodies and their padded forms.
// Identify them independently of the production codecs and route parser.
const predict = (p: Exchange) => {
  if (!p.path.startsWith("/api/")) {
    return publicRoute(p);
  }

  if (
    ![
      rooms,
      admission,
      socket,
      "/api/rooms/PING/admissions",
      "/api/rooms/PING/socket",
    ].includes(p.path)
  ) {
    return answer([], 404);
  }

  if (p.origin !== origin) {
    return denied();
  }

  if (p.path.endsWith("/socket")) {
    return p.path === socket &&
      p.method === "GET" &&
      p.upgrade.toLowerCase() === "websocket"
      ? forward(p)
      : denied();
  }

  if (
    p.method !== "POST" ||
    p.mime.split(";").at(0)?.trim().toLowerCase() !== json ||
    Number(p.length) > 1024 ||
    new TextEncoder().encode(p.body).length > 1024
  ) {
    return p.source === "stream"
      ? answer([{ target: "cancel" }], 400, "Invalid input")
      : invalid();
  }

  const parsed = Schema.decodeResult(Schema.fromJsonString(Wire))(p.body);

  if (Result.isFailure(parsed)) {
    return invalid();
  }

  const match = Wire.guards.Create(parsed.success) ? rooms : admission;

  return p.path === match ? reserve(p, parsed.success) : invalid();
};

const Settlement = Schema.Struct({
  calls: Schema.Array(Schema.Struct({ target: Schema.String })),
  response: Schema.Struct({
    status: Schema.optional(Schema.Int),
    interrupted: Schema.optional(Schema.Boolean),
    body: Schema.optional(Schema.Unknown),
  }),
});

const isSettlement = Schema.is(Settlement);

const invalidRoutes = (p: Exchange, body: string, badInput: boolean) => ({
  get: badInput && p.method === "GET",
  put: badInput && p.method === "PUT" && body !== "{",
  malformed: badInput && p.method === "POST" && body === "{",
  wrongMethodMalformed: badInput && p.method === "PUT" && body === "{",
  schema: badInput && body === "{}",
});

const evidence = (p: Exchange, { calls, response }: typeof Settlement.Type) => {
  const targets = calls.map((call) => call.target);
  const attempts = targets.filter((target) => target === "admit").length;
  const bytes = new TextEncoder().encode(p.body).length;
  const { status } = response;

  return {
    status,
    attempts,
    bytes,
    body: p.body.trim(),
    wide: bytes > p.body.length,
    interrupted: response.interrupted === true,
    ping: targets.includes("info"),
    cancelled: targets.includes("cancel"),
    admitted: attempts > 0,
    singleGrant: attempts === 1 && status === 200,
    upgrade: targets.includes("fetch"),
    forbidden: status === 403 && !calls.length,
    badInput: status === 400 && !calls.length,
  };
};

// Each construction fixes the distinguishing request, not the draw or body
// padding. Shrinking removes irrelevant entropy and whitespace variation.
const campaign = (
  id: string,
  statement: string,
  variants: Record<string, Partial<Exchange>>,
  classify: (
    p: Exchange,
    observed: ReturnType<typeof evidence>
  ) => Record<string, boolean>
) => {
  const states = Object.keys(variants);

  const arbitrary = fc.record({
    prefix: fc.integer({ min: 0, max: 8 }),
    suffix: fc.integer({ min: 0, max: 8 }),
    padding: fc.integer({ min: 0, max: 1100 }),
    state: fc.constantFrom(...states),
    letter: fc.integer({ min: 0, max: 25 }),
  });

  oracleProperty({
    id,
    owns: [
      "src/cloudflare/admission.ts",
      "src/cloudflare/gateway.ts#makeGateway",
    ],
    law: {
      statement,
      authority:
        "README.md Cloud deployments; test/cloudflare.test.ts; core protocol/wire.ts; RFC 9110 §8.3.1 and RFC 6455 §4.2.1.",
      limits:
        "Scripted upstream replies, canonical request schemas, no live frames or timeouts. No malformed-length policy for small bodies.",
    },
    histories: {
      arbitrary,
      states,
      runs: 25,
      fixedSeeds: [4229],

      constructed: states.map((state) => ({
        name: state,
        enters: [state],
        build: (
          sample: typeof arbitrary extends fc.Arbitrary<infer H> ? H : never
        ) => ({
          ...sample,
          state,
        }),
      })),
    },
    resolve: ({ state, letter, padding, prefix, suffix }) => {
      const settings = { ...base, ...variants[state] };

      let { body } = settings;

      if (body === JSON.stringify(resume) && settings.path === admission) {
        body += " ".repeat(padding);
      } else if (
        !settings.length &&
        !body.includes("padding") &&
        body !== "{"
      ) {
        body = " ".repeat(prefix) + body + "\t".repeat(suffix);
      }

      return {
        ...settings,
        body,
        letter,
      };
    },
    reached: (p, trace) => {
      const settled = trace.find(
        (entry) => entry.checkpoint === "settled"
      )?.value;

      if (!isSettlement(settled)) {
        return [];
      }

      const facts = classify(p, evidence(p, settled));

      return states.filter((name) => facts[name] === true);
    },
    model: predict,
    driver: drive,
    // A safe refusal also requires that there was no unauthorized RPC.
    check: (_, trace, expected) =>
      differs("settled", id, trace, [
        { checkpoint: "settled", value: expected },
      ]) ?? pass,
    calibrations: [
      {
        name: "a private failure replaces the public result",
        law: id,
        history: { constructed: "control" },
        corrupt: (trace) =>
          trace.map((entry) => ({
            ...entry,
            value: { calls: [], response: { status: 500, body: "private" } },
          })),
      },
    ],
  });
};

campaign(
  "public-health",
  "For every public request only GET /health probes PING and only PING proves health.",
  {
    control: health,
    interrupted: { ...health, abort: true },
    root: { path: "/", method: "GET" },
    unknown: { path: "/missing", method: "GET" },
    post: { path: "/health" },
    wrong: { ...health, ping: "PONG" },
    failed: { ...health, ping: "error" },
  },
  (p, { ping, status, interrupted }) => ({
    control: ping && status === 200,
    interrupted: ping && interrupted,
    root: p.path === "/" && status === 200,
    unknown: status === 404,
    post: status === 405,
    wrong: ping && p.ping === "PONG" && status === 503,
    failed: ping && p.ping === "error" && status === 503,
  })
);

campaign(
  "admission-route",
  "For every POST the origin and wire action must match a non-reserved room route before RPC.",
  {
    control: {},
    foreignCreate: { ...opening, origin: "https://game.test.bad" },
    foreign: { origin: "https://game.test.bad" },
    missing: { origin: "" },
    get: { method: "GET" },
    put: { method: "PUT" },
    ping: { path: "/api/rooms/PING/admissions" },
    lower: { path: "/api/rooms/abcd/admissions" },
    unknown: { path: "/api/rooms/ABCD" },
    malformed: { body: "{" },
    wrongMethodMalformed: { method: "PUT", body: "{" },
    schema: { body: "{}" },
    createOnJoin: { body: opening.body },
    joinOnCreate: { path: rooms },
    resumeOnCreate: { path: rooms, body: JSON.stringify(resume) },
    resume: { body: JSON.stringify(resume) },
  },
  (p, { status, admitted, body, forbidden, badInput, bytes }) => ({
    control: admitted && body === JSON.stringify(join),
    foreignCreate: forbidden && p.path === rooms,
    foreign: forbidden && p.path === admission && p.origin !== "",
    missing: forbidden && !p.origin,
    ...invalidRoutes(p, body, badInput),
    ping: status === 400 && p.path.includes("PING"),
    lower: status === 404 && p.path.includes("abcd"),
    unknown: status === 404 && p.path.endsWith("ABCD"),
    createOnJoin: badInput && body === opening.body,
    joinOnCreate: badInput && p.path === rooms && body === JSON.stringify(join),
    resumeOnCreate:
      badInput && p.path === rooms && body === JSON.stringify(resume),
    resume:
      p.path === admission &&
      body === JSON.stringify(resume) &&
      (admitted || (bytes > 1024 && badInput)),
  })
);

campaign(
  "json-type",
  "For every admission only the case-insensitive application/json media type permits RPC.",
  {
    control: { mime: "application/json; charset=utf-8" },
    missing: { mime: "" },
    plain: { mime: "text/plain" },
    evil: { mime: "application/jsonevil" },
    mixedCase: { mime: "Application/JSON" },
    whitespace: { mime: "Application/JSON \t; charset=utf-8" },
    nearMiss: { mime: "application/json+other; charset=utf-8" },
  },
  (p, { admitted, badInput }) => ({
    control: admitted && p.mime.startsWith("application/json;"),
    missing: badInput && !p.mime,
    plain: badInput && p.mime === "text/plain",
    evil: badInput && p.mime.endsWith("evil"),
    mixedCase: admitted && p.mime === "Application/JSON",
    whitespace: admitted && p.mime.includes("\t"),
    nearMiss: badInput && p.mime.includes("+other"),
  })
);

campaign(
  "byte-budget",
  "For every admission a declared or actual body above 1024 bytes prevents RPC and an oversized stream is cancelled even without a usable length.",
  {
    control: { body: payload(1024), length: "1024" },
    declared: { length: "1025" },
    proxy: { length: "1025", source: "proxy" },
    stream: { body: payload(1025, true), source: "stream" },
    ascii: { body: payload(1025) },
    wideLimit: { body: payload(1024, true) },
    missing: { body: payload(1025, true) },
    nan: { body: payload(1025, true), length: "NaN" },
    underreported: { body: payload(1025, true), length: "1000" },
  },
  (p, { admitted, badInput, bytes, wide, status, cancelled }) => ({
    control: admitted && bytes === 1024 && !wide,
    declared: badInput && Number(p.length) > 1024 && bytes < 1024,
    proxy: badInput && p.source === "proxy",
    stream: status === 400 && cancelled,
    ascii: badInput && bytes > 1024 && !wide,
    wideLimit: admitted && bytes === 1024 && wide,
    missing: badInput && wide && !p.length,
    nan: badInput && wide && Number.isNaN(Number(p.length)),
    underreported:
      badInput && wide && Number(p.length) > 0 && Number(p.length) < bytes,
  })
);

campaign(
  "create-budget",
  "For every Create skip unusable draws, retry only collisions within five attempts and resolve only after a grant.",
  {
    control: opening,
    interrupted: { ...opening, abort: true },
    reserved: { ...opening, firstDraw: "reserved" },
    short: { ...opening, firstDraw: "short" },
    threshold: { ...opening, firstDraw: "threshold" },
    once: { ...opening, collisions: 1 },
    last: { ...opening, collisions: 4 },
    exhausted: { ...opening, collisions: 5 },
    reservedThenFullBudget: {
      ...opening,
      firstDraw: "reserved",
      collisions: 4,
    },
    shortThenLastGrant: { ...opening, firstDraw: "short", collisions: 3 },
    afterConflict: { ...opening, collisions: 1, reply: "Room full" },
    refused: { ...opening, reply: "Room full" },
    mismatch: { ...opening, reply: "mismatch" },
  },
  (p, { status, interrupted, singleGrant, attempts }) => ({
    control: singleGrant && p.firstDraw === "letters",
    interrupted: attempts === 1 && interrupted,
    reserved: singleGrant && p.firstDraw === "reserved",
    short: singleGrant && p.firstDraw === "short",
    threshold: singleGrant && p.firstDraw === "threshold",
    once: status === 200 && attempts === 2,
    last: status === 200 && attempts === 5,
    exhausted: status === 503 && attempts === 5,
    reservedThenFullBudget:
      status === 503 && attempts === 4 && p.firstDraw === "reserved",
    shortThenLastGrant:
      status === 200 && attempts === 4 && p.firstDraw === "short",
    afterConflict: status === 409 && attempts === 2,
    refused: status === 409 && attempts === 1,
    mismatch: status === 503 && p.reply === "mismatch",
  })
);

campaign(
  "binding-reply",
  "For every admission, return a same-origin connection only for a matching grant, 404 for Unknown room, 409 for other refusals, and a private 503 for binding or protocol errors.",
  {
    control: {},
    missing: { reply: "Unknown room" },
    full: { reply: "Room full" },
    collision: { reply: "Room exists" },
    malformed: { reply: "malformed" },
    failure: { reply: "failure" },
    mismatch: { reply: "mismatch" },
  },
  (p, { singleGrant, attempts, status }) => ({
    control: singleGrant,
    missing: attempts === 1 && status === 404,
    full: attempts === 1 && status === 409 && p.reply === "Room full",
    collision: attempts === 1 && status === 409 && p.reply === "Room exists",
    malformed: attempts === 1 && status === 503 && p.reply === "malformed",
    failure: attempts === 1 && status === 503 && p.reply === "failure",
    mismatch: attempts === 1 && status === 503 && p.reply === "mismatch",
  })
);

campaign(
  "socket-gate",
  "For every same-origin WebSocket GET with a valid room code forward only upgrade to the named room's /socket, preserving its response and hiding binding failures.",
  {
    control: upgradeRequest,
    missing: { ...upgradeRequest, upgrade: "" },
    wrong: { ...upgradeRequest, upgrade: "h2c" },
    foreign: { ...upgradeRequest, origin: "null" },
    ping: { ...upgradeRequest, path: "/api/rooms/PING/socket" },
    unknown: { ...upgradeRequest, reply: "Unknown room" },
    failure: { ...upgradeRequest, reply: "failure" },
    missingOrigin: { ...upgradeRequest, origin: "" },
    post: { ...upgradeRequest, method: "POST" },
    put: { ...upgradeRequest, method: "PUT" },
    query: { ...upgradeRequest, path: `${socket}?ticket=private` },
  },
  (p, { status, forbidden, upgrade }) => ({
    control: upgrade && status === 426,
    missing: forbidden && !p.upgrade,
    wrong: forbidden && p.upgrade === "h2c",
    foreign: forbidden && p.origin === "null",
    ping: forbidden && p.path.includes("PING"),
    unknown: upgrade && status === 404,
    failure: upgrade && status === 503,
    missingOrigin: forbidden && !p.origin,
    post: forbidden && p.method === "POST",
    put: forbidden && p.method === "PUT",
    query: !upgrade && status === 404 && p.path.includes("?"),
  })
);

// The in-memory stack materializes exports and bindings without a deploy.
// A Worker that serves the SPA instead of invoking fetch on /api or /health
// cannot implement the same-origin contract, even if makeGateway works alone.
const routes = [
  "/health",
  "/api/rooms",
  "/api/rooms/ABCD/socket",
  "/index.html",
] as const;

const routingLaw = "compiled admission routes";

type WorkerFetch = (
  request: Request,
  env: Readonly<Record<string, never>>,
  ctx: Readonly<Record<string, never>>
) => object;

const WorkerProps = Schema.Struct({
  main: Schema.String,
  name: Schema.String,
  domain: Schema.String,
  workersDev: Schema.Boolean,
  assets: Schema.Struct({
    directory: Schema.String,
    runWorkerFirst: Schema.Array(Schema.String),
    headers: Schema.String,
  }),
  compatibility: Schema.Struct({
    date: Schema.String,
    flags: Schema.Array(Schema.String),
  }),
  exports: Schema.Struct({
    default: Schema.Struct({
      fetch: Schema.declare((value): value is WorkerFetch =>
        Predicate.isFunction(value)
      ),
    }),
    GameRoom: Schema.Struct({ kind: Schema.String }),
  }),
});

oracleProperty({
  id: "compiled-gateway",
  owns: ["src/cloudflare/gateway.ts"],
  law: {
    statement:
      "For every production Gateway the custom domain routes health and room requests to a Worker with a bound GameRoom, ahead of the static web assets.",
    authority:
      "README.md Cloud deployments; test/alchemy.test.ts Gateway declaration and hosted GameRoom contract.",
    limits:
      "Offline compilation and declared routes, not DNS, edge caching, or a running Worker.",
  },
  histories: { enumerated: routes, states: ["assets", "worker"] },
  reached: (_, trace) =>
    Schema.is(Schema.Struct({ first: Schema.Boolean }))(trace[0]?.value)
      ? [trace[0].value.first ? "worker" : "assets"]
      : [],
  model: (path) => ({
    name: "wordrally-production",
    domain: "wordrally.devryan.io",
    workersDev: false,
    gateway: true,
    malformed: 400,
    directory: "../../apps/web/dist",
    cachePolicy: true,
    first: path !== "/index.html",
    compatibility: { date: "2025-09-02", flags: ["nodejs_compat"] },
    kind: "durableObject",
    binding: {
      type: "durable_object_namespace",
      name: "GameRoom",
      className: "GameRoom",
      remote: null,
    },
  }),
  async driver(path, observe) {
    const compiled = Effect.gen(function* compile() {
      const { default: Gateway } = yield* worker;

      const { resources, bindings } = yield* Stack(
        "word-rally",
        { providers: Cloudflare.providers(), state: inMemoryState() },
        Gateway.pipe(Effect.asVoid)
      );

      const props = yield* Schema.decodeUnknownEffect(WorkerProps)(
        resources["Gateway"]?.Props
      );

      const { assets, compatibility, domain, workersDev, name } = props;

      // Alchemy emits a dispatcher even when no handler registered. Exercise
      // the deployed handler with a request that must fail before any RPC.
      const dispatched: unknown = props.exports.default.fetch(
        new Request(`https://${domain}/api/rooms`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: `https://${domain}`,
          },
          body: "{",
        }),
        {},
        {}
      );

      const [task, services] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([
          Schema.declare(
            (
              value
            ): value is Effect.Effect<
              unknown,
              HttpServerError.HttpServerError,
              Cloudflare.Worker
            > => Effect.isEffect(value)
          ),
          Schema.declare((value): value is Context.Context<Cloudflare.Worker> =>
            Context.isContext(value)
          ),
        ])
      )(dispatched);

      const response = yield* Effect.provideContext(task, services);

      const malformed = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ status: Schema.Finite })
      )(response);

      const bindingEnvelope = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ bindings: Schema.NonEmptyArray(Schema.Unknown) })
      )(bindings["Gateway"]?.find((item) => item.sid === "GameRoom")?.data);

      const binding = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          type: Schema.String,
          name: Schema.String,
          className: Schema.String,
          scriptName: Schema.optional(Schema.String),
        })
      )(bindingEnvelope.bindings[0]);

      return {
        name,
        domain,
        workersDev,
        compatibility,
        malformed: malformed.status,
        gateway: props.main.endsWith("gateway.ts"),
        directory: assets.directory,
        cachePolicy: assets.headers.includes("Cache-Control:"),
        first: assets.runWorkerFirst.some((rule) =>
          rule.endsWith("*")
            ? path.startsWith(rule.slice(0, -1))
            : path === rule
        ),
        kind: props.exports.GameRoom.kind,
        binding: {
          type: binding.type,
          name: binding.name,
          className: binding.className,
          remote: binding.scriptName ?? null,
        },
      };
    }).pipe(
      Effect.provideService(Stage, "production"),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          ALCHEMY_DIR: ".cache/alchemy-test/oracle",
          ALCHEMY_HOME: ".cache/alchemy-test/home",
        })
      ),
      Effect.provide(Alchemist.layer()),
      Effect.scoped
    );

    observe("compiled", await Effect.runPromise(compiled).catch(String));
  },
  check: (_, trace, expected) =>
    differs("compiled", routingLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "serve static assets on the room API",
      law: routingLaw,
      history: { enumerated: 1 },
      corrupt: (trace) =>
        trace.map(({ checkpoint, value }) => ({
          checkpoint,
          value: Predicate.isObject(value) ? { ...value, first: false } : value,
        })),
    },
  ],
});
