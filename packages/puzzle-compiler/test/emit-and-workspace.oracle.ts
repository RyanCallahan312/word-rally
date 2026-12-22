/**
 * This oracle owns src/emit.ts, src/schema.ts and src/workspace.ts where a
 * compiler record crosses a representation boundary. Catalogs preserve
 * playable puzzles and counts; strict JSON and completed workspace writes
 * preserve the caller's records.
 *
 * ```ts
 * emitCatalogSource(specs) // → the same core puzzles in order
 * summarizePuzzles(specs) // → order-independent counts conserving every entry
 * Schema.decodeSync(ReviewFileJson)(json, { onExcessProperty: "error" })
 *   // → the encoded record or rejection of unknown fields, likewise for manifests
 * workspace.writeManifest(manifest) // → complete publication or unchanged destination on I/O failure
 * prompts --batch-size 1 // → one file per candidate, no stale batches
 * workspace.loadAnswerLexicon() // → unblocked words, or none when absent
 * ```
 *
 * Why can a valid catalog still lose playable words? Extras travel separately
 * from board answers. Losing that last argument need not invalidate a rack.
 * Likewise, valid records in memory don't prevent a failed replacement from
 * leaving partial bytes on disk.
 *
 * Both dictionary readers share exclusions, and strict loads identify the
 * path of a malformed record. For every valid catalog, reading its make calls must yield the same puzzles
 * as direct conversion. For every permutation the summary must be unchanged
 * and both histograms must count each input once. For every manifest and
 * review, strict JSON must recover the record and reject excess fields,
 * including on candidates and verdicts. A single invalid rack, slot, bonus,
 * hidden index or count must invalidate the manifest. For every sequence of manifest,
 * review, prompt and catalog writes, each destination must retain its last
 * successful publication even after invalid writes, with no staged file left. For every completed
 * prompt rebuild, obsolete numbered batches disappear, but unrelated
 * files and directories remain. Refused listing and removal must
 * identify the failed path and operation just like other workspace I/O.
 * Pipeline steps 1–3 and the strict codec and publication tests in
 * compiler.test.ts, workspace.test.ts and cli.test.ts define these boundaries.
 *
 * The semantic comparison runs both consumers, not a source snapshot.
 * Histogram buckets come from groups of inputs. The wire model is the
 * original record; the workspace model keeps successful writes only.
 * Forced histories mix all levels and replace files across directory, staging, write, stat, permission and rename failures.
 * Before replacement, distinct permissions identify each existing destination.
 * The driver reloads records and checks the disk before layer teardown.
 *
 * The reader accepts literal make calls, not arbitrary TypeScript. Synthetic
 * anagrams exercise rack validity, not dictionary quality. Strictness is
 * requested, not assumed of bare codecs. Serial memory storage cannot prove
 * OS durability, races or hostile paths.
 */
import { BunServices } from "@effect/platform-bun";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { GeneratedHistories, Observation } from "@tanstack/oracles";
import { make } from "@word-rally/core/puzzle";
import { memoryFileSystemLayer } from "@word-rally/test-support/memory-fs";
import {
  Effect,
  FileSystem,
  Layer,
  Match,
  Option,
  Path,
  Result,
  Schema,
  Stdio,
} from "effect";
import { CliError, Command } from "effect/cli";
import * as PlatformError from "effect/PlatformError";
import { TestConsole } from "effect/testing";
import * as fc from "fast-check";

import { cli } from "#cli";
import { emitCatalogSource, summarizePuzzles } from "#emit";
import {
  CandidateManifestJson,
  InvalidManifestError,
  InvalidReviewFileError,
  ReviewFileJson,
  WorkspaceIoError,
  WorkspacePaths,
} from "#schema";
import type {
  CandidateManifestData,
  CandidateSpecData,
  ReviewFileData,
  ReviewVerdictData,
} from "#schema";
import { toCorePuzzle } from "#solver";
import { PuzzleWorkspace } from "#workspace";

const authority =
  "compiler.test.ts strict JSON, cli.test.ts publication and puzzle-compiler README, Pipeline steps 1–3.";

const row = fc.record({
  level: fc.integer({ min: 1, max: 5 }),
  size: fc.integer({ min: 0, max: 2 }),
  offset: fc.integer({ min: 0, max: 25 }),
  count: fc.integer({ min: 8, max: 16 }),
  extras: fc.integer({ min: -1, max: 2 }),
  verdict: fc.constantFrom("keep" as const, "drop" as const, "trim" as const),
  note: fc.option(fc.string({ unit: "binary", maxLength: 12 }), {
    nil: undefined,
  }),
});

const batch = fc.record({
  rows: fc.array(row, { maxLength: 8 }),
  base: row,
  text: fc.string({ unit: "binary", maxLength: 20 }),
});

type Batch = typeof batch extends fc.Arbitrary<infer A> ? A : never;

// A spare row lets even an empty draw construct every difficulty.
const mixed = (input: Batch): Batch => ({
  ...input,
  rows: [1, 2, 3, 4, 5, 5, 5].map((level, i) => ({
    ...input.base,
    level,
    size: [0, 1, 0, 1, 0, 1, 2][i] ?? 0,
    count: i === 0 ? 8 : 16,
    extras: (i % 4) - 1,
    verdict: (["keep", "drop"] as const)[i] ?? "trim",
  })),
});

const histories: GeneratedHistories<Batch> = {
  arbitrary: batch,
  runs: 100,
  fixedSeeds: [2701],
  states: ["empty", "mixed"],
  measured: ["singleton"],
  constructed: [
    {
      name: "empty",
      enters: ["empty"],
      build: (base) => ({ ...base, rows: [] }),
    },
    { name: "mixed", enters: ["mixed"], build: mixed },
  ],
};

