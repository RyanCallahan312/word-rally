import assert from "node:assert/strict";

import { BunServices } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import { memoryFileSystemLayer } from "@word-rally/test-support/memory-fs";
import { Effect, FileSystem, Layer, Option, Path, Schema, Stdio } from "effect";
import { CliError, Command } from "effect/cli";
import { TestConsole } from "effect/testing";

import { cli, ReviewSelection } from "#cli";
import { applyReview } from "#review";
import {
  CandidateManifestJson,
  CandidateSpec,
  InvalidCompiledPuzzleError,
  InvalidManifestError,
  InvalidReviewFileError,
  QuotaShortfallError,
  ReviewFile,
  WorkspaceIoError,
  WorkspacePaths,
} from "#schema";
import { PuzzleWorkspace } from "#workspace";

const paths = WorkspacePaths.make({
  dataDir: "/mem",
  defaultCatalogOut: "/out/catalog.ts",
});

const manifestPath = "/mem/candidates.json";
const prompts = "/mem/prompts";

// Eight four-letter alternatives per root leave one spare answer for a trim.
// Two fives and four sevens let the reserve backfill both early levels.
const words = [
  "STARE",
  "BLINK",
  "PAINTER",
  "CLOUDED",
  "VINTAGE",
  "SEQUOIA",
  "HARMONIC",
  "WONDERFUL",
].flatMap((root) => [
  root,
  ...["0123", "0132", "0213", "0231", "0312", "0321", "1023", "1032"].map(
    (order) =>
      order
        .split("")
        .map((i) => root.charAt(Number(i)))
        .join("")
  ),
]);

const environment = PuzzleWorkspace.layer(paths).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      BunServices.layer,
      memoryFileSystemLayer,
      Path.layer,
      Stdio.layerTest({}),
      TestConsole.layer
    )
  )
);

const run = (...argv: string[]) =>
  Command.runWith(cli, { version: "0.0.0" })(argv);

it.effect(
  "compile help explains how to validate a catalog safely before publishing",
  () =>
    Effect.gen(function* help() {
      yield* run("compile", "--help");

      const helpText = (yield* TestConsole.logLines)
        .join(" ")
        .replaceAll(/\s+/gu, " ");

      assert.ok(helpText.includes("puzzle-compiler compile"), helpText);
      assert.ok(helpText.includes("without writing catalog.ts"), helpText);
      assert.ok(helpText.includes("approved in reviews.json"), helpText);
      assert.ok(helpText.includes("Custom output path"), helpText);
    }).pipe(Effect.provide(environment))
);

const one = ["--per-level", "1", "--reserve", "1", "--seed", "cli-test"];

const setup = Effect.gen(function* setup() {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString("/mem/words.txt", [...words, "BANNED"].join("\n"));
  yield* fs.writeFileString("/mem/denylist.txt", "BANNED\n");

  return fs;
});

const summary = [
  "  by level:  L1=1 L2=1 L3=1 L4=1 L5=1",
  "  by length: 5L=1 6L=0 7L=2 8L=1 9L=1",
  "  answers:   9..9 words (min word length 4)",
].join("\n");

it.effect(
  "generates missing candidates and compiles to the default path without ENABLE1",
  () =>
    Effect.gen(function* fallback() {
      const fs = yield* setup;
      const workspace = yield* PuzzleWorkspace;
      const loads = { roots: 0, answers: 0 };

      yield* run("stats", ...one).pipe(
        Effect.provideService(PuzzleWorkspace, {
          ...workspace,
          loadLexicon: () =>
            Effect.suspend(() => {
              loads.roots += 1;

              return workspace.loadLexicon();
            }),
          loadAnswerLexicon: () =>
            Effect.suspend(() => {
              loads.answers += 1;

              return workspace.loadAnswerLexicon();
            }),
        })
      );
      assert.deepEqual(loads, { roots: 1, answers: 1 });
      const raw = yield* fs.readFileString(manifestPath);
      assert.ok(raw.includes("\n  "));
      assert.ok(
        (yield* fs.readDirectory("/mem")).every(
          (name) => !name.startsWith(".publish-")
        )
      );
      const saved = yield* Schema.decodeEffect(CandidateManifestJson)(raw);
      assert.equal(saved.seed, "cli-test");
      assert.equal(saved.perLevel, 1);
      assert.equal(saved.candidates.length, 5);

      yield* run("compile", "--per-level", "1", "--dry-run");
      assert.equal(yield* fs.exists(paths.defaultCatalogOut), false);
      yield* run("compile", "--per-level", "1");
      const source = yield* fs.readFileString(paths.defaultCatalogOut);
      assert.ok(source.includes('import { make } from "#puzzle/rack";'));
      assert.ok(source.includes("export const catalog = ["));
      assert.ok(
        source.includes('"STAR STRA SATR SART SRTA SRAT TSAR TSRA STARE"\n')
      );
      assert.deepEqual(yield* fs.readDirectory("/out"), ["catalog.ts"]);
      const logs = yield* TestConsole.logLines;
      assert.equal(
        logs[0],
        `Lexicon: 72 words (4..9 letters)\nAnswer lexicon: using root lexicon\nCandidate pool: 5 puzzles\nReviews loaded: 0 verdicts\nCompiled selection: 5 puzzles\n${summary}`
      );
      assert.equal(logs.at(-2), "Wrote /out/catalog.ts");
      assert.equal(
        logs.at(-1),
        `Compiled catalog: 5 puzzles\n${summary}\n  reviews:   keep=0 trim=0 drop=0 unreviewed=5`
      );
    }).pipe(Effect.provide(environment))
);

