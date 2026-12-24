import { CloudflareEnvironment } from "@alchemy.run/cloudflare";
import { fromApiToken } from "@distilled.cloud/cloudflare/Credentials";
import { it, layer } from "@effect/vitest";
import { Admission } from "@word-rally/core/protocol";
import { sleepWitness } from "@word-rally/test-support/sync";
import { RpcCallError } from "alchemy/Rpc";
import { Deferred, Exit, Effect, Fiber, Redacted, Struct } from "effect";
import type { Schema } from "effect";
import { Digest } from "effect/crypto";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { handle, makeGateway } from "../src/cloudflare/gateway.ts";
import {
  checkHostname,
  guardHostname,
  HostnameError,
} from "../src/cloudflare/host.ts";
import { targetFor } from "../src/deployment/target.ts";
import { httpFixture } from "./support/http-fixture.ts";
import { workerRuntime } from "./support/worker-runtime.ts";

const responseBody = (response: Response) =>
  Effect.tryPromise({
    try: async () => await response.json(),
    catch: String,
  });

const accountId = "a".repeat(32);
const apiToken = Redacted.make("fixture");
const timestamp = "2026-01-01T00:00:00Z";

const zone = {
  id: "b".repeat(32),
  name: "devryan.io",
  status: "active",
  account: { id: accountId },
  paused: false,
  activated_on: timestamp,
  created_on: timestamp,
  modified_on: timestamp,
  development_mode: 0,
  meta: {},
  name_servers: [],
  original_dnshost: "fixture",
  original_name_servers: [],
  original_registrar: "fixture",
  owner: {},
  plan: {},
};

const owned = {
  id: "c".repeat(32),
  cert_id: "d".repeat(32),
  environment: "production",
  enabled: true,
  hostname: "wordrally.devryan.io",
  service: "wordrally-production",
  zone_id: zone.id,
  zone_name: zone.name,
};

const preflight = (
  requests: string[],
  active: Schema.Json = zone,
  domains: readonly Schema.Json[] = [owned],
  total = domains.length,
  pages = 1,
  failAt = 0,
  byHostname: readonly Schema.Json[] = [owned],
  hostnameInfo?: { total_count: number; total_pages: number }
) =>
  targetFor("production").pipe(
    Effect.flatMap(checkHostname),
    Effect.provideService(
      CloudflareEnvironment,
      Effect.succeed({
        type: "apiToken",
        apiToken,
        accountId,
        source: { type: "stored" },
      })
    ),
    Effect.provide([
      fromApiToken({ accountId, apiToken }),
      httpFixture((request) => {
        expect(request.headers.get("authorization")).toBe("Bearer fixture");
        requests.push(`${request.method} ${request.url}`);

        if (requests.length === failAt) {
          return Response.json(
            {
              success: false,
              errors: [{ code: 10_000, message: "private provider response" }],
              messages: [],
            },
            { status: 403 }
          );
        }

        const url = new URL(request.url);
        const byWorker = url.searchParams.has("service");

        const bindings = byWorker ? domains : byHostname;
        const zones = Array.isArray(active) ? active : [active];
        const result = url.pathname.endsWith("/zones") ? zones : bindings;

        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result,
          result_info: byWorker
            ? {
                total_count: total,
                total_pages: pages,
              }
            : hostnameInfo,
        });
      }),
    ])
  );