// Distinct initial letters and three rotations of the remaining letters
// give fifteen unique four-letter anagrams even on a five-letter rack.
const candidate = (r: Batch["base"], index: number): CandidateSpecData => {
  const { level, offset, count } = r;

  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    .repeat(2)
    .slice(offset, offset + 9);

  const n =
    level === 5 ? 7 + r.size : ([5, 6, 6, 7][level - 1] ?? 7) + (r.size % 2);

  const root = letters.slice(0, n);

  const decoys = letters.slice(
    n,
    n + (level === 5 ? 2 - r.size : Number(level >= 3))
  );

  const hidden = level === 1 ? [] : [offset % n];

  if (level >= 4) {
    hidden.push((offset + 1) % n);
  }

  const words = Array.from({ length: 15 }, (_, i) => {
    const rotated = (root + root).slice(i % n, (i % n) + n);
    const tail = rotated.slice(1, 4);
    const turn = Math.floor(i / n);

    return rotated.charAt(0) + tail.slice(turn) + tail.slice(0, turn);
  });

  const spec = {
    id: `${index}-${root}`,
    level,
    root,
    rack: root + decoys,
    decoys,
    hidden,
    answers: [root, ...words.slice(0, count - 1)],
    totalSubWords: count + Math.max(0, r.extras),
    rootRank: offset,
  };

  return r.extras < 0
    ? spec
    : {
        ...spec,
        extras: [root.slice(0, 3), root.slice(1, 4)].slice(0, r.extras),
      };
};

const resolve = ({ rows, text, base }: Batch) => {
  const candidates = rows.map(candidate);
  const verdicts: Record<string, ReviewVerdictData> = {};

  for (const [i, r] of rows.entries()) {
    const spec = candidates[i];

    if (spec) {
      const note = r.note === undefined ? {} : { note: r.note };
      verdicts[spec.id] =
        r.verdict === "trim"
          ? {
              status: "trim",
              removeWords: [spec.answers[1] ?? spec.root],
              ...note,
            }
          : { status: r.verdict, ...note };
    }
  }

  const manifest: CandidateManifestData = {
    version: 1,
    seed: `seed:${text}`,
    perLevel: base.count,
    candidates,
  };

  const review: ReviewFileData = { version: 1, verdicts };

  return { manifest, review };
};

type Records = ReturnType<typeof resolve>;

const reached = ({ manifest: { candidates } }: Records) => {
  if (candidates.length === 0) {
    return ["empty"];
  }

  if (candidates.length === 1) {
    return ["singleton"];
  }

  return new Set(candidates.map((c) => c.level)).size === 5 &&
    new Set(candidates.map((c) => c.decoys.length)).size === 3 &&
    candidates.some((c) => c.extras === undefined) &&
    candidates.some((c) => c.extras?.length === 0) &&
    candidates.some((c) => c.extras?.length === 2)
    ? ["mixed"]
    : [];
};

const fields = Schema.decodeUnknownSync(
  Schema.Record(Schema.String, Schema.Unknown)
);

const calibration = (
  law: string,
  name: string,
  corruptValue: (value: Observation["value"]) => Observation["value"],
  constructed = "mixed"
) => [
  {
    name,
    law,
    history: { constructed },
    corrupt: (trace: readonly Observation[]) =>
      trace.map((o, i) =>
        i === trace.length - 1 ? { ...o, value: corruptValue(o.value) } : o
      ),
  },
];

const capture = <A>(read: () => A) => {
  try {
    return read();
  } catch (error) {
    return { error: String(error) };
  }
};

// Parse the whole array so malformed separators cannot silently skip calls.
const args = Schema.fromJsonString(
  Schema.Tuple([
    Schema.Int,
    Schema.String,
    Schema.String,
    Schema.Array(Schema.Int),
    Schema.String,
    Schema.optionalKey(Schema.String),
  ])
);

