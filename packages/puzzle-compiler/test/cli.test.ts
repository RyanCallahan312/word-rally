import assert from "node:assert/strict";

import { BunServices } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";
import { Command } from "effect/cli";

import { cli } from "../src/cli.ts";
import {
  InvalidReviewFileError,
  QuotaShortfallError,
  WorkspacePaths,
} from "../src/schema.ts";
import { PuzzleWorkspace } from "../src/workspace.ts";

it.effect(
  "runs CLI subcommands end to end with atomic file publication and typed failures",
  () =>
    Effect.scoped(
      Effect.gen(function* cliEndToEnd() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped();
        const dataDir = path.join(tmpDir, "data");
        const catalogOut = path.join(tmpDir, "out", "catalog.ts");

        const realWordsPath = path.resolve(
          import.meta.dirname,
          "../data/words.txt"
        );

        const realDenylistPath = path.resolve(
          import.meta.dirname,
          "../data/denylist.txt"
        );

        const realEnable1Path = path.resolve(
          import.meta.dirname,
          "../data/enable1.txt"
        );

        yield* fs.makeDirectory(dataDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(dataDir, "words.txt"),
          yield* fs.readFileString(realWordsPath)
        );
        yield* fs.writeFileString(
          path.join(dataDir, "denylist.txt"),
          yield* fs.readFileString(realDenylistPath)
        );
        yield* fs.writeFileString(
          path.join(dataDir, "enable1.txt"),
          yield* fs.readFileString(realEnable1Path)
        );

        const workspaceLayer = PuzzleWorkspace.layer(
          WorkspacePaths.make({
            dataDir,
            defaultCatalogOut: catalogOut,
          })
        );

        const run = (argv: readonly string[]) =>
          Command.runWith(cli, { version: "0.0.0" })(argv).pipe(
            Effect.provide(workspaceLayer)
          );

        yield* run(["candidates", "--per-level", "5", "--seed", "cli-test"]);

        const manifestRaw = yield* fs.readFileString(
          path.join(dataDir, "candidates.json")
        );

        assert.ok(manifestRaw.includes("\n  "));

        const dataEntries = yield* fs.readDirectory(dataDir);
        assert.ok(dataEntries.every((name) => !name.startsWith(".publish-")));

        yield* run(["prompts", "--per-level", "5", "--batch-size", "12"]);

        const promptFiles = yield* fs.readDirectory(
          path.join(dataDir, "prompts")
        );

        assert.ok(promptFiles.length >= 2);

        yield* run(["stats", "--per-level", "5"]);

        yield* run(["compile", "--per-level", "5", "--dry-run"]);
        assert.equal(yield* fs.exists(catalogOut), false);

        const strictFailure = yield* Effect.flip(
          run(["compile", "--per-level", "5", "--strict-review"])
        );

        assert.ok(Schema.is(QuotaShortfallError)(strictFailure));

        const customOut = path.join(tmpDir, "custom", "catalog.ts");
        yield* run(["compile", "--per-level", "5", "--out", customOut]);
        const emitted = yield* fs.readFileString(customOut);
        assert.ok(emitted.includes('import { make } from "#puzzle/rack";'));
        assert.ok(emitted.includes("export const catalog = ["));

        const outEntries = yield* fs.readDirectory(path.dirname(customOut));
        assert.deepEqual(outEntries, ["catalog.ts"]);

        yield* fs.writeFileString(
          path.join(dataDir, "reviews.json"),
          '{"version":1,"verdicts":{"L1-STARE":{"status":"trim"}}}'
        );

        const badReviewFailure = yield* Effect.flip(
          run(["compile", "--per-level", "5"])
        );

        assert.ok(Schema.is(InvalidReviewFileError)(badReviewFailure));
      })
    ).pipe(Effect.provide(BunServices.layer))
);
