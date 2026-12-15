import { BunRuntime, BunServices } from "@effect/platform-bun";
import { levels } from "@word-rally/core/puzzle";
import {
  Array as Arr,
  Console,
  Effect,
  Layer,
  Option,
  Path,
  Schema,
  pipe,
} from "effect";
import { Command, Flag } from "effect/cli";

import { emitCatalogSource, summarizePuzzles } from "#emit";
import { applyReview, chunkCandidates, formatReviewPrompt } from "#review";
import {
  CandidateManifest,
  InvalidCompiledPuzzleError,
  PositiveInt,
  QuotaShortfallError,
  ReviewVerdict,
  WorkspacePaths,
} from "#schema";
import type {
  CandidateSpecData,
  CatalogSummaryData,
  ReviewFileData,
} from "#schema";
import {
  attachExtras,
  generateCandidates,
  popularizeAnswers,
  toCorePuzzle,
} from "#solver";
import { PuzzleWorkspace } from "#workspace";

const perLevelFlag = Flag.Int("per-level").pipe(
  Flag.withSchema(PositiveInt),
  Flag.withDefault(50),
  Flag.withDescription("Target puzzle count per difficulty level")
);

const reserveFlag = Flag.Finite("reserve").pipe(
  Flag.withSchema(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))),
  Flag.withDefault(1.5),
  Flag.withDescription("Reserve multiplier for candidate generation")
);

const seedFlag = Flag.String("seed").pipe(
  Flag.withSchema(Schema.NonEmptyString),
  Flag.withDefault("word-rally-v2"),
  Flag.withDescription("Deterministic seed for candidate generation")
);

const batchSizeFlag = Flag.Int("batch-size").pipe(
  Flag.withSchema(PositiveInt),
  Flag.withDefault(40),
  Flag.withDescription("Number of candidates per review prompt batch")
);

const strictReviewFlag = Flag.Boolean("strict-review").pipe(
  Flag.withDefault(false),
  Flag.withDescription(
    "Require every emitted puzzle to be approved in reviews.json"
  )
);

const dryRunFlag = Flag.Boolean("dry-run").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Validate and summarize without writing catalog.ts")
);

const outFlag = Flag.String("out").pipe(
  Flag.withSchema(Schema.NonEmptyString),
  Flag.optional,
  Flag.withDescription("Custom output path for the generated catalog module")
);

const formatSummary = (label: string, summary: CatalogSummaryData): string => {
  const levelsLine = pipe(
    levels,
    Arr.map(
      (_, index) =>
        `L${String(index + 1)}=${String(summary.byLevel[String(index + 1)] ?? 0)}`
    ),
    Arr.join(" ")
  );

  const lengthsLine = [5, 6, 7, 8, 9]
    .map(
      (len) =>
        `${String(len)}L=${String(summary.byRootLength[String(len)] ?? 0)}`
    )
    .join(" ");

  return [
    `${label}: ${String(summary.total)} puzzles`,
    `  by level:  ${levelsLine}`,
    `  by length: ${lengthsLine}`,
    `  answers:   ${String(summary.minAnswers)}..${String(summary.maxAnswers)} words (min word length ${String(summary.minWordLength)})`,
  ].join("\n");
};

const removedFor = (
  reviewFile: ReviewFileData,
  id: string
): ReadonlySet<string> | undefined => {
  const verdict = reviewFile.verdicts[id];

  return verdict && ReviewVerdict.guards.trim(verdict)
    ? new Set(verdict.removeWords)
    : undefined;
};

const prepareCandidates = Effect.fn("PuzzleCompiler.prepareCandidates")(
  function* prepareCandidates(
    candidates: readonly CandidateSpecData[],
    reviewFile: ReviewFileData
  ) {
    const workspace = yield* PuzzleWorkspace;
    const rootIndex = yield* workspace.loadLexicon();

    return candidates.map((spec) =>
      popularizeAnswers(spec, rootIndex, removedFor(reviewFile, spec.id))
    );
  }
);