const consume = (source: string) => {
  const body =
    /^\s*(?:\/\*[\s\S]*?\*\/\s*)?import\s*\{\s*make\s*\}\s*from\s*"#puzzle\/rack";\s*export\s+const\s+catalog\s*=\s*\[(?<literal>[\s\S]*)\]\s*;?\s*$/u
      .exec(source)
      ?.groups?.["literal"]?.trim();

  if (body === undefined) {
    return null;
  }

  if (!body) {
    return [];
  }

  return body
    .replace(/,\s*$/u, "")
    .split(/,\s*(?=make\s*\()/u)
    .map((entry) => {
      const literal = /^make\s*\((?<literal>[\s\S]*)\)$/u.exec(entry)?.groups?.[
        "literal"
      ];

      return literal === undefined
        ? null
        : make(...Schema.decodeSync(args)(`[${literal}]`));
    });
};

oracleProperty({
  id: "catalog semantics",
  owns: ["src/emit.ts#emitCatalogSource"],
  law: {
    statement:
      "Every emitted catalog reconstructs its direct core puzzles in order.",
    authority,
    limits: "Literal make calls, synthetic racks, at most eight entries.",
  },
  histories,
  resolve,
  reached,
  // The comparison needs both consumers, not a copy of core's sorting.
  model: ({ manifest }) => manifest.candidates.length,
  driver: ({ manifest: { candidates } }, observe) => {
    observe(
      "direct",
      capture(() => candidates.map((c) => Option.getOrThrow(toCorePuzzle(c))))
    );
    observe(
      "emitted",
      capture(() => consume(emitCatalogSource(candidates)))
    );
  },
  check: (_, trace, count) =>
    differs(
      "direct",
      "catalog",
      Array.isArray(trace[0]?.value) ? trace[0].value.length : null,
      count
    ) ??
    differs("emitted", "catalog", trace[1]?.value, trace[0]?.value) ??
    pass,
  calibrations: calibration("catalog", "dropped final make call", (value) =>
    Array.isArray(value) ? value.slice(0, -1) : value
  ),
});

const histogram = (keys: number[]) =>
  Object.fromEntries(
    [...new Set(keys)].map((key) => [
      String(key),
      keys.filter((k) => k === key).length,
    ])
  );

const summary = ({ manifest: { candidates } }: Records) => {
  const counts = candidates.map((c) => c.answers.length);
  const lengths = candidates.flatMap((c) => c.answers.map((w) => w.length));

  return {
    total: candidates.length,
    byLevel: histogram(candidates.map((c) => c.level)),
    byRootLength: histogram(candidates.map((c) => c.root.length)),
    minAnswers: counts.length ? Math.min(...counts) : 0,
    maxAnswers: Math.max(0, ...counts),
    minWordLength: lengths.length ? Math.min(...lengths) : 0,
  };
};

oracleProperty({
  id: "summary conservation",
  owns: ["src/emit.ts#summarizePuzzles"],
  law: {
    statement:
      "Both histograms count each candidate exactly once and permutation preserves the complete summary.",
    authority,
    limits: "Original and reversed order of up to eight entries.",
  },
  histories,
  resolve,
  reached,
  model: summary,
  driver: ({ manifest: { candidates } }, observe) => {
    observe(
      "original",
      capture(() => summarizePuzzles(candidates))
    );
    observe(
      "reversed",
      capture(() => summarizePuzzles(candidates.toReversed()))
    );
  },
  check: (_, trace, expected) =>
    differs(
      "summaries",
      "counts",
      trace.map((o) => o.value),
      [expected, expected]
    ) ?? pass,
  calibrations: calibration(
    "counts",
    "reversal loses all level buckets",
    (value) => ({
      ...fields(value),
      byLevel: {},
    })
  ),
});

// Unknown keys belong on a struct, not directly in the verdict dictionary
// where every string is a legal candidate id.
const strict = { onExcessProperty: "error" } as const;

// Keep every verdict both with and without a note. The largest rack reaches
// hidden slot eight; shorter racks isolate the rack-relative upper bound.
const sharedCases = histories.constructed ?? [];

const wireHistories: GeneratedHistories<Batch> = {
  ...histories,
  states: ["empty", "mixed", "wire boundaries"],
  constructed: [
    ...sharedCases,
    {
      name: "wire boundaries",
      enters: ["wire boundaries"],
      build: (input): Batch => ({
        ...input,
        rows: mixed(input).rows.map((r, i) => ({
          ...r,
          offset: i === 6 ? 8 : 0,
          verdict: (["keep", "drop", "trim"] as const)[i % 3] ?? "trim",
          note: ["", "skip", 'line\n"two"'][i - 3],
        })),
      }),
    },
  ],
};

const wireReached = (records: Records) => {
  const verdicts = Object.values(records.review.verdicts);

  const optionalNotes = ["keep", "drop", "trim"].every(
    (status) =>
      verdicts.some((v) => v.status === status && v.note === undefined) &&
      verdicts.some((v) => v.status === status && v.note !== undefined)
  );

  return optionalNotes &&
    records.manifest.candidates.some((c) => c.hidden.includes(8))
    ? [...reached(records), "wire boundaries"]
    : reached(records);
};

// Read the encoded objects without either compiler schema: compensating
// transforms in the two directions must not hide a lost wire field.
const readJson = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));

const wire = ({ manifest, review }: Records) => {
  const m = Schema.decodeResult(CandidateManifestJson);
  const r = Schema.decodeResult(ReviewFileJson);
  const encodedManifest = Schema.encodeSync(CandidateManifestJson)(manifest);
  const encodedReview = Schema.encodeSync(ReviewFileJson)(review);

  return {
    indented: [encodedManifest, encodedReview].every(
      (text) => text === JSON.stringify(readJson(text), null, 2)
    ),
    encoded: {
      manifest: readJson(encodedManifest),
      review: readJson(encodedReview),
    },
    manifest: Schema.decodeSync(CandidateManifestJson)(encodedManifest, strict),
    review: Schema.decodeSync(ReviewFileJson)(encodedReview, strict),
    rejected: [
      Result.isFailure(
        m(JSON.stringify({ ...manifest, unknown: true }), strict)
      ),
      Result.isFailure(r(JSON.stringify({ ...review, unknown: true }), strict)),
      ...manifest.candidates.map((c) =>
        Result.isFailure(
          m(
            JSON.stringify({
              ...manifest,
              candidates: [{ ...c, unknown: true }],
            }),
            strict
          )
        )
      ),
      ...Object.values(review.verdicts).map((v) =>
        Result.isFailure(
          r(
            JSON.stringify({
              ...review,
              verdicts: { id: { ...v, unknown: true } },
            }),
            strict
          )
        )
      ),
      Result.isFailure(r(JSON.stringify({ ...review, version: 2 }), strict)),
      ...[{ status: "trim" }, { status: "trim", removeWords: [] }].map((id) =>
        Result.isFailure(
          r(JSON.stringify({ ...review, verdicts: { id } }), strict)
        )
      ),
      // removeWords is a known key, but only on a trim verdict.
      Result.isFailure(
        r(
          JSON.stringify({
            ...review,
            verdicts: { id: { status: "keep", removeWords: ["ART"] } },
          }),
          strict
        )
      ),
    ],
  };
};

oracleProperty({
  id: "strict compiler JSON",
  owns: [
    "src/schema.ts#CandidateManifestJson",
    "src/schema.ts#CandidateManifest",
    "src/schema.ts#CandidateSpec",
    "src/schema.ts#ReviewFileJson",
    "src/schema.ts#ReviewFile",
    "src/schema.ts#ReviewVerdict",
    "src/schema.ts#TrimVerdict",
    "src/schema.ts#KeepVerdict",
    "src/schema.ts#DropVerdict",
  ],
  law: {
    statement:
      "Manifest and review JSON recover each record and reject excess struct fields in strict mode.",
    authority,
    limits:
      "Version 1; no claim about default excess handling or other option schemas.",
  },
  histories: wireHistories,
  resolve,
  reached: wireReached,
  model: (records) => ({
    ...records,
    indented: true,
    encoded: records,
    rejected: Array.from(
      { length: 6 + 2 * records.manifest.candidates.length },
      () => true
    ),
  }),
  driver: (records, observe) => {
    observe(
      "wire",
      capture(() => wire(records))
    );
  },
  check: (_, trace, expected) =>
    differs("wire", "strict JSON", trace[0]?.value, expected) ?? pass,
  calibrations: calibration(
    "strict JSON",
    "accepted every unknown key",
    (value) => ({
      ...fields(value),
      rejected: Schema.decodeUnknownSync(Schema.Array(Schema.Boolean))(
        fields(value)["rejected"]
      ).map(() => false),
    })
  ),
});

