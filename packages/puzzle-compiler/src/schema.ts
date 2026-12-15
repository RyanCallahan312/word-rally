import { difficulty, levels } from "@word-rally/core/puzzle";
import { Array as Arr, Option, Schema, pipe } from "effect";
import { CliError } from "effect/cli";

export const NonNegativeInt = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0)
);

export const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const AnswerWord = Schema.String.check(
  Schema.isPattern(/^[A-Z]{3,9}$/u)
);

export const RootWord = Schema.String.check(Schema.isPattern(/^[A-Z]{5,9}$/u));

export const LevelNumber = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: levels.length })
);

export const WordEntry = Schema.Struct({
  word: AnswerWord,
  rank: NonNegativeInt,
});

export type WordEntryData = typeof WordEntry.Type;

export const LengthQuota = Schema.Struct({
  length: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 9 })),
  count: NonNegativeInt,
});

export type LengthQuotaData = typeof LengthQuota.Type;

export const LevelPlan = Schema.Struct({
  level: LevelNumber,
  quotas: Schema.Array(LengthQuota),
});

export type LevelPlanData = typeof LevelPlan.Type;

export const CandidateSpec = Schema.Struct({
  id: Schema.NonEmptyString,
  level: LevelNumber,
  root: RootWord,
  rack: Schema.String.check(Schema.isPattern(/^[A-Z]{5,9}$/u)),
  decoys: Schema.String.check(Schema.isPattern(/^[A-Z]{0,2}$/u)),
  hidden: Schema.UniqueArray(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 }))
  ),
  answers: Schema.UniqueArray(AnswerWord).check(Schema.isBetweenLength(8, 16)),
  extras: Schema.optionalKey(Schema.UniqueArray(AnswerWord)),
  totalSubWords: Schema.Int.check(Schema.isGreaterThanOrEqualTo(8)),
  rootRank: NonNegativeInt,
}).check(
  Schema.makeFilter(
    (spec) => {
      const answerSet = new Set(spec.answers);

      return (
        spec.rack === `${spec.root}${spec.decoys}` &&
        answerSet.has(spec.root) &&
        spec.totalSubWords >= spec.answers.length &&
        (spec.extras === undefined ||
          pipe(
            spec.extras,
            Arr.every((word) => !answerSet.has(word))
          )) &&
        pipe(
          spec.hidden,
          Arr.every((index) => index < spec.rack.length)
        ) &&
        Option.exists(
          difficulty(spec.level),
          (rule) => spec.hidden.length === rule.hidden
        )
      );
    },
    {
      message:
        "Candidate rack, root coverage, sub-word count, and hidden indices must match level rules",
    }
  )
);

export type CandidateSpecData = typeof CandidateSpec.Type;

export const KeepVerdict = Schema.Struct({
  status: Schema.tag("keep"),
  note: Schema.optionalKey(Schema.String),
});

export const DropVerdict = Schema.Struct({
  status: Schema.tag("drop"),
  note: Schema.optionalKey(Schema.String),
});

export const TrimVerdict = Schema.Struct({
  status: Schema.tag("trim"),
  removeWords: Schema.NonEmptyArray(AnswerWord),
  note: Schema.optionalKey(Schema.String),
});

export const ReviewVerdict = Schema.Union([
  KeepVerdict,
  DropVerdict,
  TrimVerdict,
]).pipe(Schema.toTaggedUnion("status"));

export type ReviewVerdictData = typeof ReviewVerdict.Type;

export const ReviewFile = Schema.Struct({
  version: Schema.Literal(1),
  verdicts: Schema.Record(Schema.String, ReviewVerdict),
});

export type ReviewFileData = typeof ReviewFile.Type;

export const ReviewFileJson = Schema.fromJsonString(ReviewFile, { space: 2 });

export const CandidateManifest = Schema.Struct({
  version: Schema.Literal(1),
  seed: Schema.NonEmptyString,
  perLevel: PositiveInt,
  candidates: Schema.Array(CandidateSpec),
});

export type CandidateManifestData = typeof CandidateManifest.Type;

export const CandidateManifestJson = Schema.fromJsonString(CandidateManifest, {
  space: 2,
});