it.effect(
  "reuses the reviewed pool for selection, but candidates regenerates it with the requested reserve",
  () =>
    Effect.gen(function* reuse() {
      const fs = yield* setup;
      yield* run("candidates", ...one);
      const raw = yield* fs.readFileString(manifestPath);
      const { ino } = yield* fs.stat(manifestPath);
      const changed = ["--seed", "different", "--reserve", "1.5"];
      yield* run("prompts", "--per-level", "2", ...changed);
      yield* run("stats", "--per-level", "1", ...changed);

      const error = yield* Effect.flip(
        run("compile", "--per-level", "2", ...changed)
      );

      assert.ok(Schema.is(QuotaShortfallError)(error));
      assert.ok(error.shortfalls.includes("Level 1 length 6: got 0 of 1"));
      assert.equal(yield* fs.readFileString(manifestPath), raw);
      assert.deepEqual((yield* fs.stat(manifestPath)).ino, ino);
      const logs = yield* TestConsole.logLines;
      assert.equal(logs[0], `Generated candidates: 5 puzzles\n${summary}`);
      assert.equal(
        logs.filter(
          (line) =>
            line ===
            "Using candidates.json (seed=cli-test, per-level=1). Run candidates to change generation settings."
        ).length,
        3
      );

      yield* run("candidates", "--per-level", "1", ...changed);

      const saved = yield* Schema.decodeEffect(CandidateManifestJson)(
        yield* fs.readFileString(manifestPath)
      );

      assert.equal(saved.seed, "different");
      assert.deepEqual(
        saved.candidates.map((spec) => spec.level),
        [1, 1, 2, 2, 3, 3, 4, 5]
      );
    }).pipe(Effect.provide(environment))
);

it.effect(
  "prompts removes only obsolete numbered files after a smaller rebuild, including an empty pool",
  () =>
    Effect.gen(function* rebuild() {
      const fs = yield* setup;
      yield* run("prompts", ...one, "--batch-size", "1");
      assert.equal((yield* fs.readDirectory(prompts)).length, 5);

      for (const name of [
        "notes.md",
        "batch-2.md",
        "batch-100.md",
        "batch-05.md.bak",
      ]) {
        yield* fs.writeFileString(`${prompts}/${name}`, "old");
      }

      yield* fs.makeDirectory(`${prompts}/batch-99.md`);
      yield* run("prompts", "--batch-size", "5");
      assert.deepEqual((yield* fs.readDirectory(prompts)).toSorted(), [
        "batch-01.md",
        "batch-05.md.bak",
        "batch-2.md",
        "batch-99.md",
        "notes.md",
      ]);
      assert.ok(
        (yield* fs.readFileString(`${prompts}/batch-01.md`)).includes(
          "Batch 1 / 1"
        )
      );
      assert.equal(
        (yield* TestConsole.logLines).at(-1),
        "Wrote 1 review prompt files to /mem/prompts"
      );
      yield* fs.writeFileString("/mem/words.txt", "");
      yield* run("candidates");
      yield* run("prompts");
      assert.equal(yield* fs.exists(`${prompts}/batch-01.md`), false);
      assert.equal(yield* fs.readFileString(`${prompts}/notes.md`), "old");
    }).pipe(Effect.provide(environment))
);