layer(Digest.layerWebCrypto)((test) => {
  test.effect(
    "the real preflight checks both filtered domain lists on the configured account",
    () =>
      Effect.gen(function* accountBindings() {
        const requests: string[] = [];
        yield* preflight(requests);
        const base = "GET https://api.cloudflare.com/client/v4";
        const bindings = `${base}/accounts/${accountId}/workers/domains`;
        expect(requests).toEqual([
          `${base}/zones?name=devryan.io&status=active`,
          `${bindings}?hostname=wordrally.devryan.io`,
          `${bindings}?service=wordrally-production`,
        ]);

        for (const mismatch of [
          null,
          Struct.omit(zone, ["id"]),
          { ...zone, account: null },
          { ...zone, account: {} },
          [zone, { ...zone, id: "another-zone", account: {} }],
          { ...zone, account: { id: "wrong" } },
          { ...zone, name: "other.example" },
          { ...zone, status: "pending" },
          { ...zone, paused: true },
        ]) {
          const calls: string[] = [];
          const failure = yield* Effect.flip(preflight(calls, mismatch));
          expect(failure).toBeInstanceOf(HostnameError);
          expect(failure.message).toContain(
            "Expected an active devryan.io zone"
          );
          expect(calls).toEqual(requests.slice(0, 1));
        }

        const sibling = { ...owned, hostname: "other.devryan.io" };

        const mixed = [
          owned,
          { ...owned, id: "other-binding", zone_id: "other-zone" },
        ];

        for (const invalid of [
          preflight([], zone, [owned], 1, 1, 0, [owned], {
            total_count: 2,
            total_pages: 1,
          }),
          preflight([], zone, [owned], 1, 1, 0, [owned], {
            total_count: 1,
            total_pages: 2,
          }),
          preflight([], zone, mixed, 2, 1, 0, mixed),
          preflight([], zone, []),
          preflight([], zone, [owned, sibling]),
          preflight([], zone, [sibling]),
          preflight([], zone, [{ ...owned, zone_id: "wrong" }]),
          preflight([], zone, [owned], 2),
          preflight([], zone, [owned], 1, 2),
        ]) {
          const failure = yield* Effect.flip(invalid);
          expect(failure).toBeInstanceOf(HostnameError);
          expect(failure.message).toContain(owned.hostname);
        }
      })
  );

  test.effect(
    "incomplete provider bindings stop preflight before any DNS request",
    () =>
      Effect.gen(function* partialBindings() {
        const partial = { ...owned, id: "private binding detail" };

        for (const row of [
          null,
          Struct.omit(partial, ["hostname"]),
          Struct.omit(partial, ["service"]),
          Struct.omit(partial, ["zone_id"]),
        ]) {
          for (const source of ["hostname", "service"]) {
            const calls: string[] = [];
            const byWorker = source === "service" ? [row] : [owned];
            const byHost = source === "hostname" ? [row] : [owned];

            const error = yield* preflight(
              calls,
              zone,
              byWorker,
              1,
              1,
              0,
              byHost
            ).pipe(Effect.catchTag("HostnameError", Effect.succeed));

            expect(error).toBeInstanceOf(HostnameError);
            expect(error).toMatchObject({
              message: `Cannot confirm all Worker bindings for ${owned.hostname}.`,
            });
            expect(JSON.stringify(error)).not.toContain(
              "private binding detail"
            );
            expect(calls.length).toBeGreaterThanOrEqual(2);

            for (const call of calls) {
              expect(call).toMatch(/^GET https:\/\/api\.cloudflare\.com\//u);
            }
          }
        }
      })
  );

  test.effect(
    "Cloudflare preflight stops at the first denied lookup without exposing the response",
    () =>
      Effect.gen(function* rejectedLookup() {
        const messages = [
          "Could not list Cloudflare zones for devryan.io.",
          "Could not list Worker bindings for wordrally.devryan.io.",
          "Could not list domains for wordrally-production.",
        ];

        for (const [index, message] of messages.entries()) {
          const calls: string[] = [];

          const error = yield* Effect.flip(
            preflight(calls, zone, [owned], 1, 1, index + 1)
          );

          expect(error).toBeInstanceOf(HostnameError);
          expect(error.message).toBe(message);
          expect(JSON.stringify(error)).not.toContain(
            "private provider response"
          );
          expect(calls).toHaveLength(index + 1);
        }
      })
  );

  test.effect(
    "refuses foreign Workers and additional domains before querying DNS",
    () => {
      const requests: string[] = [];

      return Effect.gen(function* collisions() {
        const target = yield* targetFor("production");
        const binding = { hostname: target.hostname, service: target.worker };
        yield* guardHostname(target, [binding]);

        const conflict = yield* Effect.flip(
          guardHostname(target, [{ ...binding, service: "different" }])
        );

        expect(conflict).toBeInstanceOf(HostnameError);
        expect(conflict.message).toBe(
          `Conflicting Cloudflare binding for ${target.hostname} or ${target.worker}. Refusing to change domains.`
        );

        const additional = yield* Effect.flip(
          guardHostname(target, [
            binding,
            { ...binding, hostname: "other.devryan.io" },
          ])
        );

        expect(additional).toBeInstanceOf(HostnameError);
        expect(requests).toEqual([]);
      }).pipe(
        Effect.provide(
          httpFixture((request) => {
            requests.push(request.url);

            return Response.json({ Status: 3 });
          })
        )
      );
    }
  );

  test.effect(
    "requires an unambiguous NXDOMAIN before attaching a new domain",
    () =>
      Effect.gen(function* checkDns() {
        const target = yield* targetFor("production");

        const check = (response: Response) =>
          guardHostname(target, []).pipe(
            Effect.provide(
              httpFixture((request) => {
                expect(request.redirect).toBe("error");
                expect(request.headers.get("accept")).toBe(
                  "application/dns-json"
                );
                expect(request.url).toBe(
                  "https://cloudflare-dns.com/dns-query?name=wordrally.devryan.io&type=A"
                );

                return response;
              })
            )
          );

        yield* check(Response.json({ Status: 3 }));
        yield* check(Response.json({ Status: 3, Answer: [] }));
        yield* check(Response.json({ Status: 3, TC: false }));

        for (const response of [
          Response.json({ Status: 3, TC: true }),
          Response.json({ Status: 0 }),
          Response.json({ Status: 2 }),
          Response.json({ Status: 3, Answer: [{ type: 5 }] }),
          Response.json({ Status: 3 }, { status: 503 }),
          new Response("invalid"),
        ]) {
          const failure = yield* Effect.flip(check(response));
          expect(failure).toBeInstanceOf(HostnameError);
          expect(failure.message).toBe(
            `Cannot confirm that ${target.hostname} is unused. Refusing to replace DNS.`
          );
        }
      })
  );
});

it.effect(
  "exposes only the fixed health probe and hides backend failures",
  () =>
    Effect.gen(function* healthProbe() {
      const url = "https://wordrally.devryan.io";
      const infoCodes: string[] = [];

      let answer: Effect.Effect<unknown, RpcCallError> = Effect.fail(
        new RpcCallError({
          method: "info",
          status: 500,
          cause: "Unexpected health call",
        })
      );

      const runtime = workerRuntime({
        info: (code) => {
          infoCodes.push(code);

          return answer;
        },
      });

      const gateway = makeGateway(runtime.rooms, runtime.random);

      const send = (request: Request) =>
        gateway.fetch.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(request)
          ),
          Effect.map(HttpServerResponse.toWeb)
        );

      const root = yield* send(new Request(url));
      const missing = yield* send(new Request(`${url}/admin`));

      const post = yield* send(
        new Request(`${url}/health`, { method: "POST" })
      );

      expect(infoCodes).toEqual([]);
      expect(root.status).toBe(200);
      expect(root.headers.get("cache-control")).toBe("no-store");
      expect(yield* responseBody(root)).toEqual({
        service: "word-rally",
        health: "/health",
      });
      expect(missing.status).toBe(404);
      expect(post.status).toBe(405);
      expect(post.headers.get("allow")).toBe("GET");

      answer = Effect.succeed({ roomCode: "PING" });
      const ready = yield* send(new Request(`${url}/health`));
      expect(ready.status).toBe(200);
      expect(ready.headers.get("cache-control")).toBe("no-store");
      expect(yield* responseBody(ready)).toEqual({
        ok: true,
      });

      answer = Effect.succeed({ roomCode: "TEST" });
      const wrong = yield* send(new Request(`${url}/health`));
      expect(wrong.status).toBe(503);
      expect(wrong.headers.get("cache-control")).toBe("no-store");
      expect(yield* responseBody(wrong)).toEqual({
        ok: false,
      });

      answer = Effect.fail(
        new RpcCallError({ method: "info", status: 503, cause: "private" })
      );
      const failed = yield* send(new Request(`${url}/health`));
      expect(failed.status).toBe(503);
      expect(failed.headers.get("cache-control")).toBe("no-store");
      expect(
        yield* Effect.tryPromise({
          try: async () => await failed.text(),
          catch: String,
        })
      ).toBe('{"ok":false}');

      expect(infoCodes).toEqual(["PING", "PING", "PING"]);

      const witness = yield* sleepWitness();
      answer = Effect.never;

      const stalled = yield* send(new Request(`${url}/health`)).pipe(
        witness.provide,
        Effect.forkChild
      );

      yield* witness.awaitArmed("15 seconds");
      yield* TestClock.adjust(14_999);
      expect(stalled.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);

      const timedOut = yield* Fiber.join(stalled);
      expect(timedOut.status).toBe(503);
      expect(timedOut.headers.get("cache-control")).toBe("no-store");
      expect(
        yield* Effect.tryPromise({
          try: async () => await timedOut.text(),
          catch: String,
        })
      ).toBe('{"ok":false}');
      expect(infoCodes).toEqual(["PING", "PING", "PING", "PING"]);
    })
);