// Make one bad edit at a time to a valid wire candidate. In particular,
// removing the root keeps the slot count, and a hidden index equal to the
// rack length can still be within the scalar 0..8 schema.
const malformed = (c: CandidateSpecData) => [
  { ...c, rack: c.rack.split("").toReversed().join("") },
  { ...c, answers: [c.root.slice(0, 3), ...c.answers.slice(1)] },
  { ...c, extras: [c.root] },
  { ...c, hidden: [...c.hidden, 0] },
  { ...c, hidden: [c.rack.length, ...c.hidden.slice(1)] },
  { ...c, hidden: [-1, ...c.hidden.slice(1)] },
  { ...c, hidden: c.hidden.length > 0 ? [] : [1] },
  { ...c, hidden: [0, 0] },
  { ...c, level: 0 },
  { ...c, level: 6 },
  { ...c, extras: [c.root.slice(0, 3), c.root] },
  { ...c, totalSubWords: c.answers.length - 1 },
  { ...c, answers: c.answers.slice(0, 7) },
  { ...c, rootRank: -1 },
  { ...c, answers: [c.root, c.root, ...c.answers.slice(2)] },
  { ...c, extras: [c.root.slice(0, 3), c.root.slice(0, 3)] },
  {
    ...c,
    totalSubWords: 17,
    answers: [
      c.root,
      ...Array.from(
        { length: 16 },
        (_, i) => `AA${"ABCDEFGHIJKLMNOP".charAt(i)}`
      ),
    ],
  },
];

oracleProperty({
  id: "manifest integrity",
  owns: ["src/schema.ts#CandidateSpec", "src/schema.ts#CandidateManifestJson"],
  law: {
    statement:
      "A wire manifest must reject a broken rack, missing root, bonus overlap, invalid hidden index or count, duplicate words, out-of-range board size, understated word count or negative rank.",
    authority:
      "compiler.test.ts CandidateSpec rejection cases and README Pipeline step 3.",
    limits:
      "One violated constraint per edit, version one. Core-only tile coverage belongs to conversion.",
  },
  histories: { ...wireHistories, runs: 30 },
  resolve: (input) => {
    const records = resolve(input);

    return {
      ...records,
      brokenRows: records.manifest.candidates.map(malformed),
    };
  },
  reached: wireReached,
  model: ({ brokenRows }) => brokenRows.map((edits) => edits.map(() => false)),
  driver: ({ manifest, brokenRows }, observe) => {
    observe(
      "integrity",
      capture(() => {
        const decode = Schema.decodeResult(CandidateManifestJson);

        return brokenRows.map((edits) =>
          edits.map((broken) =>
            Result.isSuccess(
              decode(
                JSON.stringify({ ...manifest, candidates: [broken] }),
                strict
              )
            )
          )
        );
      })
    );
  },
  check: (_, trace, expected) =>
    differs("integrity", "manifest integrity", trace[0]?.value, expected) ??
    pass,
  calibrations: [
    {
      name: "accept a non-matching rack",
      law: "manifest integrity",
      history: { constructed: "mixed" },
      corrupt: (_trace, { brokenRows }) => [
        {
          checkpoint: "integrity",
          value: brokenRows.map((edits) => edits.map((_, i) => i === 0)),
        },
      ],
    },
  ],
});

// One round writes all four destinations. Failure is an input to
// the filesystem, not a verdict inferred from the workspace's response.
const rounds = fc.array(
  fc.record({
    input: batch,
    fail: fc.constantFrom<false | keyof typeof operations>(
      "stat",
      "rename",
      "directory",
      "stage",
      "write",
      "chmod",
      false
    ),
    custom: fc.boolean(),
  }),
  { minLength: 1, maxLength: 5 }
);

type Rounds = typeof rounds extends fc.Arbitrary<infer A> ? A : never;

const history: GeneratedHistories<Rounds> = {
  arbitrary: rounds,
  runs: 25,
  fixedSeeds: [2702],
  states: [
    "refused",
    "replacement",
    "custom",
    "stat failure",
    "initial failure",
    "custom replacement",
    "directory refusal",
    "staging refusal",
    "write refusal",
    "permission refusal",
  ],
  constructed: [
    {
      name: "refuse each stage of replacement",
      enters: [
        "directory refusal",
        "staging refusal",
        "write refusal",
        "permission refusal",
      ],
      build: (base): Rounds => {
        const [first] = base;

        if (!first) {
          return base;
        }

        return ([false, "directory", "stage", "write", "chmod"] as const).map(
          (fail) => ({ ...first, fail })
        );
      },
    },
    {
      name: "refused first publication",
      enters: ["initial failure", "refused"],
      build: (base): Rounds =>
        base.map((step) => ({ ...step, fail: "rename" })),
    },
    {
      name: "replace custom catalog after refusal",
      enters: ["custom replacement", "refused"],
      build: (base): Rounds => {
        const [first] = base;

        if (!first) {
          return base;
        }

        return ([false, "rename", false] as const).map((fail) => ({
          ...first,
          fail,
          custom: true,
        }));
      },
    },
    {
      name: "retry",
      enters: ["refused", "replacement", "custom", "stat failure"],
      build: (base) => {
        const [first] = base;

        if (!first) {
          return base;
        }

        return ([false, "rename", "stat", false, false] as const).map(
          (fail, i) => ({
            fail,
            custom: i === 3,
            input: i === 1 ? { ...first.input, rows: [] } : mixed(first.input),
          })
        );
      },
    },
  ],
};

