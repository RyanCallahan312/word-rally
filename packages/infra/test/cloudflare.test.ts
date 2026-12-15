import { CloudflareEnvironment } from "@alchemy.run/cloudflare";
import { fromApiToken } from "@distilled.cloud/cloudflare/Credentials";
import { it, layer } from "@effect/vitest";
import { Effect, Fiber, Redacted, Struct } from "effect";
import type { Schema } from "effect";
import { Digest } from "effect/crypto";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { isAccessLogin } from "../src/cloudflare/access.ts";
import { serve } from "../src/cloudflare/gateway.ts";
import {
  checkHostname,
  guardHostname,
  HostnameError,
} from "../src/cloudflare/host.ts";
import { targetFor } from "../src/deployment/target.ts";
import { httpFixture } from "./support/http-fixture.ts";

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
  byHostname: readonly Schema.Json[] = [owned]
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
            : undefined,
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

        expect(conflict.message).toBe(
          `Conflicting Cloudflare binding for ${target.hostname} or ${target.worker}. Refusing to change domains.`
        );
        yield* Effect.flip(
          guardHostname(target, [
            binding,
            { ...binding, hostname: "other.devryan.io" },
          ])
        );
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

      const stalled = yield* serve(health, Effect.never).pipe(Effect.forkChild);
      yield* TestClock.adjust("15 seconds");
      expect((yield* Fiber.join(stalled)).status).toBe(503);
    })
);