it.effect(
  "forwards only the same-origin WebSocket upgrade to the room socket",
  () =>
    Effect.gen(function* socketProxy() {
      const origin = "https://wordrally.devryan.io";

      const calls: {
        readonly code: string;
        readonly request: HttpServerRequest.HttpServerRequest;
      }[] = [];

      const runtime = workerRuntime({
        fetch: (code, request) =>
          Effect.sync(() => {
            calls.push({ code, request });

            return HttpServerResponse.empty({ status: 101 });
          }),
      });

      const request = (
        path: string,
        {
          method = "GET",
          headers = {},
        }: {
          readonly method?: string;
          readonly headers?: Record<string, string>;
        } = {}
      ) =>
        HttpServerRequest.fromWeb(
          new Request(`${origin}${path}`, { method, headers })
        );

      const dispatch = (incoming: HttpServerRequest.HttpServerRequest) =>
        handle(incoming, runtime.rooms, origin).pipe(
          Effect.provide(runtime.random)
        );

      const accepted = yield* dispatch(
        request("/api/rooms/ABCD/socket", {
          headers: {
            origin,
            upgrade: "WebSocket",
            cookie: "private",
            authorization: "Bearer private",
            "cf-access-jwt-assertion": "access-secret",
          },
        })
      );

      expect(accepted.status).toBe(101);
      expect(calls.map(({ code }) => code)).toEqual(["ABCD"]);

      const forwarded = calls[0]?.request;

      expect(forwarded?.url).toBe("/socket");
      expect(forwarded?.originalUrl).toBe(`${origin}/socket`);
      expect(forwarded?.method).toBe("GET");
      expect(Object.entries(forwarded?.headers ?? {})).toEqual([
        ["upgrade", "websocket"],
      ]);

      const rejected = [
        [
          "foreign origin",
          request("/api/rooms/ABCD/socket", {
            headers: {
              origin: "https://elsewhere.test",
              upgrade: "websocket",
            },
          }),
          403,
        ],
        [
          "missing origin",
          request("/api/rooms/ABCD/socket", {
            headers: { upgrade: "websocket" },
          }),
          403,
        ],
        [
          "missing upgrade",
          request("/api/rooms/ABCD/socket", { headers: { origin } }),
          403,
        ],
        [
          "wrong upgrade",
          request("/api/rooms/ABCD/socket", {
            headers: { origin, upgrade: "h2c" },
          }),
          403,
        ],
        [
          "post",
          request("/api/rooms/ABCD/socket", {
            method: "POST",
            headers: { origin, upgrade: "websocket" },
          }),
          403,
        ],
        [
          "reserved code",
          request("/api/rooms/PING/socket", {
            headers: { origin, upgrade: "websocket" },
          }),
          403,
        ],
        [
          "room route nested under another API prefix",
          request("/api/prefix/api/rooms/ABCD/socket", {
            headers: { origin, upgrade: "websocket" },
          }),
          404,
        ],
        [
          "lowercase code",
          request("/api/rooms/abcd/socket", {
            headers: { origin, upgrade: "websocket" },
          }),
          404,
        ],
      ] as const;

      for (const [label, incoming, status] of rejected) {
        const response = yield* dispatch(incoming);

        expect(response.status, label).toBe(status);
      }

      expect(calls).toHaveLength(1);

      const gateway = makeGateway(runtime.rooms, runtime.random);

      const foreign = HttpServerResponse.toWeb(
        yield* gateway.fetch.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            request("/api/rooms/ABCD/socket", {
              headers: {
                origin: "https://elsewhere.test",
                upgrade: "websocket",
              },
            })
          )
        )
      );

      expect(foreign.status).toBe(403);
      expect(foreign.headers.get("cache-control")).toBe("no-store");
      expect(yield* responseBody(foreign)).toBe("Unauthorized");
      expect(calls).toHaveLength(1);
    })
);