const plan = (steps: Rounds) =>
  steps.map(({ input, fail, custom }, index) => ({
    ...resolve({ ...input, text: `${index}:${input.text}` }),
    fail,
    custom,
    prompt: `prompt ${index}:${input.text}`,
    source: `source ${index}:${input.text}`,
  }));

type Plan = ReturnType<typeof plan>;

const manifestPath = "/data/candidates.json";
const reviewPath = "/data/reviews.json";
const promptPath = "/data/prompts/batch.txt";
const defaultCatalogOut = "/out/catalog.ts";
const customPath = "/custom/catalog.ts";

const permissions = new Map([
  [manifestPath, 0o600],
  [reviewPath, 0o640],
  [promptPath, 0o660],
  [defaultCatalogOut, 0o750],
  [customPath, 0o700],
]);

const workspaceLayer = () =>
  PuzzleWorkspace.layer(
    Schema.decodeSync(WorkspacePaths)(
      { dataDir: "/data", defaultCatalogOut },
      { onExcessProperty: "error" }
    )
  );

// compiler.test.ts checks the path in the CLI diagnostic as well as the
// tagged failure. Keep the underlying reason distinct from the operation.
const ioFailure = (failed: string, operation: string, reason: string) => ({
  failed,
  operation,
  reason,
  message: `Failed to ${operation} ${failed}`,
});

const operations = {
  directory: "create directory for",
  stage: "stage temp file in",
  write: "write staged file",
  stat: "stat",
  chmod: "preserve permissions on",
  rename: "publish",
};

// Model only published values. No temp paths, codecs or filesystem calls
// participate in predicting the state after each operation.
const published = (steps: Plan) => {
  const disk = new Map<
    string,
    string | CandidateManifestData | ReviewFileData
  >();

  return steps.map((step) => {
    const destination = step.custom ? customPath : defaultCatalogOut;

    const modes = new Map([...permissions].filter(([name]) => disk.has(name)));

    // Only replacements inherit mode. A chmod refusal cannot stop a
    // first publication, even when other files in this round already exist.
    const publish = (
      name: string,
      value: string | CandidateManifestData | ReviewFileData
    ) => {
      if (step.fail === false || (step.fail === "chmod" && !disk.has(name))) {
        disk.set(name, value);

        return name === promptPath || name === destination ? name : undefined;
      }

      const location =
        step.fail === "directory" || step.fail === "stage"
          ? name.slice(0, name.lastIndexOf("/"))
          : name;

      return ioFailure(
        step.fail === "write" ? "<staged>" : location,
        operations[step.fail],
        "PermissionDenied"
      );
    };

    const outcomes = [
      publish(manifestPath, step.manifest),
      publish(reviewPath, step.review),
      publish(promptPath, step.prompt),
      publish(destination, step.source),
    ];

    return {
      disk: new Map(disk),
      modes,
      manifest: disk.get(manifestPath),
      review: disk.get(reviewPath) ?? { version: 1, verdicts: {} },
      outcomes,
      malformedWrites: [
        {
          path: manifestPath,
          message: `Invalid candidate manifest at ${manifestPath}`,
          schemaError: true,
        },
        {
          path: reviewPath,
          message: `Invalid review file at ${reviewPath}`,
          schemaError: true,
        },
      ],
    };
  });
};

const Denied = Schema.TaggedStruct("PermissionDenied", {
  module: Schema.String,
  method: Schema.String,
  pathOrDescriptor: Schema.String,
});

const denied = (method: string, pathOrDescriptor: string) =>
  Effect.fail(
    PlatformError.systemError(
      Denied.make({ method, module: "FileSystem", pathOrDescriptor })
    )
  );

// The shared filesystem owns temp lifetimes, bytes and modes. Inject faults
// only at the workspace seam so inspections always see the actual disk.
type Fault = Pick<Plan[number], "fail">;

const publicationFs = (
  fs: FileSystem.FileSystem,
  fault: Fault
): FileSystem.FileSystem => ({
  ...fs,
  makeDirectory: (name, options) =>
    fault.fail === "directory"
      ? denied("makeDirectory", name)
      : fs.makeDirectory(name, options),
  writeFileString: (name, text, options) =>
    fault.fail === "write"
      ? denied("writeFileString", name)
      : fs.writeFileString(name, text, options),
  chmod: (name, mode) =>
    fault.fail === "chmod" ? denied("chmod", name) : fs.chmod(name, mode),
  // The memory adapter creates missing parents implicitly. Require the
  // workspace to create its output directory before staging there.
  makeTempFileScoped: (options) =>
    fault.fail === "stage"
      ? denied("makeTempFileScoped", options?.directory ?? "/mem")
      : fs
          .stat(options?.directory ?? "/mem")
          .pipe(Effect.andThen(fs.makeTempFileScoped(options))),
  stat: (name) =>
    fault.fail === "stat" ? denied("stat", name) : fs.stat(name),
  rename: (from, to) =>
    fault.fail === "rename" ||
    !from.startsWith(to.slice(0, to.lastIndexOf("/") + 1))
      ? denied("rename", to)
      : fs.rename(from, to),
});

// Temp names are private. Require the diagnostic to identify the very
// file refused by the filesystem before abstracting away that name.
const diagnosticPath = (error: WorkspaceIoError) =>
  PlatformError.isPlatformError(error.cause) &&
  error.cause.reason.method === "writeFileString" &&
  "pathOrDescriptor" in error.cause.reason &&
  error.path === error.cause.reason.pathOrDescriptor &&
  error.path.includes("/.publish-")
    ? "<staged>"
    : error.path;