it.effect(
  "prompts keeps the previous batches when the second of two new batches fails",
  () =>
    Effect.gen(function* refusal() {
      const fs = yield* setup;
      yield* run("prompts", ...one, "--batch-size", "1");
      const workspace = yield* PuzzleWorkspace;
      const first = yield* fs.readFileString(`${prompts}/batch-01.md`);
      const fourth = yield* fs.readFileString(`${prompts}/batch-04.md`);
      const fifth = yield* fs.readFileString(`${prompts}/batch-05.md`);
      const cause = yield* Effect.flip(fs.stat("/mem/missing"));

      const denied = new WorkspaceIoError({
        cause,
        operation: "publish",
        path: `${prompts}/batch-02.md`,
      });

      const failure = yield* run("prompts", "--batch-size", "3").pipe(
        Effect.provideService(PuzzleWorkspace, {
          ...workspace,
          writePromptBatch: (name, content) =>
            name === "batch-02.md"
              ? Effect.fail(denied)
              : workspace.writePromptBatch(name, content),
        }),
        Effect.flip
      );

      assert.equal(failure, denied);
      assert.notEqual(
        yield* fs.readFileString(`${prompts}/batch-01.md`),
        first
      );
      assert.equal(yield* fs.readFileString(`${prompts}/batch-04.md`), fourth);
      assert.equal(yield* fs.readFileString(`${prompts}/batch-05.md`), fifth);
      assert.equal((yield* fs.readDirectory(prompts)).length, 5);
    }).pipe(Effect.provide(environment))
);

it.effect(
  "strict compile rejects a trim below eight answers even with spare unreviewed subwords",
  () =>
    Effect.gen(function* invalidTrim() {
      const fs = yield* setup;
      yield* run("candidates", ...one);
      const workspace = yield* PuzzleWorkspace;
      const manifest = Option.getOrThrow(yield* workspace.loadManifest());
      const [first, ...rest] = manifest.candidates;
      assert.ok(first);

      const [spare, ...answers] = first.answers.filter(
        (word) => word !== first.root
      );

      assert.ok(
        spare !== undefined &&
          spare !== "" &&
          answers[0] !== undefined &&
          answers[0] !== ""
      );

      const reviewed = CandidateSpec.make({
        ...first,
        answers: first.answers.filter((word) => word !== spare),
      });

      assert.equal(reviewed.answers.length, 8);
      yield* workspace.writeManifest({
        ...manifest,
        candidates: [reviewed, ...rest],
      });
      yield* workspace.writeReviewFile(
        ReviewFile.make({
          version: 1,
          verdicts: {
            ...Object.fromEntries(
              rest.map(({ id }) => [id, { status: "keep" as const }])
            ),
            [first.id]: {
              status: "trim",
              removeWords: [answers[0]],
              note: "remove",
            },
          },
        })
      );
      let trimmedInvalid = 0;

      const failure = yield* run("compile", ...one, "--strict-review").pipe(
        Effect.provideService(ReviewSelection, (...args) => {
          const outcome = applyReview(...args);
          ({ trimmedInvalid } = outcome.stats);

          return outcome;
        }),
        Effect.flip
      );

      assert.ok(Schema.is(QuotaShortfallError)(failure));
      assert.deepEqual(failure.shortfalls, ["Level 1 length 5: got 0 of 1"]);
      assert.equal(trimmedInvalid, 1);
      assert.equal(yield* fs.exists(paths.defaultCatalogOut), false);
    }).pipe(Effect.provide(environment))
);

