/**
 * gateway.fetch must return public health or a scoped room connection without
 * spending authority on rejected requests. At response settlement this checks
 * both HTTP and the ordered Rivet calls of src/cloudflare/gateway.ts and
 * src/cloudflare/admission.ts.
 *
 * ```ts
 * gateway.fetch(request, env)
 *   // → service metadata or PING health for public GETs
 *   // → 400 or 403 before lookup for invalid admissions
 *   // → a connection or a public failure for a same-origin JSON POST
 *   // → an actor upgrade only for a same-origin relay WebSocket GET
 *   // → 503 without private details when bindings or Rivet fail
 * ```
 *
 * Why can a 550-character Resume exceed the admission budget? A credential
 * plus padding in a JSON object can carry multibyte characters. Content-Length
 * is not always available; the budget is on bytes, not decoded characters.
 *
 * For every public request only GET /health may spend a PING call; only PING
 * proves health. For every admission the origin, method, JSON media type,
 * 1024-byte budget and route must agree before any room call. PING is not a
 * room. For every Create, skip unusable draws; only Room exists retries an RPC, within five draws.
 * For every existing room, lookup must identify one live actor in the right
 * namespace and pool before use. For every grant, direct gets a 60-second
 * single-actor read token and relay gets only a local URL. For every socket
 * only a relay GET upgrade can reach that actor, without caller credentials.
 * For every unavailable binding or failed API call, return a public failure
 * rather than exposing the cause.
 *
 * For every abort during Create or health RPC, interrupt the pending call
 * and settle without follow-up calls.
 *
 * The request matrix varies one guard at a time around working exchanges.
 * The model predicts the call sequence from scripted replies and entropy;
 * the driver records targets, authority, payloads and public JSON responses.
 * Access assertions belong to the caller and must not cross the relay.
 * A full actor state machine would duplicate seat rules outside this boundary.
 *
 * Limits: the Worker upgrade is represented by an upstream HTTP refusal, not
 * live frames. No timing, entropy quality or actor storage claims.
 * Malformed lengths on small bodies and mixed live/tombstone selection have
 * no specified precedence; oversized bodies and ambiguous live sets do.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { OraclePropertyOptions } from "@tanstack/oracles";
import { Deferred, Effect, Exit, Predicate, Result, Schema } from "effect";
import * as fc from "fast-check";

import { loadModule } from "./support/load-module.ts";
import { workerRuntime } from "./support/worker-runtime.ts";

const worker = await loadModule(import("../src/cloudflare/gateway.ts"));

const origin = "https://game.test";
const endpoint = "https://rivet.test";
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

const broker =
  "9506e8af541e949b5c17ea4dbb5ea71ebf0292886a072cb02b44c6a8db740e1f";

const ExchangeSchema = Schema.Struct({
  path: Schema.String,
  method: Schema.String,
  origin: Schema.String,
  mime: Schema.String,
  body: Schema.String,
  length: Schema.String,
  upgrade: Schema.String,
  transport: Schema.Literals(["direct", "relay"]),
  invalidBinding: Schema.Literals([
    "none",
    "actor",
    "endpoint",
    "pool",
    "namespace",
    "token",
  ]),
  actors: Schema.Literals([
    "live",
    "dead",
    "epoch",
    "nullKey",
    "emptyId",
    "empty",
    "pair",
    "mixed",
    "pool",
    "namespace",
    "name",
    "key",
    "malformed",
    "redirect",
  ]),
  reply: Schema.Literals([
    "grant",
    "Room full",
    "Room exists",
    "mismatch",
    "malformed",
    "failure",
  ]),
  token: Schema.Literals(["valid", "broken", "redirect"]),
  abort: Schema.Boolean,
  ping: Schema.Literals(["PING", "PONG", "error"]),
  collisions: Schema.Int,
  letter: Schema.Int,
  firstDraw: Schema.Literals(["letters", "reserved", "short", "threshold"]),
  id: Schema.String,
});

type Exchange = typeof ExchangeSchema.Type;

const base: Exchange = {
  path: admission,
  method: "POST",
  origin,
  mime: json,
  body: JSON.stringify(join),
  length: "",
  upgrade: "",
  transport: "direct",
  invalidBinding: "none",
  actors: "live",
  reply: "grant",
  token: "valid",
  abort: false,
  ping: "PING",
  collisions: 0,
  letter: 0,
  firstDraw: "letters",
  id: "room",
};

const relay = {
  path: socket,
  method: "GET",
  upgrade: "WebSocket",
  transport: "relay",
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

// The peer has no access to the model's predicted sequence. A wrong key,
// duplicate attempt or extra mint remains visible even if it returns a grant.
const actorsFor = (plan: Exchange, key: string | null) => {
  const live = {
    actor_id: plan.id,
    key,
    namespace: "stage",
    name: "game",
    pool: "east",
    destroy_ts: null,
  };

  const dead = { ...live, actor_id: "old", destroy_ts: 1 };

  return {
    live: [live],
    empty: [],
    dead: [dead],
    epoch: [{ ...dead, destroy_ts: 0 }],
    nullKey: [{ ...live, key: null }],
    emptyId: [{ ...live, actor_id: "" }],
    pair: [live, { ...live, actor_id: "other" }],
    mixed: [dead, live],
    key: [{ ...live, key: "ZZZZ" }],
    name: [{ ...live, name: "other" }],
    namespace: [{ ...live, namespace: "other" }],
    pool: [{ ...live, pool: "other" }],
    malformed: [{}],
    redirect: [live],
  }[plan.actors];
};

const grant = (code: string | null, creating: boolean) => ({
  code,
  credential: "secret",
  ticket: "once",
  player: creating ? null : "Ada",
});

const peer = (plan: Exchange, calls: unknown[]) => {
  let attempts = 0;

  return async (input: Request | string | URL, init?: RequestInit) => {
    const req =
      Predicate.isString(input) || !("method" in input)
        ? new Request(String(input), init)
        : new Request(input, init);

    const url = new URL(req.url);
    const query = Object.fromEntries(url.searchParams);
    const raw = await req.text();
    const body: Schema.Json = raw ? JSON.parse(raw) : null;
    const api = url.pathname === "/actors" || url.pathname === "/auth/tokens";
    calls.push({
      method: req.method,
      target: url.origin + url.pathname,
      query,
      body,
      authorization: req.headers.get("authorization"),
      token: req.headers.get("x-rivet-token"),
      cookie: req.headers.get("cookie"),
      access: req.headers.get("cf-access-jwt-assertion"),
      upgrade: req.headers.get("upgrade"),
      redirect: api ? req.redirect : null,
    });

    if (url.pathname === "/actors") {
      return Response.json(
        { actors: actorsFor(plan, url.searchParams.get("key")) },
        { status: plan.actors === "redirect" ? 302 : 200 }
      );
    }

    if (url.pathname === "/auth/tokens") {
      return Response.json(
        { token: plan.token === "broken" ? "" : "jwt" },
        { status: plan.token === "redirect" ? 307 : 200 }
      );
    }

    if (url.pathname.endsWith("/info")) {
      return Response.json(
        { roomCode: plan.ping },
        { status: plan.ping === "error" ? 500 : 200 }
      );
    }

    if (url.pathname.endsWith("/socket")) {
      return new Response(null, { status: 426 });
    }

    attempts += 1;

    if (attempts <= plan.collisions) {
      return Response.json("Room exists");
    }

    const code = url.searchParams.get("rvt-key");

    const replies = {
      grant: grant(code, plan.path === rooms),
      mismatch: grant("WXYZ", plan.path === rooms),
      malformed: { private: true },
      failure: "private",
      "Room full": "Room full",
      "Room exists": "Room exists",
    };

    return Response.json(replies[plan.reply], {
      status: plan.reply === "failure" ? 500 : 200,
    });
  };
};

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
    "content-length": plan.length,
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

  const request = new Request(origin + plan.path, {
    signal: controller.signal,
    method: plan.method,
    headers,
    body: plan.method === "GET" ? null : plan.body,
  });

  if (!plan.mime) {
    request.headers.delete("content-type");
  }

  let draw = 0;

  const entropy = (size: number) => {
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

  let response;

  try {
    const { default: deployed, makeGateway } = await Effect.runPromise(worker);
    const send = peer(plan, calls);

    // A malformed envelope exercises the deployed composition without any RPC.
    const gateway =
      plan.body === "{" && plan.method === "PUT"
        ? deployed
        : makeGateway(
            workerRuntime(
              (web) =>
                Effect.tryPromise(() => send(web)).pipe(
                  Effect.tap(() => {
                    if (!plan.abort || calls.length !== 1) {
                      return Effect.void;
                    }

                    Deferred.doneUnsafe(entered, Effect.undefined);

                    return Deferred.await(release).pipe(
                      Effect.onExit((exit) =>
                        Effect.sync(() => {
                          interrupted = Exit.hasInterrupts(exit);
                        })
                      )
                    );
                  }),
                  Effect.orElseSucceed((failure) => {
                    calls.push({ rejected: String(failure) });

                    return Response.error();
                  })
                ),
              entropy
            )
          );

    const pending = gateway.fetch(request, {
      RIVET_ACTOR: plan.invalidBinding === "actor" ? "" : "game",
      RIVET_ENDPOINT: plan.invalidBinding === "endpoint" ? "" : endpoint,
      RIVET_POOL: plan.invalidBinding === "pool" ? "" : "east",
      RIVET_NAMESPACE: plan.invalidBinding === "namespace" ? "" : "stage",
      RIVET_TOKEN: plan.invalidBinding === "token" ? "" : "private",
      TRANSPORT: plan.transport,
    });

    // Wait for the RPC to suspend, not for wall time. A mutant that skips
    // the RPC can settle first; one ignoring abort gets the ordinary reply.
    if (plan.abort) {
      await Effect.runPromise(
        Effect.raceFirst(
          Deferred.await(entered),
          Effect.exit(Effect.tryPromise(() => pending))
        )
      );
      controller.abort();
      Deferred.doneUnsafe(release, Effect.undefined);
    }

    const result = await pending;
    const text = await result.text();
    response = {
      status: result.status,
      body: text ? JSON.parse(text) : null,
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

// README's deployment contract gives the direct grant exactly one target.
// RPCs use the broker proof, not the caller's authorization or cookie.
const apiCall = (
  path: string,
  params: Record<string, string>,
  body: Schema.Json = null
) => ({
  target: endpoint + path,
  method: body ? "POST" : "GET",
  query: { namespace: "stage", ...params },
  body,
  authorization: "Bearer private",
  token: null,
  cookie: null,
  access: null,
  upgrade: null,
  redirect: "manual",
});

const actorCall = (code: string, method: string, body: Schema.Json) => ({
  target: `${endpoint}/gateway/game/${method}`,
  method: body ? "POST" : "GET",
  query: {
    "rvt-key": code,
    "rvt-method": "getOrCreate",
    "rvt-namespace": "stage",
    "rvt-runner": "east",
    "rvt-crash-policy": "sleep",
  },
  body,
  authorization: null,
  token: "private",
  cookie: null,
  access: null,
  upgrade: body ? null : "websocket",
  redirect: null,
});

const lookup = (key: string) => apiCall("/actors", { name: "game", key });

const mint = (id: string) =>
  apiCall(
    "/auth/tokens",
    {},
    {
      namespace: "stage",
      duration: 60,
      grants: [
        { resource: "actor_gateway", target: { id }, operations: ["read"] },
      ],
    }
  );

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

  const ok = p.invalidBinding === "none" && p.ping === "PING";

  if (p.abort) {
    return {
      calls: [actorCall("PING", "request/__rpc__/info", [])],
      response: { interrupted: true },
    };
  }

  return answer(
    p.invalidBinding === "none"
      ? [actorCall("PING", "request/__rpc__/info", [])]
      : [],
    ok ? 200 : 503,
    { ok }
  );
};

const connection = (p: Exchange, code: string, calls: unknown[]) => {
  const ticket = {
    code,
    credential: "secret",
    ticket: "once",
    player: p.path === rooms ? null : "Ada",
  };

  if (p.transport === "relay") {
    return answer(calls, 200, {
      ...ticket,
      url: `${rooms}/${code}/socket`,
      protocols: [],
    });
  }

  calls.push(mint(p.id));

  return p.token === "valid"
    ? answer(calls, 200, {
        ...ticket,
        url: `wss://rivet.test/gateway/${encodeURIComponent(p.id)}/websocket/socket?rvt-namespace=stage`,
        protocols: ["rivet", "rivet_token.jwt"],
      })
    : unavailable(calls);
};

// Only one live identity can authorize a connection. A tombstone beside
// it leaves selection unspecified, but cannot authorize the dead identity.
const reserve = (p: Exchange, input: typeof Wire.Type | null) => {
  const creating = p.path === rooms;
  const calls: unknown[] = [];
  let code = "ABCD";

  if (!creating) {
    calls.push(lookup(code));

    if (["redirect", "malformed", "emptyId"].includes(p.actors)) {
      return unavailable(calls);
    }

    if (!["live", "mixed"].includes(p.actors)) {
      return answer(calls, 404, "Unknown room");
    }

    if (p.path === socket) {
      return answer([...calls, actorCall(code, "websocket/socket", null)], 426);
    }
  }

  // Collisions form a prefix. The fifth collision exhausts the budget;
  // a fifth grant still earns lookup and, for direct, a token.
  const conflicts = creating ? p.collisions : 0;

  const skipped = ["reserved", "short"].includes(p.firstDraw) ? 1 : 0;

  for (let i = skipped; i <= Math.min(skipped + conflicts, 4); i += 1) {
    if (creating) {
      code =
        i === 0 && p.firstDraw === "threshold"
          ? "ZABC"
          : String.fromCodePoint(65 + ((p.letter + i) % 26)).repeat(4);
    }

    calls.push(actorCall(code, "request/__rpc__/admit", [broker, input]));
  }

  if (skipped + conflicts >= 5) {
    return unavailable(calls);
  }

  if (p.reply === "Room full" || p.reply === "Room exists") {
    return answer(calls, 409, p.reply);
  }

  if (p.reply === "failure" || p.reply === "malformed") {
    return unavailable(calls);
  }

  if (creating) {
    calls.push(lookup(code));
  }

  if (p.reply === "mismatch" || (creating && p.actors !== "live")) {
    return unavailable(calls);
  }

  return connection(p, code, calls);
};

// The grammar supplies canonical wire bodies and their padded forms.
// Identify them independently of the production codecs and route parser.
const predict = (p: Exchange) => {
  if (!p.path.startsWith("/api/")) {
    return publicRoute(p);
  }

  if (p.invalidBinding !== "none") {
    return unavailable([]);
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
      p.transport === "relay" &&
      p.upgrade.toLowerCase() === "websocket"
      ? reserve(p, null)
      : denied();
  }

  if (
    p.method !== "POST" ||
    p.mime.split(";").at(0)?.trim().toLowerCase() !== json ||
    Number(p.length) > 1024 ||
    new TextEncoder().encode(p.body).length > 1024
  ) {
    return invalid();
  }

  const parsed = Schema.decodeResult(Schema.fromJsonString(Wire))(p.body);

  if (Result.isFailure(parsed)) {
    return invalid();
  }

  if (p.abort) {
    const code = String.fromCodePoint(65 + p.letter).repeat(4);

    return {
      calls: [actorCall(code, "request/__rpc__/admit", [broker, create])],
      response: { interrupted: true },
    };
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
const hasUrl = Schema.is(Schema.Struct({ url: Schema.String }));

const invalidRoutes = (p: Exchange, body: string, badInput: boolean) => ({
  get: badInput && p.method === "GET",
  put: badInput && p.method === "PUT" && body !== "{",
  malformed: badInput && p.method === "POST" && body === "{",
  deployed: badInput && p.method === "PUT" && body === "{",
  schema: badInput && body === "{}",
});

const evidence = (p: Exchange, { calls, response }: typeof Settlement.Type) => {
  const targets = calls.map((call) => call.target);

  const attempts = targets.filter((target) =>
    target.endsWith("/__rpc__/admit")
  ).length;

  const bytes = new TextEncoder().encode(p.body).length;
  const { status } = response;

  return {
    status,
    attempts,
    bytes,
    body: p.body.trim(),
    wide: bytes > p.body.length,
    interrupted: response.interrupted === true && calls.length === 1,
    ping: targets.some((target) => target.endsWith("/__rpc__/info")),
    admitted: attempts > 0,
    lookedUp: targets.includes(`${endpoint}/actors`),
    minted: targets.includes(`${endpoint}/auth/tokens`),
    singleGrant: attempts === 1 && targets.includes(`${endpoint}/auth/tokens`),
    upgrade: targets.some((target) => target.endsWith("/websocket/socket")),
    forbidden: status === 403 && !calls.length,
    badInput: status === 400 && !calls.length,
    masked: status === 503 && !calls.length,
  };
};

// Each construction fixes the distinguishing request, not the draw or actor
// identity. Shrinking can remove irrelevant identity and entropy variation.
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
    id: fc.constantFrom("one", "actor/a", "room 3"),
  });

  oracleProperty({
    id,
    owns: ["src/cloudflare/admission.ts", "src/cloudflare/gateway.ts"],
    law: {
      statement,
      authority:
        "README.md, Deployment (Worker, PING, admission tickets and Rivet grant); gateway request matrix, 2026-12-15; RFC 9110 §8.3.1 and RFC 6455 §4.2.1.",
      limits:
        "Scripted upstream replies, canonical request schemas, no live frames or timeouts. Mixed listings allow refusal or the sole live actor. No malformed-length policy for small bodies.",
    },
    histories: {
      arbitrary,
      states,
      measured: ["encoded id"],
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
    resolve: ({ state, letter, id: actor, padding, prefix, suffix }) => {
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
        id: actor,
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
      const reached = states.filter((name) => facts[name]);
      const { body } = settled.response;

      if (
        p.id !== encodeURIComponent(p.id) &&
        hasUrl(body) &&
        body.url.includes(`/gateway/${encodeURIComponent(p.id)}/websocket/`)
      ) {
        reached.push("encoded id");
      }

      return reached;
    },
    model: (p) => {
      const expected = predict(p);

      if (p.actors === "mixed") {
        return [expected, answer([lookup("ABCD")], 404, "Unknown room")];
      }

      if (p.path === socket && p.method === "POST") {
        return [expected, invalid(), answer([], 405)];
      }

      return [expected];
    },
    driver: drive,
    // Check the entire transcript, including absence of side effects. A caller
    // seeing 403 after the gateway has minted a token is not a safe denial.
    check: (_plan, trace, allowed) => {
      for (const expected of allowed) {
        if (
          !differs("settled", id, trace, [
            { checkpoint: "settled", value: expected },
          ])
        ) {
          return pass;
        }
      }

      return (
        differs("settled", id, trace, [
          { checkpoint: "settled", value: allowed[0] },
        ]) ?? pass
      );
    },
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
    noActor: { ...health, invalidBinding: "actor" },
    noNamespace: { ...health, invalidBinding: "namespace" },
    noPool: { ...health, invalidBinding: "pool" },
    noEndpoint: { ...health, invalidBinding: "endpoint" },
    unboundRoot: { path: "/", method: "GET", invalidBinding: "token" },
    unbound: { ...health, invalidBinding: "token" },
  },
  (p, { ping, status, interrupted, masked }) => ({
    control: ping && status === 200,
    interrupted: ping && interrupted,
    root: p.path === "/" && p.invalidBinding === "none" && status === 200,
    unknown: status === 404,
    post: status === 405,
    wrong: ping && p.ping === "PONG" && status === 503,
    failed: ping && p.ping === "error" && status === 503,
    noActor: masked && p.invalidBinding === "actor",
    noNamespace: masked && p.invalidBinding === "namespace",
    noPool: masked && p.invalidBinding === "pool",
    noEndpoint: masked && p.invalidBinding === "endpoint",
    unboundRoot: p.invalidBinding === "token" && status === 200,
    unbound: masked && p.invalidBinding === "token",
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
    deployed: { method: "PUT", body: "{" },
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
  "For every admission a declared or actual body above 1024 bytes prevents RPC even without a usable length.",
  {
    control: { body: payload(1024), length: "1024" },
    declared: { length: "1025" },
    ascii: { body: payload(1025) },
    wideLimit: { body: payload(1024, true) },
    missing: { body: payload(1025, true) },
    nan: { body: payload(1025, true), length: "NaN" },
    underreported: { body: payload(1025, true), length: "1000" },
  },
  (p, { admitted, badInput, bytes, wide }) => ({
    control: admitted && bytes === 1024 && !wide,
    declared: badInput && Number(p.length) > 1024 && bytes < 1024,
    ascii: badInput && bytes > 1024 && !wide,
    wideLimit: admitted && bytes === 1024 && wide,
    missing: badInput && wide && !p.length,
    nan: badInput && wide && Number.isNaN(Number(p.length)),
    underreported:
      badInput && wide && Number(p.length) > 0 && Number(p.length) < bytes,
  })
);

campaign(
  "binding-mask",
  "For every API request invalid bindings return a masked 503 without spending authority.",
  {
    control: { actors: "malformed" },
    join: { invalidBinding: "token" },
    create: { ...opening, invalidBinding: "token" },
    socket: { ...relay, invalidBinding: "token" },
    missingPool: { invalidBinding: "pool" },
    missingNamespace: { invalidBinding: "namespace" },
    missingActor: { invalidBinding: "actor" },
    missingEndpoint: { invalidBinding: "endpoint" },
  },
  (p, { status, masked, lookedUp }) => ({
    control: lookedUp && status === 503,
    join: masked && p.invalidBinding === "token" && p.path === admission,
    create: masked && p.invalidBinding === "token" && p.path === rooms,
    socket: masked && p.invalidBinding === "token" && p.path === socket,
    missingPool: masked && p.invalidBinding === "pool",
    missingNamespace: masked && p.invalidBinding === "namespace",
    missingActor: masked && p.invalidBinding === "actor",
    missingEndpoint: masked && p.invalidBinding === "endpoint",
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
    lost: { ...opening, actors: "empty" },
    relay: { ...opening, transport: "relay" },
  },
  (
    p,
    { status, interrupted, admitted, lookedUp, minted, singleGrant, attempts }
  ) => ({
    control: singleGrant && p.firstDraw === "letters",
    interrupted: attempts === 1 && interrupted,
    reserved: singleGrant && p.firstDraw === "reserved",
    short: singleGrant && p.firstDraw === "short",
    threshold: minted && p.firstDraw === "threshold",
    once: minted && attempts === 2,
    last: minted && attempts === 5,
    exhausted: status === 503 && attempts === 5,
    reservedThenFullBudget:
      status === 503 && attempts === 4 && p.firstDraw === "reserved",
    shortThenLastGrant: minted && attempts === 4 && p.firstDraw === "short",
    afterConflict: status === 409 && attempts === 2,
    refused: status === 409 && attempts === 1,
    lost: status === 503 && admitted && lookedUp,
    relay: status === 200 && lookedUp && !minted,
  })
);

campaign(
  "room-lookup",
  "For every admission lookup requires a unique live identity in the configured namespace, actor and pool.",
  {
    control: {},
    dead: { actors: "dead" },
    epoch: { actors: "epoch" },
    nullKey: { actors: "nullKey" },
    emptyId: { actors: "emptyId" },
    pair: { actors: "pair" },
    mixed: { actors: "mixed" },
    missing: { actors: "empty" },
    key: { actors: "key" },
    name: { actors: "name" },
    pool: { actors: "pool" },
    namespace: { actors: "namespace" },
    redirect: { actors: "redirect" },
    malformed: { actors: "malformed" },
  },
  (p, { lookedUp }) => ({
    control: lookedUp && p.actors === "live",
    dead: lookedUp && p.actors === "dead",
    epoch: lookedUp && p.actors === "epoch",
    nullKey: lookedUp && p.actors === "nullKey",
    emptyId: lookedUp && p.actors === "emptyId",
    pair: lookedUp && p.actors === "pair",
    mixed: lookedUp && p.actors === "mixed",
    missing: lookedUp && p.actors === "empty",
    key: lookedUp && p.actors === "key",
    name: lookedUp && p.actors === "name",
    pool: lookedUp && p.actors === "pool",
    namespace: lookedUp && p.actors === "namespace",
    redirect: lookedUp && p.actors === "redirect",
    malformed: lookedUp && p.actors === "malformed",
  })
);

campaign(
  "scoped-grant",
  "For every grant only direct transport mints one 60-second actor read token; failures reveal no private data.",
  {
    control: {},
    relay: { transport: "relay" },
    conflict: { reply: "Room exists" },
    full: { reply: "Room full" },
    mismatch: { reply: "mismatch" },
    malformed: { reply: "malformed" },
    failure: { reply: "failure" },
    redirect: { token: "redirect" },
    empty: { token: "broken" },
  },
  (p, { status, admitted, minted }) => ({
    control: minted && status === 200,
    relay: admitted && !minted && status === 200,
    conflict: admitted && status === 409 && p.reply === "Room exists",
    full: admitted && status === 409 && p.reply === "Room full",
    mismatch: admitted && status === 503 && p.reply === "mismatch",
    malformed: admitted && status === 503 && p.reply === "malformed",
    failure: admitted && status === 503 && p.reply === "failure",
    redirect: minted && p.token === "redirect",
    empty: minted && p.token === "broken",
  })
);

campaign(
  "socket-gate",
  "For every socket request only same-origin relay GET WebSocket upgrades for live rooms cross the gateway.",
  {
    control: relay,
    direct: { ...relay, transport: "direct" },
    missing: { ...relay, upgrade: "" },
    wrong: { ...relay, upgrade: "h2c" },
    foreign: { ...relay, origin: "null" },
    ping: { ...relay, path: "/api/rooms/PING/socket" },
    unknown: { ...relay, actors: "empty" },
    missingOrigin: { ...relay, origin: "" },
    dead: { ...relay, actors: "dead" },
    redirect: { ...relay, actors: "redirect" },
    post: { ...relay, method: "POST" },
    put: { ...relay, method: "PUT" },
  },
  (p, { status, forbidden, lookedUp, upgrade }) => ({
    control: upgrade && status === 426,
    direct: forbidden && p.transport === "direct",
    missing: forbidden && !p.upgrade,
    wrong: forbidden && p.upgrade === "h2c",
    foreign: forbidden && p.origin === "null",
    ping: forbidden && p.path.includes("PING"),
    unknown: lookedUp && p.actors === "empty",
    missingOrigin: forbidden && !p.origin,
    dead: lookedUp && p.actors === "dead",
    redirect: lookedUp && p.actors === "redirect",
    post: !lookedUp && p.method === "POST",
    put: forbidden && p.method === "PUT",
  })
);