const outcome = <A, E>(operation: Effect.Effect<A, E>) =>
  operation.pipe(
    Effect.match({
      onSuccess: (value) => value,
      onFailure: (error) =>
        Schema.is(WorkspaceIoError)(error)
          ? {
              failed: diagnosticPath(error),
              operation: error.operation,
              reason: PlatformError.isPlatformError(error.cause)
                ? Match.value(error.cause.reason).pipe(
                    Match.tag("PermissionDenied", () => "PermissionDenied"),
                    Match.tag("NotFound", () => "NotFound"),
                    Match.tag("BadArgument", () => "BadArgument"),
                    Match.orElse(() => "unexpected")
                  )
                : null,
              message: error[CliError.userMessage].replace(
                error.path,
                diagnosticPath(error)
              ),
            }
          : { error: String(error) },
    })
  );

const json = Schema.fromJsonString(Schema.Unknown);

// Walk from the root so a stray file outside the target directory counts too.
const snapshot = Effect.fnUntraced(function* snapshot(
  fs: FileSystem.FileSystem
) {
  const disk = new Map<string, unknown>();
  const directories = ["/"];

  for (const directory of directories) {
    for (const entry of yield* fs.readDirectory(directory)) {
      const name = directory + entry;

      if ((yield* fs.stat(name)).type === "Directory") {
        directories.push(`${name}/`);
      } else {
        const text = yield* fs.readFileString(name);
        disk.set(
          name,
          name.endsWith(".json") ? yield* Schema.decodeEffect(json)(text) : text
        );
      }
    }
  }

  return disk;
});

const invalidDiagnostic = (
  error: InvalidManifestError | InvalidReviewFileError
) => ({
  path: error.path,
  message: error[CliError.userMessage],
  schemaError: Schema.isSchemaError(error.cause),
});

const drive = async (
  steps: Plan,
  observe: (checkpoint: string, value: Observation["value"]) => void
) => {
  const fault: Fault = { fail: false };

  try {
    await Effect.gen(function* driveWorkspace() {
      const workspace = yield* PuzzleWorkspace;

      const fs = yield* FileSystem.FileSystem;

      for (const step of steps) {
        const existing = [];

        for (const [name, mode] of permissions) {
          if (yield* fs.exists(name)) {
            yield* fs.chmod(name, mode);
            existing.push(name);
          }
        }

        fault.fail = step.fail;

        const outcomes = [
          yield* outcome(workspace.writeManifest(step.manifest)),
          yield* outcome(workspace.writeReviewFile(step.review)),
          yield* outcome(workspace.writePromptBatch("batch.txt", step.prompt)),
          yield* outcome(
            workspace.writeCatalog(
              step.source,
              step.custom ? Option.some(customPath) : Option.none()
            )
          ),
        ];

        fault.fail = false;

        const invalidManifest = yield* Effect.result(
          workspace.writeManifest({ ...step.manifest, seed: "" })
        );

        const invalidReview = yield* Effect.result(
          workspace.writeReviewFile({
            ...step.review,
            verdicts: {
              ...step.review.verdicts,
              id: { status: "trim", removeWords: ["bad"] },
            },
          })
        );

        const malformedWrites = [
          Result.isFailure(invalidManifest) &&
          Schema.is(InvalidManifestError)(invalidManifest.failure)
            ? invalidDiagnostic(invalidManifest.failure)
            : null,
          Result.isFailure(invalidReview) &&
          Schema.is(InvalidReviewFileError)(invalidReview.failure)
            ? invalidDiagnostic(invalidReview.failure)
            : null,
        ];

        const manifest = Option.getOrUndefined(yield* workspace.loadManifest());
        const review = yield* workspace.loadReviewFile();

        const disk = yield* snapshot(fs);
        const modes = new Map<string, number>();

        for (const name of existing) {
          modes.set(name, (yield* fs.stat(name)).mode);
        }

        observe("publication", {
          manifest,
          review,
          outcomes,
          malformedWrites,
          disk,
          modes,
        });
      }
    }).pipe(
      Effect.provide(
        workspaceLayer().pipe(
          Layer.provide(
            Layer.effect(
              FileSystem.FileSystem,
              FileSystem.FileSystem.pipe(
                Effect.map((fs) => publicationFs(fs, fault))
              )
            )
          ),
          Layer.provideMerge(Layer.merge(memoryFileSystemLayer, Path.layer))
        )
      ),
      Effect.runPromise
    );
  } catch (error) {
    observe("error", String(error));
  }
};

oracleProperty({
  id: "workspace publication",
  owns: ["src/workspace.ts", "src/schema.ts#WorkspacePaths"],
  law: {
    statement:
      "Each write publishes complete records or preserves the previous destination on schema or I/O failure, without staging residue.",
    authority,
    limits:
      "One to five serial rounds, absolute paths, memory filesystem, existing file modes only, no lexicon reads.",
  },
  histories: history,
  resolve: plan,
  model: published,
  driver: drive,
  reached: (steps) => {
    const states: string[] = [];

    for (const step of steps) {
      if (step.fail === "directory") {
        states.push("directory refusal");
      }

      if (step.fail === "stage") {
        states.push("staging refusal");
      }

      if (step.fail === "write") {
        states.push("write refusal");
      }
    }

    if (
      steps.some(
        (s, i) =>
          s.fail === "chmod" &&
          steps.slice(0, i).some((prior) => prior.fail === false)
      )
    ) {
      states.push("permission refusal");
    }

    if (steps.some((s) => s.fail === "stat")) {
      states.push("stat failure");
    }

    if (steps.some((s) => s.fail === "rename")) {
      states.push("refused");
    }

    if (steps.filter((s) => s.fail === false).length > 1) {
      states.push("replacement");
    }

    if (steps.some((s) => s.custom)) {
      states.push("custom");
    }

    if (steps.filter((s) => s.custom && s.fail === false).length > 1) {
      states.push("custom replacement");
    }

    if (steps[0] !== undefined && steps[0].fail !== false) {
      states.push("initial failure");
    }

    return states;
  },
  check: (_, trace, expected) =>
    differs(
      "publication",
      "publication",
      trace.map((o) => o.value),
      expected
    ) ?? pass,
  calibrations: [
    ...calibration(
      "publication",
      "invalid records published",
      (value) => ({ ...fields(value), malformedWrites: [null, null] }),
      "retry"
    ),
    ...calibration(
      "publication",
      "left a staging file",
      (value) => ({
        ...fields(value),
        disk: new Map([
          ...Schema.decodeUnknownSync(
            Schema.ReadonlyMap(Schema.String, Schema.Unknown)
          )(fields(value)["disk"]),
          ["/out/.publish-leftover", "partial"],
        ]),
      }),
      "retry"
    ),
    ...calibration(
      "publication",
      "reset permissions on replacement",
      (value) => ({
        ...fields(value),
        modes: new Map(
          Schema.decodeUnknownSync(
            Schema.ReadonlyMap(Schema.String, Schema.Int)
          )(fields(value)["modes"])
        ).set(customPath, 0o644),
      }),
      "replace custom catalog after refusal"
    ),
  ],
});

