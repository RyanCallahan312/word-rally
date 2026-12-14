import { layer } from "@effect/vitest";
import { Effect, Option, Redacted, Schema } from "effect";
import { Digest } from "effect/crypto";
import { expect } from "vitest";

import { SmokeError, verifyGateway } from "../src/deployment/smoke.ts";
import {
  InvalidStage,
  previewStage,
  stackName,
  Target,
  targetFor,
} from "../src/deployment/target.ts";
import { httpFixture } from "./support/http-fixture.ts";

const loginRedirect = (hostname: string) =>
  Response.redirect(
    `https://team.cloudflareaccess.com/cdn-cgi/access/login/${hostname}`
  );

layer(Digest.layerWebCrypto)((test) => {
  test.effect(
    "isolates permanent stages and branch previews by hostname, Worker and cluster",
    () =>
      Effect.gen(function* isolate() {
        const prod = yield* targetFor("production");
        const staging = yield* targetFor("staging");
        const preview = yield* targetFor(yield* previewStage("feature-foo"));
        expect(prod.hostname).toBe("wordrally.devryan.io");
        expect(staging.hostname).toBe("staging-wordrally.devryan.io");
        expect(preview.hostname).toBe(
          "feature-foo-preview-wordrally.devryan.io"
        );
        const targets = [prod, staging, preview];

        for (const branch of [
          "feature/foo",
          "Feature/foo",
          "production",
          "staging",
          "🔥",
          "a".repeat(128),
          "a--0123456789ab",
        ]) {
          const target = yield* targetFor(yield* previewStage(branch));
          expect(target.hostname).toMatch(
            /^[a-z0-9-]+-preview-wordrally\.devryan\.io$/u
          );
          expect(target.hostname.split(".")[0]?.length).toBeLessThanOrEqual(63);
          expect(target.worker.length).toBeLessThanOrEqual(63);
          targets.push(target);
        }

        for (const key of ["hostname", "stage", "cluster", "worker"] as const) {
          expect(new Set(targets.map((target) => target[key])).size).toBe(
            targets.length
          );
        }

        for (const invalid of [
          "",
          "prod",
          "local",
          "preview-",
          "preview-*.bad",
          "preview-../production",
          "preview-a.b",
          "prefix-preview-room",
          "preview-room-",
          "preview--room",
        ]) {
          const error = yield* Effect.flip(targetFor(invalid));
          expect(error).toBeInstanceOf(InvalidStage);
          expect(Schema.is(InvalidStage)(error)).toBe(true);
          expect(Redacted.isRedacted(error.cause)).toBe(true);
          expect(error.message).toContain("bun run plan:preview");
        }
      })
  );

  test.effect(
    "an invalid stage yields a recoverable diagnostic without echoing the supplied value",
    () =>
      Effect.gen(function* privateStage() {
        const input = "preview-branch/private-stage-value";

        const failure = yield* targetFor(input).pipe(
          Effect.catchTag("InvalidStage", Effect.succeed)
        );

        expect(failure).toBeInstanceOf(InvalidStage);
        expect(String(failure)).toContain("bun run plan:preview");
        expect(String(failure)).not.toContain(input);
        expect(JSON.stringify(failure)).not.toContain(input);
      })
  );

  test.effect(
    "preserves short DNS labels and disambiguates lookalike preview digests",
    () =>
      Effect.gen(function* labels() {
        expect(stackName).toBe("word-rally");

        for (const branch of [
          "a",
          "9",
          "a--f",
          "a--0123456789ab-more",
          "a--zzzzzzzzzzzz",
        ]) {
          const stage = yield* previewStage(branch);
          expect(stage).toBe(`preview-${branch}`);
          const target = yield* targetFor(stage);
          expect(target.stage).toBe(stage);
          expect(target.hostname).toBe(
            `${branch}-preview-wordrally.devryan.io`
          );
          expect(
            Option.isNone(
              Schema.decodeOption(Target)({ ...target, stage: "local" })
            )
          ).toBe(true);
        }

        expect(yield* previewStage("a--0123456789ab")).toMatch(
          /^preview-a-0123456789ab--[0-9a-f]{12}$/u
        );
        expect(yield* previewStage("feature/_Beta__")).toMatch(
          /^preview-feature-beta--[0-9a-f]{12}$/u
        );
        expect(yield* previewStage(`${"a".repeat(30)}/test`)).toMatch(
          /^preview-a{30}--[0-9a-f]{12}$/u
        );
        expect(Option.isNone(Schema.decodeUnknownOption(Target)({}))).toBe(
          true
        );
      })
  );

  test.effect(
    "fits the longest Word Rally preview and hashes longer labels",
    () =>
      Effect.gen(function* previewBoundary() {
        const longest = "r".repeat(45);
        const exact = yield* targetFor(yield* previewStage(longest));
        expect(exact.hostname).toBe(`${longest}-preview-wordrally.devryan.io`);
        expect(exact.worker).toHaveLength(63);

        const longer = yield* targetFor(yield* previewStage(`${longest}a`));
        const other = yield* targetFor(yield* previewStage(`${longest}b`));
        expect(longer.hostname.split(".")[0]).toHaveLength(63);
        expect(longer.worker).toHaveLength(63);
        expect(longer.hostname).not.toBe(other.hostname);
        yield* Effect.flip(targetFor(`preview-${longest}a`));
      })
  );

  test.effect("preserves existing hashed preview names", () =>
    Effect.gen(function* previewIdentity() {
      const target = yield* targetFor(yield* previewStage("feature/room-list"));

      expect(target.stage).toBe("preview-feature-room-list--002ba6a90ad9");
      expect(target.hostname).toBe(
        "feature-room-list--002ba6a90ad9-preview-wordrally.devryan.io"
      );
      expect(target.cluster).toBe("word-rally-pr-b2be845d040d0d1a");
    })
  );

  test.effect(
    "checks public health and Access redirects without following them",
    () =>
      Effect.gen(function* smoke() {
        const staging = yield* targetFor("staging");
        const prod = yield* targetFor("production");
        const preview = yield* targetFor("preview-rooms");

        const requests: string[] = [];

        const check = (target: typeof staging, response: Response) =>
          verifyGateway(target).pipe(
            Effect.provide(
              httpFixture((request) => {
                requests.push(
                  `${request.method} ${new URL(request.url).pathname} ${request.headers.get("upgrade") ?? "http"}`
                );
                expect(request.redirect).toBe("manual");

                return response;
              })
            )
          );

        yield* check(staging, loginRedirect(staging.hostname));
        expect(requests).toEqual([
          "GET /health http",
          "GET / http",
          "GET /app.js http",
          "POST /api/rooms http",
          "GET /api/rooms/ABCD/socket websocket",
        ]);
        yield* check(preview, loginRedirect(preview.hostname));
        yield* check(prod, Response.json({ ok: true }));

        for (const attempt of [
          check(prod, loginRedirect(prod.hostname)),
          check(prod, Response.json({ ok: false })),
          check(prod, Response.json({ ok: true }, { status: 503 })),
          check(staging, Response.json({ ok: true })),
          check(preview, loginRedirect(staging.hostname)),
        ]) {
          expect(yield* Effect.flip(attempt)).toBeInstanceOf(SmokeError);
        }
      })
  );
});