it.effect.prop(
  "strict compile backfills a dropped rack, trims a reviewed board and excludes unapproved puzzles",
  [
    Schema.Boolean,
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7 })),
    Schema.String,
  ],
  ([swap, index, note]) =>
    Effect.gen(function* strict() {
      const fs = yield* setup;
      yield* fs.writeFileString("/mem/enable1.txt", "ARE\nINK\nBANNED\n");
      yield* run("candidates", "--per-level", "1", "--reserve", "2");
      const workspace = yield* PuzzleWorkspace;
      const { candidates } = Option.getOrThrow(yield* workspace.loadManifest());
      const chosen = candidates[Number(swap)];
      const dropped = candidates[Number(!swap)];

      const rest = [2, 3, 4, 5].map((level) =>
        candidates.find((spec) => spec.level === level)
      );

      assert.ok(chosen && dropped);
      const remove = chosen.answers[index];
      assert.ok(remove !== undefined && remove !== "");

      const verdicts = ReviewFile.make({
        version: 1,
        verdicts: {
          [chosen.id]: { status: "trim", removeWords: [remove], note },
          [dropped.id]: { status: "drop", note },
          ...Object.fromEntries(
            rest.map((spec) => {
              assert.ok(spec);

              return [spec.id, { status: "keep" as const, note }];
            })
          ),
        },
      });

      yield* workspace.writeReviewFile(verdicts);
      yield* run("stats", "--per-level", "1", "--strict-review");
      assert.equal(
        (yield* TestConsole.logLines).at(-1),
        `Lexicon: 72 words (4..9 letters)\nAnswer lexicon: 2 words (3..9 letters)\nCandidate pool: 8 puzzles\nReviews loaded: 6 verdicts\nCompiled selection: 5 puzzles\n${summary.replace("9..9", "8..9")}`
      );
      yield* run(
        "compile",
        "--per-level",
        "1",
        "--strict-review",
        "--out",
        "/custom/catalog.ts"
      );
      const source = yield* fs.readFileString("/custom/catalog.ts");
      assert.ok(
        source.includes(
          `"${chosen.answers.filter((answer) => answer !== remove).join(" ")}"`
        )
      );
      assert.ok(source.includes(swap ? '"INK"' : '"ARE"'));
      assert.ok(!source.includes(dropped.root));
      assert.equal(yield* fs.exists(paths.defaultCatalogOut), false);
      assert.deepEqual(yield* fs.readDirectory("/custom"), ["catalog.ts"]);
      assert.equal(
        (yield* TestConsole.logLines).at(-1),
        `Compiled catalog: 5 puzzles\n${summary.replace("9..9", "8..9")}\n  reviews:   keep=4 trim=1 drop=1 unreviewed=0`
      );
    }).pipe(Effect.provide(environment)),
  { arbitrary: { seed: "cli-review", runs: 16 } }
);

it.effect(
  "reports missing input, malformed records and strict shortfalls without publishing",
  () =>
    Effect.gen(function* failures() {
      const rejected = yield* Effect.flip(
        run("candidates", "--reserve", "0.75")
      );

      assert.ok(Schema.is(CliError.ShowHelp)(rejected));
      const io = yield* Effect.flip(run("candidates"));
      assert.ok(Schema.is(WorkspaceIoError)(io));
      assert.equal(io.path, "/mem/words.txt");
      assert.equal(io.operation, "read");
      const fs = yield* setup;
      yield* fs.writeFileString(manifestPath, "{}");
      assert.ok(
        Schema.is(InvalidManifestError)(yield* Effect.flip(run("prompts")))
      );
      yield* run("candidates", ...one);

      const missing = yield* Effect.flip(
        run("compile", "--per-level", "1", "--strict-review")
      );

      assert.ok(Schema.is(QuotaShortfallError)(missing));
      assert.equal(missing.shortfalls.length, 5);
      yield* fs.writeFileString(
        "/mem/reviews.json",
        '{"version":1,"verdicts":{"L1-STARE":{"status":"trim"}}}'
      );
      assert.ok(
        Schema.is(InvalidReviewFileError)(yield* Effect.flip(run("compile")))
      );
      assert.equal(yield* fs.exists(paths.defaultCatalogOut), false);
    }).pipe(Effect.provide(environment))
);

// A normal review rejects broken boards early. Simulate a review regression
// that lets a schema-valid but unplayable level-one decoy reach the CLI.
for (const method of ["attachExtras", "toCorePuzzle"] as const) {
  it.effect(`compile reports the candidate when ${method} rejects it`, () =>
    Effect.gen(function* invalid() {
      const fs = yield* setup;
      yield* run("candidates", ...one);

      if (method === "attachExtras") {
        yield* fs.writeFileString("/mem/enable1.txt", "ARE\n");
      }

      const broken = Layer.succeed(ReviewSelection, (...args) => {
        const result = applyReview(...args);

        return {
          ...result,
          selected: result.selected.map((spec) =>
            spec.level === 1
              ? CandidateSpec.make({
                  ...spec,
                  rack: `${spec.root}X`,
                  decoys: "X",
                })
              : spec
          ),
        };
      });

      const failure = yield* run("compile", "--per-level", "1").pipe(
        Effect.provide(broken),
        Effect.flip
      );

      assert.ok(Schema.is(InvalidCompiledPuzzleError)(failure));
      assert.equal(failure.candidateId, "L1-STARE");
      assert.equal(yield* fs.exists(paths.defaultCatalogOut), false);
    }).pipe(Effect.provide(environment))
  );
}
