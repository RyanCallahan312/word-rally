import { BunServices } from "@effect/platform-bun";
import { it, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { Digest } from "effect/crypto";
import { expect } from "vitest";

import { ReleaseError, resolveRelease } from "../src/deployment/release.ts";

const services = Layer.merge(BunServices.layer, Digest.layerWebCrypto);

const unexpected = () => Effect.die("Unexpected command");

layer(services)((test) => {
  test.effect(
    "rejects invalid release targets before running any command",
    () =>
      Effect.gen(function* rejectInvalid() {
        for (const args of [
          ["destroy", "production"],
          ["destroy", "staging", "main"],
          ["destroy", "preview"],
          ["destroy", "preview", ""],
          ["deploy", "staging", "main"],
          ["deploy", "preview", "--yes"],
          ["plan", "preview", "rooms", "extra"],
          ["smoke", "prod"],
        ]) {
          expect(
            yield* Effect.flip(resolveRelease(args, unexpected))
          ).toBeInstanceOf(ReleaseError);
        }
      })
  );

  test.effect("resolves the current branch only for an implicit preview", () =>
    Effect.gen(function* currentBranch() {
      const commands: string[][] = [];

      const resolve = (args: readonly string[]) =>
        resolveRelease(args, (command, argv) => {
          commands.push([command, ...argv]);

          return Effect.succeed("rooms");
        });

      const prod = yield* resolve(["plan", "production"]);
      expect(prod.target.stage).toBe("production");
      const implicit = yield* resolve(["plan", "preview"]);
      expect(implicit.target.stage).toBe("preview-rooms");
      const explicit = yield* resolve(["destroy", "preview", "other"]);
      expect(explicit.target.stage).toBe("preview-other");
      expect(commands).toEqual([
        ["git", "branch", "--show-current"],
        ["git", "check-ref-format", "--branch", "rooms"],
        ["git", "check-ref-format", "--branch", "other"],
      ]);
    })
  );
});

it.live(
  "uses Git to validate explicit preview branches without changing the checkout",
  () =>
    Effect.gen(function* checkBranch() {
      const release = yield* resolveRelease([
        "plan",
        "preview",
        "feature/room-list",
      ]);

      expect(release.target.stage).toBe(
        "preview-feature-room-list--002ba6a90ad9"
      );

      const invalid = yield* Effect.flip(
        resolveRelease(["destroy", "preview", "../main"])
      );

      expect(invalid).toBeInstanceOf(ReleaseError);
    }).pipe(Effect.provide(services))
);