// Rebuild into a directory with a previous export and unrelated material.
// With batch size one the desired set follows directly from the input rows.
oracleProperty({
  id: "workspace prompt rebuild",
  owns: ["src/workspace.ts"],
  law: {
    statement:
      "For every successful prompt export, only current numbered batch files remain and unrelated entries survive. Cleanup failures identify the refused operation and path.",
    authority: "README Pipeline 2 and cli.test.ts smaller and empty rebuilds.",
    limits:
      "Serial local exports, one candidate per batch, ordinary files and directories.",
  },
  histories: { ...histories, runs: 25 },
  resolve,
  reached,
  model: ({ manifest }) => ({
    missing: undefined,
    list: ioFailure("/data/prompts", "list", "PermissionDenied"),
    remove: ioFailure(
      "/data/prompts/batch-100.md",
      "remove stale batch",
      "PermissionDenied"
    ),
    names: [
      "batch-2.md",
      "notes.md",
      "batch-99.md",
      ...manifest.candidates.map((_, i) => `batch-0${String(i + 1)}.md`),
    ].toSorted(),
  }),
  driver: async ({ manifest }, observe) => {
    try {
      await Effect.gen(function* exportPrompts() {
        const workspace = yield* PuzzleWorkspace;
        const fs = yield* FileSystem.FileSystem;

        const pruneWith = (overrides: Partial<FileSystem.FileSystem>) =>
          PuzzleWorkspace.make(
            WorkspacePaths.make({ dataDir: "/data", defaultCatalogOut })
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              ...overrides,
            }),
            Effect.flatMap((w) => outcome(w.prunePromptBatches(0)))
          );

        yield* workspace.writeManifest(manifest);
        const missing = yield* outcome(workspace.prunePromptBatches(0));

        const list = yield* pruneWith({
          readDirectory: (path) => denied("readDirectory", path),
        });

        yield* fs.makeDirectory("/data/prompts/batch-99.md", {
          recursive: true,
        });

        yield* fs.writeFileString("/data/prompts/batch-100.md", "prior");

        const remove = yield* pruneWith({
          remove: (path) => denied("remove", path),
        });

        for (const name of [
          "batch-01.md",
          "batch-09.md",
          "batch-2.md",
          "notes.md",
        ]) {
          yield* fs.writeFileString(`/data/prompts/${name}`, "prior");
        }

        yield* Command.runWith(cli, { version: "0" })([
          "prompts",
          "--batch-size",
          "1",
        ]);
        observe("batches", {
          missing,
          list,
          remove,
          names: (yield* fs.readDirectory("/data/prompts")).toSorted(),
        });
      }).pipe(
        Effect.provide(
          workspaceLayer().pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                BunServices.layer,
                memoryFileSystemLayer,
                Path.layer,
                Stdio.layerTest({}),
                TestConsole.layer
              )
            )
          )
        ),
        Effect.runPromise
      );
    } catch (error) {
      observe("error", String(error));
    }
  },
  check: (_, trace, expected) =>
    differs("batches", "current batches", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "leave a stale export",
      law: "current batches",
      history: { constructed: "empty" },
      corrupt: (trace) =>
        trace.map(({ checkpoint, value }) => ({
          checkpoint,
          value: {
            ...fields(value),
            names: ["batch-01.md", "batch-2.md", "batch-99.md", "notes.md"],
          },
        })),
    },
  ],
});