const createRoom = (signal: AbortSignal = new AbortController().signal) =>
  new Request("https://game.test/api/rooms", {
    method: "POST",
    headers: {
      origin: "https://game.test",
      "content-type": "application/json",
    },
    body: JSON.stringify(Admission.cases.Create.make({})),
    signal,
  });

it.effect(
  "concurrent Create requests keep the winning grant separate from a collision retry",
  () =>
    Effect.gen(function* concurrentCreates() {
      const entered = yield* Deferred.make<undefined>();
      const release = yield* Deferred.make<undefined>();
      const calls: string[] = [];
      const draws = [0, 0, 1];

      const runtime = workerRuntime(
        {
          admit: (code) => {
            calls.push(`admit ${code}`);
            const attempt = calls.length;

            return Effect.gen(function* send() {
              if (attempt === 1) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);

                return {
                  code: "AAAA",
                  credential: "winner",
                  ticket: "first",
                  player: null,
                };
              }

              if (attempt === 2) {
                return "Room exists";
              }

              return {
                code: "BBBB",
                credential: "retry",
                ticket: "second",
                player: null,
              };
            });
          },
        },
        (size) => new Uint8Array(size).fill(draws.shift() ?? 25)
      );

      const gateway = makeGateway(runtime.rooms, runtime.random);

      const send = (request: Request) =>
        gateway.fetch.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(request)
          ),
          Effect.map(HttpServerResponse.toWeb)
        );

      const first = yield* Effect.forkChild(send(createRoom()));
      yield* Deferred.await(entered);

      const second = yield* send(createRoom());
      expect(second.status).toBe(200);
      expect(second.headers.get("cache-control")).toBe("no-store");
      expect(yield* responseBody(second)).toEqual({
        code: "BBBB",
        credential: "retry",
        ticket: "second",
        player: null,
        url: "/api/rooms/BBBB/socket",
        protocols: [],
      });
      expect(calls).toEqual(["admit AAAA", "admit AAAA", "admit BBBB"]);

      yield* Deferred.succeed(release, undefined);

      const winner = yield* Fiber.join(first);
      expect(winner.status).toBe(200);
      expect(yield* responseBody(winner)).toEqual({
        code: "AAAA",
        credential: "winner",
        ticket: "first",
        player: null,
        url: "/api/rooms/AAAA/socket",
        protocols: [],
      });
      expect(calls).toEqual(["admit AAAA", "admit AAAA", "admit BBBB"]);
    })
);