const enrichWithExtras = Effect.fn("PuzzleCompiler.enrichWithExtras")(
  function* enrichWithExtras(selected: readonly CandidateSpecData[]) {
    const workspace = yield* PuzzleWorkspace;
    const answerIndex = yield* workspace.loadAnswerLexicon();

    if (Option.isNone(answerIndex)) {
      return selected;
    }

    const enriched: CandidateSpecData[] = [];

    for (const spec of selected) {
      const next = attachExtras(spec, answerIndex.value);

      if (Option.isNone(next)) {
        return yield* new InvalidCompiledPuzzleError({
          candidateId: spec.id,
        });
      }

      enriched.push(next.value);
    }

    return enriched;
  }
);

const ensureManifest = Effect.fn("PuzzleCompiler.ensureManifest")(
  function* ensureManifest(
    perLevel: number,
    reserve: number,
    seed: string,
    regenerate: boolean
  ) {
    const workspace = yield* PuzzleWorkspace;

    if (!regenerate) {
      const existing = yield* workspace.loadManifest();

      if (Option.isSome(existing)) {
        return existing.value;
      }
    }

    const index = yield* workspace.loadLexicon();

    const candidates = yield* generateCandidates(index, {
      perLevel,
      reserveMultiplier: reserve,
      seed,
    });

    const manifest = CandidateManifest.make({
      version: 1,
      seed,
      perLevel,
      candidates: [...candidates],
    });

    yield* workspace.writeManifest(manifest);

    return manifest;
  }
);

const candidatesCommand = Command.make(
  "candidates",
  {
    perLevel: perLevelFlag,
    reserve: reserveFlag,
    seed: seedFlag,
  },
  ({ perLevel, reserve, seed }) =>
    Effect.gen(function* runCandidates() {
      const manifest = yield* ensureManifest(perLevel, reserve, seed, true);
      const summary = summarizePuzzles(manifest.candidates);
      yield* Console.log(formatSummary("Generated candidates", summary));
    })
).pipe(
  Command.withDescription("Generate candidate puzzles from the curated lexicon")
);

const promptsCommand = Command.make(
  "prompts",
  {
    perLevel: perLevelFlag,
    reserve: reserveFlag,
    seed: seedFlag,
    batchSize: batchSizeFlag,
  },
  ({ perLevel, reserve, seed, batchSize }) =>
    Effect.gen(function* runPrompts() {
      const workspace = yield* PuzzleWorkspace;
      const manifest = yield* ensureManifest(perLevel, reserve, seed, false);
      const batches = chunkCandidates(manifest.candidates, batchSize);

      yield* Effect.forEach(
        batches,
        (batch, index) => {
          const name = `batch-${String(index + 1).padStart(2, "0")}.md`;
          const content = formatReviewPrompt(batch, index + 1, batches.length);

          return workspace.writePromptBatch(name, content);
        },
        { concurrency: 1 }
      );

      yield* Console.log(
        `Wrote ${String(batches.length)} review prompt files to ${workspace.promptsDir}`
      );
    })
).pipe(
  Command.withDescription(
    "Export markdown review batches for an offline LLM pass"
  )
);