// The same denylist governs both dictionaries. A missing optional dictionary
// is distinct from a present dictionary whose every word is denied or whose
// text cannot be decoded. An unknown JSON key on disk must produce the
// corresponding typed load failure.
oracleProperty({
  id: "workspace reads",
  owns: ["src/workspace.ts", "src/schema.ts#WorkspacePaths"],
  law: {
    statement:
      "Workspace reads use the shared exclusions, distinguish absent optional dictionaries and reject unknown manifest and review fields with the correct path.",
    authority:
      "data/README.md words, enable1 and denylist; compiler.test.ts strict JSON and cli.test.ts invalid review.",
    limits:
      "Serial in-memory reads of one root and one bonus; data errors and missing paths, not OS-specific read errors.",
  },
  histories: {
    arbitrary: fc.record({
      offset: fc.integer({ min: 0, max: 25 }),
      blocked: fc.boolean(),
      optional: fc.boolean(),
      missing: fc.boolean(),
      denyBonus: fc.boolean(),
      unreadable: fc.boolean(),
    }),
    fixedSeeds: [2703],
    runs: 25,
    states: [
      "blocked",
      "absent",
      "required",
      "both",
      "empty answers",
      "unreadable",
    ],
    constructed: [
      {
        name: "filtered",
        enters: ["blocked"],
        build: (p) => ({
          ...p,
          blocked: true,
          optional: true,
          missing: false,
          unreadable: false,
          denyBonus: false,
        }),
      },
      {
        name: "all answers excluded",
        enters: ["empty answers"],
        build: (p) => ({
          ...p,
          blocked: true,
          optional: true,
          unreadable: false,
          denyBonus: true,
        }),
      },
      {
        name: "both dictionaries",
        enters: ["both"],
        build: (p) => ({
          ...p,
          blocked: false,
          optional: true,
          missing: false,
          unreadable: false,
          denyBonus: false,
        }),
      },
      {
        name: "undecodable dictionary",
        enters: ["unreadable"],
        build: (p) => ({ ...p, optional: true, unreadable: true }),
      },
      {
        name: "absent",
        enters: ["absent"],
        build: (p) => ({ ...p, optional: false, missing: false }),
      },
      {
        name: "missing",
        enters: ["required"],
        build: (p) => ({ ...p, missing: true }),
      },
    ],
  },
  resolve: ({ offset, ...options }) => ({
    ...options,
    word: "ABCDEFGHIJKLMNOPQRSTUVWXYZ".repeat(2).slice(offset, offset + 5),
  }),
  reached: ({ blocked, optional, missing, denyBonus, unreadable }) => {
    const labels: string[] = [];

    if (optional && unreadable) {
      labels.push("unreadable");
    }

    if (blocked && optional && !unreadable && denyBonus) {
      labels.push("empty answers");
    }

    if (blocked && optional && !missing && !unreadable) {
      labels.push("blocked");
    }

    if (!optional) {
      labels.push("absent");
    }

    if (missing) {
      labels.push("required");
    }

    if (!blocked && optional && !missing && !unreadable) {
      labels.push("both");
    }

    return labels;
  },
  model: ({ word, blocked, optional, missing, denyBonus, unreadable }) => {
    const roots = blocked ? [] : [word];
    const answers = denyBonus ? roots : [...roots, word.slice(0, 3)];
    const available = optional ? answers : null;

    return {
      roots: missing ? ioFailure("/data/words.txt", "read", "NotFound") : roots,
      answers:
        optional && unreadable
          ? ioFailure("/data/enable1.txt", "read", "BadArgument")
          : available,
      directory: "/data/prompts",
      manifest: {
        path: manifestPath,
        message: `Invalid candidate manifest at ${manifestPath}`,
        schemaError: true,
      },
      review: {
        path: reviewPath,
        message: `Invalid review file at ${reviewPath}`,
        schemaError: true,
      },
    };
  },
  driver: async (
    { word, blocked, optional, missing, denyBonus, unreadable },
    observe
  ) => {
    const disk = new Map<string, string>();

    if (!missing) {
      disk.set("/data/words.txt", word);
    }

    if (optional) {
      disk.set("/data/enable1.txt", `${word}\n${word.slice(0, 3)}`);
    }

    if (blocked || denyBonus) {
      const deniedWords = [
        blocked ? word : "",
        denyBonus ? word.slice(0, 3) : "",
      ];

      disk.set("/data/denylist.txt", deniedWords.join("\n").toLowerCase());
    }

    disk.set(
      manifestPath,
      JSON.stringify({
        version: 1,
        perLevel: 1,
        seed: word,
        candidates: [],
        unknown: true,
      })
    );
    disk.set(
      reviewPath,
      JSON.stringify({ version: 1, verdicts: {}, unknown: true })
    );

    try {
      const result = await Effect.gen(function* readInputs() {
        const workspace = yield* PuzzleWorkspace;

        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory("/data", { recursive: true });

        for (const [name, text] of disk) {
          yield* fs.writeFileString(name, text);
        }

        const roots = yield* outcome(
          workspace
            .loadLexicon()
            .pipe(Effect.map((index) => index.entries.map((e) => e.word)))
        );

        const answers = yield* outcome(
          workspace
            .loadAnswerLexicon()
            .pipe(
              Effect.map((index) =>
                Option.isSome(index)
                  ? index.value.entries.map((e) => e.word)
                  : null
              )
            )
        );

        const manifest = yield* Effect.result(workspace.loadManifest());
        const review = yield* Effect.result(workspace.loadReviewFile());

        return {
          directory: workspace.promptsDir,
          roots,
          answers,
          manifest:
            Result.isFailure(manifest) &&
            Schema.is(InvalidManifestError)(manifest.failure)
              ? invalidDiagnostic(manifest.failure)
              : null,
          review:
            Result.isFailure(review) &&
            Schema.is(InvalidReviewFileError)(review.failure)
              ? invalidDiagnostic(review.failure)
              : null,
        };
      }).pipe(
        Effect.provide(workspaceLayer()),
        Effect.updateService(FileSystem.FileSystem, (fs) => ({
          ...fs,
          readFileString: (name, encoding) =>
            optional && unreadable && name === "/data/enable1.txt"
              ? Effect.fail(
                  PlatformError.badArgument({
                    module: "FileSystem",
                    method: "readFileString",
                    description: "invalid encoding",
                  })
                )
              : fs.readFileString(name, encoding),
        })),
        Effect.provide(Layer.merge(memoryFileSystemLayer, Path.layer)),
        Effect.runPromise
      );

      observe("loaded", result);
    } catch (error) {
      observe("loaded", String(error));
    }
  },
  check: (_, trace, expected) =>
    differs("loaded", "workspace reads", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "treat unreadable dictionary as absent",
      law: "workspace reads",
      history: { constructed: "undecodable dictionary" },
      corrupt: (trace) => [
        {
          checkpoint: "loaded",
          value: { ...fields(trace[0]?.value), answers: null },
        },
      ],
    },
    {
      name: "return denied root",
      law: "workspace reads",
      history: { constructed: "filtered" },
      corrupt: (trace, p) => [
        {
          checkpoint: "loaded",
          value: { ...fields(trace[0]?.value), roots: [p.word] },
        },
      ],
    },
  ],
});