// The Worker adapter interrupts the request fiber when the client disconnects.
for (const { route, requestFor, call } of [
  { route: "Create", requestFor: createRoom, call: "admit AAAA" },
  {
    route: "health",
    requestFor: () => new Request("https://game.test/health"),
    call: "info PING",
  },
] as const) {
  it.effect(
    `interrupting ${route} interrupts the pending room call without another call`,
    () =>
      Effect.gen(function* interruptRequest() {
        const entered = yield* Deferred.make<undefined>();
        const finalized = yield* Deferred.make<boolean>();
        const calls: string[] = [];

        const hang = (label: string) =>
          Effect.gen(function* pending() {
            calls.push(label);
            yield* Deferred.succeed(entered, undefined);

            return yield* Effect.never;
          }).pipe(
            Effect.onExit((exit) =>
              Deferred.succeed(finalized, Exit.hasInterrupts(exit))
            )
          );

        const runtime = workerRuntime(
          {
            admit: (code) => hang(`admit ${code}`),
            info: (code) => hang(`info ${code}`),
          },
          (size) => new Uint8Array(size)
        );

        const gateway = makeGateway(runtime.rooms, runtime.random);

        const pending = yield* gateway.fetch.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(requestFor())
          ),
          Effect.forkChild
        );

        yield* Deferred.await(entered);
        yield* Fiber.interrupt(pending);
        expect(yield* Deferred.await(finalized)).toBe(true);
        expect(calls).toEqual([call]);
      })
  );
}