export const SolveOptions = Schema.Struct({
  perLevel: Schema.optionalKey(PositiveInt),
  reserveMultiplier: Schema.optionalKey(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))
  ),
  minAnswers: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 6, maximum: 16 }))
  ),
  maxAnswers: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 6, maximum: 16 }))
  ),
  seed: Schema.optionalKey(Schema.NonEmptyString),
}).check(
  Schema.makeFilter(
    (opts) => (opts.minAnswers ?? 8) <= (opts.maxAnswers ?? 16),
    { message: "minAnswers must not exceed maxAnswers" }
  )
);

export type SolveOptionsData = typeof SolveOptions.Type;

export const ApplyReviewOptions = Schema.Struct({
  perLevel: Schema.optionalKey(PositiveInt),
  minAnswers: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 6, maximum: 16 }))
  ),
  strictReview: Schema.optionalKey(Schema.Boolean),
});

export type ApplyReviewOptionsData = typeof ApplyReviewOptions.Type;

export const ReviewStats = Schema.Struct({
  reviewedKeep: NonNegativeInt,
  reviewedTrim: NonNegativeInt,
  reviewedDrop: NonNegativeInt,
  unreviewedUsed: NonNegativeInt,
  trimmedInvalid: NonNegativeInt,
  shortfalls: Schema.Array(Schema.String),
});

export const ReviewOutcome = Schema.Struct({
  selected: Schema.Array(CandidateSpec),
  stats: ReviewStats,
});

export type ReviewOutcomeData = typeof ReviewOutcome.Type;

export const CatalogSummary = Schema.Struct({
  total: NonNegativeInt,
  byLevel: Schema.Record(Schema.String, NonNegativeInt),
  byRootLength: Schema.Record(Schema.String, NonNegativeInt),
  minAnswers: NonNegativeInt,
  maxAnswers: NonNegativeInt,
  minWordLength: NonNegativeInt,
});

export type CatalogSummaryData = typeof CatalogSummary.Type;

export const WorkspacePaths = Schema.Struct({
  dataDir: Schema.NonEmptyString,
  defaultCatalogOut: Schema.NonEmptyString,
});

export type WorkspacePathsData = typeof WorkspacePaths.Type;

export class WorkspaceIoError extends Schema.TaggedError<
  WorkspaceIoError,
  { readonly brand: unique symbol }
>()("WorkspaceIoError", {
  operation: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  cause: Schema.Defect(),
}) {
  override get [CliError.userMessage]() {
    return `Failed to ${this.operation} ${this.path}`;
  }
}

export class InvalidManifestError extends Schema.TaggedError<
  InvalidManifestError,
  { readonly brand: unique symbol }
>()("InvalidManifestError", {
  path: Schema.NonEmptyString,
  cause: Schema.Defect(),
}) {
  override get [CliError.userMessage]() {
    return `Invalid candidate manifest at ${this.path}`;
  }
}

export class InvalidReviewFileError extends Schema.TaggedError<
  InvalidReviewFileError,
  { readonly brand: unique symbol }
>()("InvalidReviewFileError", {
  path: Schema.NonEmptyString,
  cause: Schema.Defect(),
}) {
  override get [CliError.userMessage]() {
    return `Invalid review file at ${this.path}`;
  }
}

export class QuotaShortfallError extends Schema.TaggedError<
  QuotaShortfallError,
  { readonly brand: unique symbol }
>()("QuotaShortfallError", {
  shortfalls: Schema.NonEmptyArray(Schema.String),
}) {
  override get [CliError.userMessage]() {
    return `Insufficient puzzles to satisfy level quotas:\n- ${this.shortfalls.join("\n- ")}`;
  }
}

export class InvalidCompiledPuzzleError extends Schema.TaggedError<
  InvalidCompiledPuzzleError,
  { readonly brand: unique symbol }
>()("InvalidCompiledPuzzleError", {
  candidateId: Schema.NonEmptyString,
}) {
  override get [CliError.userMessage]() {
    return `Compiled puzzle ${this.candidateId} failed @word-rally/core Puzzle schema validation`;
  }
}
