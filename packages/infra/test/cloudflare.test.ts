import { it, layer } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { Digest } from "effect/crypto";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { isAccessLogin } from "../src/cloudflare/access.ts";
import { serve } from "../src/cloudflare/gateway.ts";
import { guardHostname, HostnameError } from "../src/cloudflare/host.ts";
import { targetFor } from "../src/deployment/target.ts";
import { httpFixture } from "./support/http-fixture.ts";

layer(Digest.layerWebCrypto)((test) => {
  test.effect(
    "refuses foreign Workers and additional domains before querying DNS",
    () => {
      const requests: string[] = [];

      return Effect.gen(function* collisions() {
        const target = yield* targetFor("staging");
        const owned = { hostname: target.hostname, service: target.worker };
        yield* guardHostname(target, [owned]);
        yield* Effect.flip(
          guardHostname(target, [{ ...owned, service: "different" }])
        );
        yield* Effect.flip(
          guardHostname(target, [
            owned,
            { ...owned, hostname: "other.devryan.io" },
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
                expect(request.url).toBe(
                  "https://cloudflare-dns.com/dns-query?name=staging-wordrally.devryan.io&type=A"
                );

                return response;
              })
            )
          );

        yield* check(Response.json({ Status: 3 }));
        yield* check(Response.json({ Status: 3, Answer: [] }));

        for (const response of [
          Response.json({ Status: 0 }),
          Response.json({ Status: 2 }),
          Response.json({ Status: 3, Answer: [{ type: 5 }] }),
          Response.json({ Status: 3 }, { status: 503 }),
          new Response("invalid"),
        ]) {
          expect(yield* Effect.flip(check(response))).toBeInstanceOf(
            HostnameError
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
      const root = yield* serve(new Request(url), Effect.die("unexpected RPC"));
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