const statsCommand = Command.make(
  "stats",
  {
    perLevel: perLevelFlag,
    reserve: reserveFlag,
    seed: seedFlag,
    strictReview: strictReviewFlag,
  },
  ({ perLevel, reserve, seed, strictReview }) =>
    Effect.gen(function* runStats() {
      const workspace = yield* PuzzleWorkspace;
      const index = yield* workspace.loadLexicon();
      const manifest = yield* ensureManifest(perLevel, reserve, seed, false);
      const reviewFile = yield* workspace.loadReviewFile();

      const prepared = yield* prepareCandidates(
        manifest.candidates,
        reviewFile
      );

      const outcome = applyReview(prepared, reviewFile, {
        perLevel,
        strictReview,
      });

      const answerIndex = yield* workspace.loadAnswerLexicon();
      const selected = yield* enrichWithExtras(outcome.selected);
      const summary = summarizePuzzles(selected);

      const answerLine = Option.match(answerIndex, {
        onNone: () => "Answer lexicon: using root lexicon",
        onSome: (answers) =>
          `Answer lexicon: ${String(answers.entries.length)} words (3..9 letters)`,
      });

      yield* Console.log(
        [
          `Lexicon: ${String(index.entries.length)} words (4..9 letters)`,
          answerLine,
          `Candidate pool: ${String(manifest.candidates.length)} puzzles`,
          `Reviews loaded: ${String(Object.keys(reviewFile.verdicts).length)} verdicts`,
          formatSummary("Compiled selection", summary),
        ].join("\n")
      );
    })
).pipe(
  Command.withDescription("Inspect lexicon, candidates, and review stats")
);

const compileCommand = Command.make(
  "compile",
  {
    perLevel: perLevelFlag,
    reserve: reserveFlag,
    seed: seedFlag,
    strictReview: strictReviewFlag,
    dryRun: dryRunFlag,
    out: outFlag,
  },
  ({ perLevel, reserve, seed, strictReview, dryRun, out }) =>
    Effect.gen(function* runCompile() {
      const workspace = yield* PuzzleWorkspace;
      const manifest = yield* ensureManifest(perLevel, reserve, seed, false);
      const reviewFile = yield* workspace.loadReviewFile();

      const prepared = yield* prepareCandidates(
        manifest.candidates,
        reviewFile
      );

      const outcome = applyReview(prepared, reviewFile, {
        perLevel,
        strictReview,
      });

      if (Arr.isReadonlyArrayNonEmpty(outcome.stats.shortfalls)) {
        return yield* new QuotaShortfallError({
          shortfalls: outcome.stats.shortfalls,
        });
      }

      const selected = yield* enrichWithExtras(outcome.selected);

      for (const spec of selected) {
        if (Option.isNone(toCorePuzzle(spec))) {
          return yield* new InvalidCompiledPuzzleError({
            candidateId: spec.id,
          });
        }
      }

      const summary = summarizePuzzles(selected);

      if (!dryRun) {
        const source = emitCatalogSource(selected);
        const destination = yield* workspace.writeCatalog(source, out);
        yield* Console.log(`Wrote ${destination}`);
      }

      yield* Console.log(
        [
          formatSummary("Compiled catalog", summary),
          `  reviews:   keep=${String(outcome.stats.reviewedKeep)} trim=${String(outcome.stats.reviewedTrim)} drop=${String(outcome.stats.reviewedDrop)} unreviewed=${String(outcome.stats.unreviewedUsed)}`,
        ].join("\n")
      );
    })
).pipe(
  Command.withDescription(
    "Apply reviews and emit packages/core/src/puzzle/catalog.ts"
  )
);

export const cli = Command.make("puzzle-compiler").pipe(
  Command.withDescription("Offline Word Rally puzzle generator and compiler"),
  Command.withSubcommands([
    candidatesCommand,
    promptsCommand,
    compileCommand,
    statsCommand,
  ])
);

const defaultWorkspaceLayer = Layer.unwrap(
  Effect.gen(function* resolveDefaultPaths() {
    const path = yield* Path.Path;
    const packageRoot = path.resolve(import.meta.dirname, "..");

    return PuzzleWorkspace.layer(
      WorkspacePaths.make({
        dataDir: path.join(packageRoot, "data"),
        defaultCatalogOut: path.resolve(
          packageRoot,
          "../core/src/puzzle/catalog.ts"
        ),
      })
    );
  })
);

if (import.meta.main) {
  const appLayer = defaultWorkspaceLayer.pipe(
    Layer.provideMerge(BunServices.layer)
  );

  cli.pipe(
    Command.run({ version: "0.0.0" }),
    Effect.provide(appLayer),
    BunRuntime.runMain
  );
}
