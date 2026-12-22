import { it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { expect } from "vitest";

import { SmokeError, verifyGateway } from "../src/deployment/smoke.ts";
import { InvalidStage, targetFor } from "../src/deployment/target.ts";
import { httpFixture } from "./support/http-fixture.ts";

it.effect("resolves the production Cloudflare target", () =>
  Effect.gen(function* production() {
    const target = yield* targetFor("production");

    expect(target.stage).toBe("production");
    expect(target.hostname).toBe("wordrally.devryan.io");
    expect(target.worker).toBe("wordrally-production");
    expect(target.url).toBe("https://wordrally.devryan.io");
  })
);

it.effect(
  "retired stages yield recoverable diagnostics without echoing the supplied value",
  () =>
    Effect.gen(function* privateStage() {
      for (const input of [
        "staging",
        "preview",
        "preview-room-list",
        "preview-",
        "preview-branch/private-stage-value",
        "Production",
      ]) {
        const failure = yield* Effect.flip(targetFor(input));

        expect(failure).toBeInstanceOf(InvalidStage);
        expect(Redacted.isRedacted(failure.cause)).toBe(true);
        expect(failure.message).toBe(
          "Only the production cloud stage is supported."
        );
        expect(String(failure)).not.toContain(input);
        expect(JSON.stringify(failure)).not.toContain(input);
      }
    })
);

it.effect("checks public health without following redirects", () =>
  Effect.gen(function* smoke() {
    const prod = yield* targetFor("production");
    const requests: unknown[] = [];

    const check = (response: Response) =>
      verifyGateway(prod).pipe(
        Effect.provide(
          httpFixture((request) => {
            requests.push({
              method: request.method,
              url: request.url,
              redirect: request.redirect,
              accept: request.headers.get("accept"),
            });

            return response;
          })
        )
      );

    yield* check(Response.json({ ok: true }));
    expect(requests).toEqual([
      {
        method: "GET",
        url: "https://wordrally.devryan.io/health",
        redirect: "manual",
        accept: "text/html",
      },
    ]);

    for (const response of [
      Response.redirect("https://other.example"),
      new Response("not JSON"),
      Response.json({ ok: "true" }),
      Response.json({ ok: false }),
      Response.json({ ok: true }, { status: 503 }),
    ]) {
      const failure = yield* check(response).pipe(Effect.flip);

      expect(failure).toBeInstanceOf(SmokeError);
      expect(failure.message).toBe(
        "Failed to verify https://wordrally.devryan.io."
      );
      expect(Redacted.isRedacted(failure.cause)).toBe(true);
    }
  })
);
