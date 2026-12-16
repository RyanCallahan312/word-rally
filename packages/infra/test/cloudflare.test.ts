import { CloudflareEnvironment } from "@alchemy.run/cloudflare";
import { fromApiToken } from "@distilled.cloud/cloudflare/Credentials";
import { it, layer } from "@effect/vitest";
import { Admission } from "@word-rally/core/protocol";
import { sleepWitness } from "@word-rally/test-support/sync";
import { Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import { Stage } from "alchemy/Stage";
import { localState } from "alchemy/State";
import {
  Config,
  ConfigProvider,
  Deferred,
  Exit,
  Effect,
  Fiber,
  Redacted,
  Struct,
} from "effect";
import type { Schema } from "effect";
import { Digest } from "effect/crypto";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { gatewayDomain, isAccessLogin } from "../src/cloudflare/access.ts";
import { cloudflare } from "../src/cloudflare/cloudflare.ts";
import { makeGateway, serve } from "../src/cloudflare/gateway.ts";
import {
  checkHostname,
  guardHostname,
  HostnameError,
} from "../src/cloudflare/host.ts";
import { targetFor } from "../src/deployment/target.ts";
import { httpFixture } from "./support/http-fixture.ts";
import { workerRuntime } from "./support/worker-runtime.ts";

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
  hostname: "staging-wordrally.devryan.io",
  service: "wordrally-staging",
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
  targetFor("staging").pipe(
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
          `${bindings}?hostname=staging-wordrally.devryan.io`,
          `${bindings}?service=wordrally-staging`,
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
          "Could not list Worker bindings for staging-wordrally.devryan.io.",
          "Could not list domains for wordrally-staging.",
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
        const target = yield* targetFor("staging");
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
        const target = yield* targetFor("staging");

        const check = (response: Response) =>
          guardHostname(target, []).pipe(
            Effect.provide(
              httpFixture((request) => {
                expect(request.redirect).toBe("error");
                expect(request.headers.get("accept")).toBe(
                  "application/dns-json"
                );
                expect(request.url).toBe(
                  "https://cloudflare-dns.com/dns-query?name=staging-wordrally.devryan.io&type=A"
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

  test("only accepts Access redirects for the intended hostname", () => {
    const hostname = "staging-wordrally.devryan.io";
    const login = `https://team.cloudflareaccess.com/cdn-cgi/access/login/${hostname}`;

    expect(isAccessLogin(hostname, 302, login)).toBe(true);
    expect(isAccessLogin(hostname, 200, login)).toBe(false);
    expect(isAccessLogin(hostname, 302, undefined)).toBe(false);

    for (const other of [
      login.replace("https:", "http:"),
      login.replace("team.", "user@team."),
      login.replace(".com/", ".com:8443/"),
      login.replace("team.", "wrong.example:pin@team."),
      login.replace("team.", ""),
    ]) {
      expect(isAccessLogin(hostname, 302, other)).toBe(false);
    }

    expect(
      isAccessLogin(
        hostname,
        302,
        login.replace(
          "cloudflareaccess.com",
          "cloudflareaccess.com.example.com"
        )
      )
    ).toBe(false);
    expect(isAccessLogin("wordrally.devryan.io", 302, login)).toBe(false);
  });
});

it.effect(
  "exposes only the fixed health probe and hides backend failures",
  () =>
    Effect.gen(function* gateway() {
      const url = "https://staging-wordrally.devryan.io";
      const health = new Request(`${url}/health`);
      const ping = Effect.succeed({ roomCode: "PING" });
      let probed = false;

      const root = yield* serve(
        new Request(url),
        Effect.suspend(() => {
          probed = true;

          return Effect.fail("unexpected RPC");
        })
      );

      expect(probed).toBe(false);
      const missing = yield* serve(new Request(`${url}/admin`), ping);
      const post = yield* serve(new Request(health, { method: "POST" }), ping);
      const ready = yield* serve(health, ping);
      const wrong = yield* serve(health, Effect.succeed({ roomCode: "TEST" }));
      const failed = yield* serve(health, Effect.fail("private"));

      expect(root.status).toBe(200);
      expect(yield* Effect.tryPromise(() => root.json())).toEqual({
        service: "word-rally",
        health: "/health",
      });
      expect(missing.status).toBe(404);
      expect(post.status).toBe(405);
      expect(ready.status).toBe(200);
      expect(wrong.status).toBe(503);
      expect(failed.status).toBe(503);
      expect(yield* Effect.tryPromise(() => failed.text())).toBe(
        '{"ok":false}'
      );

      const witness = yield* sleepWitness();

      const stalled = yield* serve(health, Effect.never).pipe(
        witness.provide,
        Effect.forkChild
      );

      yield* witness.awaitArmed("15 seconds");
      yield* TestClock.adjust(14_999);
      expect(stalled.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      expect((yield* Fiber.join(stalled)).status).toBe(503);
    })
);

const environment = {
  RIVET_ENDPOINT: "https://rivet.test",
  RIVET_NAMESPACE: "stage",
  RIVET_ACTOR: "game",
  RIVET_POOL: "east",
  RIVET_TOKEN: "private",
  TRANSPORT: "relay",
} as const;

const createRoom = (signal: AbortSignal) =>
  new Request("https://game.test/api/rooms", {
    method: "POST",
    headers: {
      origin: "https://game.test",
      "content-type": "application/json",
    },
    body: JSON.stringify(Admission.cases.Create.make({})),
    signal,
  });

const admit = (code: string) => ({
  method: "POST",
  url: `https://rivet.test/gateway/game/request/__rpc__/admit?rvt-key=${code}&rvt-namespace=stage&rvt-runner=east&rvt-method=getOrCreate&rvt-crash-policy=sleep`,
  body: [
    "9506e8af541e949b5c17ea4dbb5ea71ebf0292886a072cb02b44c6a8db740e1f",
    Admission.cases.Create.make({}),
  ],
});

const lookup = (code: string) => ({
  method: "GET",
  url: `https://rivet.test/actors?namespace=stage&name=game&key=${code}`,
  body: null,
});

it.effect(
  "concurrent Create requests keep the winning grant separate from a collision retry",
  () =>
    Effect.gen(function* concurrentCreates() {
      const entered = yield* Deferred.make<undefined>();
      const release = yield* Deferred.make<undefined>();
      const calls: unknown[] = [];
      const draws = [0, 0, 1];

      const gateway = makeGateway(
        workerRuntime(
          (request) =>
            Effect.gen(function* send() {
              const url = new URL(request.url);

              const body = request.body
                ? yield* Effect.tryPromise(() => request.json()).pipe(
                    Effect.orElseSucceed(() => "invalid RPC body")
                  )
                : null;

              calls.push({ method: request.method, url: request.url, body });

              if (url.pathname === "/actors") {
                const key = url.searchParams.get("key");

                return Response.json({
                  actors: [
                    {
                      actor_id: `room-${key}`,
                      key,
                      name: "game",
                      namespace: "stage",
                      pool: "east",
                      destroy_ts: null,
                    },
                  ],
                });
              }

              if (calls.length === 1) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);

                return Response.json({
                  code: "AAAA",
                  credential: "winner",
                  ticket: "first",
                  player: null,
                });
              }

              if (calls.length === 2) {
                return Response.json("Room exists");
              }

              return Response.json({
                code: "BBBB",
                credential: "retry",
                ticket: "second",
                player: null,
              });
            }),
          (size) => new Uint8Array(size).fill(draws.shift() ?? 25)
        )
      );

      const create = Effect.tryPromise((signal) =>
        gateway.fetch(createRoom(signal), environment)
      );

      const first = yield* Effect.forkChild(create);
      yield* Deferred.await(entered);
      const second = yield* create;
      expect(second.status).toBe(200);
      expect(yield* Effect.tryPromise(() => second.json())).toEqual({
        code: "BBBB",
        credential: "retry",
        ticket: "second",
        player: null,
        url: "/api/rooms/BBBB/socket",
        protocols: [],
      });
      expect(calls).toEqual([
        admit("AAAA"),
        admit("AAAA"),
        admit("BBBB"),
        lookup("BBBB"),
      ]);

      yield* Deferred.succeed(release, undefined);
      const winner = yield* Fiber.join(first);
      expect(winner.status).toBe(200);
      expect(yield* Effect.tryPromise(() => winner.json())).toEqual({
        code: "AAAA",
        credential: "winner",
        ticket: "first",
        player: null,
        url: "/api/rooms/AAAA/socket",
        protocols: [],
      });
      expect(calls).toEqual([
        admit("AAAA"),
        admit("AAAA"),
        admit("BBBB"),
        lookup("BBBB"),
        lookup("AAAA"),
      ]);
    })
);

// The browser owns cancellation independently of the test fiber's lifetime.
const browserRequest = (requestFor: (signal: AbortSignal) => Request) => {
  const controller = new AbortController();

  return {
    request: requestFor(controller.signal),
    abort: () => controller.abort(),
  };
};

for (const { route, requestFor, rpc } of [
  { route: "Create", requestFor: createRoom, rpc: admit("AAAA").url },
  {
    route: "health",
    requestFor: (signal: AbortSignal) =>
      new Request("https://game.test/health", { signal }),
    rpc: "https://rivet.test/gateway/game/request/__rpc__/info?rvt-key=PING&rvt-namespace=stage&rvt-runner=east&rvt-method=getOrCreate&rvt-crash-policy=sleep",
  },
]) {
  it.effect(
    `aborting ${route} interrupts the pending RPC without another call`,
    () =>
      Effect.gen(function* abortRequest() {
        const entered = yield* Deferred.make<undefined>();
        const finalized = yield* Deferred.make<boolean>();
        const calls: string[] = [];

        const gateway = makeGateway(
          workerRuntime(
            (request) =>
              Effect.gen(function* send() {
                calls.push(request.url);
                yield* Deferred.succeed(entered, undefined);

                return yield* Effect.never;
              }).pipe(
                Effect.onExit((exit) =>
                  Deferred.succeed(finalized, Exit.hasInterrupts(exit))
                )
              ),
            (size) => new Uint8Array(size)
          )
        );

        const browser = browserRequest(requestFor);

        const pending = yield* Effect.tryPromise(() =>
          gateway.fetch(browser.request, environment)
        ).pipe(Effect.forkChild);

        yield* Deferred.await(entered);
        browser.abort();
        expect(Exit.isFailure(yield* Fiber.await(pending))).toBe(true);
        expect(yield* Deferred.await(finalized)).toBe(true);
        expect(calls).toEqual([rpc]);
      })
  );
}

it.effect(
  "gatewayDomain publishes production without Access and rejects invalid staging configuration",
  () =>
    Effect.gen(function* accessDomain() {
      const domain = Effect.fnUntraced(function* compile(
        stage: string,
        config: Record<string, string>
      ) {
        const target = yield* targetFor(stage);

        return yield* Stack(
          "GatewayDomain",
          { providers: cloudflare, state: localState() },
          gatewayDomain(target).pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown(config)
            )
          )
        ).pipe(Effect.provideService(Stage, stage));
      });

      const production = yield* domain("production", {});
      expect(production.output).toBe("wordrally.devryan.io");
      expect(production.resources).toEqual({});

      for (const [field, config] of [
        ["WORD_RALLY_ACCESS_EMAIL", {}],
        [
          "WORD_RALLY_ACCESS_EMAIL",
          { WORD_RALLY_ACCESS_EMAIL: "*@example.com" },
        ],
        [
          "WORD_RALLY_ACCESS_IDP_ID",
          {
            WORD_RALLY_ACCESS_EMAIL: "owner@example.com",
            WORD_RALLY_ACCESS_IDP_ID: "invalid",
          },
        ],
      ] as const) {
        const failure = yield* Effect.flip(domain("staging", config));
        expect(failure).toBeInstanceOf(Config.ConfigError);
        expect(failure.message).toContain(field);
      }
    }).pipe(Effect.provide([Alchemist.layer(), Digest.layerWebCrypto]))
);
