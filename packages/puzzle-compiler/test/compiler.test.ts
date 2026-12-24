import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { missingPaths } from "@word-rally/test-support/schema-coverage";
import { Arbitrary, Effect, Option, Result, Schema, SchemaAST } from "effect";
import { CliError } from "effect/cli";
import { TestSchema } from "effect/testing";

import { emitCatalogSource, summarizePuzzles } from "../src/emit.ts";
import {
  buildIndex,
  findSubWords,
  fitsInCounts,
  letterCounts,
  parseDenylist,
  parseWordList,
  sortedBag,
} from "../src/lexicon.ts";
import {
  applyReview,
  chunkCandidates,
  formatReviewPrompt,
} from "../src/review.ts";
import {
  AnswerWord,
  ApplyReviewOptions,
  CandidateManifest,
  CandidateManifestJson,
  CandidateSpec,
  CatalogSummary,
  InvalidCompiledPuzzleError,
  InvalidManifestError,
  InvalidReviewFileError,
  LengthQuota,
  LevelPlan,
  QuotaShortfallError,
  ReviewFile,
  ReviewFileJson,
  ReviewOutcome,
  ReviewStats,
  ReviewVerdict,
  RootWord,
  SolveOptions,
  WordEntry,
  WorkspaceIoError,
  WorkspacePaths,
} from "../src/schema.ts";
import {
  attachExtras,
  canCollideAtRuntime,
  defaultPlan,
  generateCandidates,
  popularizeAnswers,
  selectAnswers,
  toCorePuzzle,
  visibleSignature,
} from "../src/solver.ts";

// Rich multi-level lexicon with distinct 5-, 6-, 7-, 8-, and 9-letter root bags
// so solver tests cover every level (1..5), decoy count (0..2), and hidden count (0..2).
const sampleLexicon = [
  "# Sample frequency-ordered lexicon",
  // 5-letter bag 1: STARE
  "STARE",
  "TEARS",
  "RATES",
  "ASTER",
  "STAR",
  "RATE",
  "RATS",
  "TEAR",
  "EARS",
  "EAST",
  "REST",
  "SEAT",
  "ARTS",
  "EATS",
  // 5-letter bag 2: LEAST
  "LEAST",
  "SLATE",
  "STALE",
  "STEAL",
  "TALES",
  "LAST",
  "LATE",
  "SALE",
  "TALE",
  "SALT",
  "SEAL",
  // 6-letter bag 1: STREAM
  "STREAM",
  "MASTER",
  "STEAM",
  "SMART",
  "TEAMS",
  "MEATS",
  "MATES",
  "TEAM",
  "MEAT",
  "MATE",
  "SEAM",
  "SAME",
  "STEM",
  "TRAM",
  "RAMS",
  "ARMS",
  "MARS",
  // 6-letter bag 2: GARDEN
  "GARDEN",
  "DANGER",
  "RANGED",
  "GRADE",
  "GRAND",
  "RANGE",
  "ANGER",
  "READ",
  "DEAR",
  "GEAR",
  "DARE",
  "NEAR",
  "EARN",
  "DRAG",
  "AGED",
  "RAGE",
  // 6-letter bag 3: PLANET
  "PLANET",
  "PLANT",
  "PLATE",
  "PLANE",
  "PANEL",
  "LEAP",
  "PALE",
  "PLAN",
  "LANE",
  "LEAN",
  "NEAT",
  "PANE",
  "TAPE",
  "PEAT",
  "PANT",
  // 6-letter bag 4: CASTLE
  "CASTLE",
  "CLEATS",
  "SCALE",
  "LACES",
  "CASE",
  "CAST",
  "CATS",
  "ACTS",
  "LACE",
  "CLAD",
  // 6-letter bag 5: POSTER
  "POSTER",
  "PRESTO",
  "STORE",
  "SPORT",
  "PORTS",
  "PROSE",
  "ROPES",
  "POST",
  "SORT",
  "PORT",
  "STOP",
  "SPOT",
  "STEP",
  "ROPE",
  "ROSE",
  "TOES",
  // 6-letter bag 6: BASKET
  "BASKET",
  "BEAST",
  "BEATS",
  "SKATE",
  "STAKE",
  "STEAK",
  "TAKES",
  "BEST",
  "TAKE",
  "BASE",
  "TASK",
  "BEAT",
  "BEAK",
  "BAKE",
  "SAKE",
  // 7-letter bag 1: PLANETS
  "PLANETS",
  "PLANTS",
  "PLATES",
  "PALEST",
  "PETALS",
  "LEAPS",
  "PALES",
  "PAST",
  "PATS",
  "SLAP",
  "SNAP",
  "SPAN",
  // 7-letter bag 2: PAINTER
  "PAINTER",
  "PERTAIN",
  "PAINT",
  "TRAIN",
  "PRINT",
  "PART",
  "TRAP",
  "TRIP",
  "PAIR",
  "PAIN",
  "RAIN",
  "PINE",
  "RIPE",
  "TIER",
  "TIRE",
  "RENT",
  // 7-letter bag 3: CERTAIN
  "CERTAIN",
  "RETAIN",
  "TRANCE",
  "TRACE",
  "INTER",
  "CRANE",
  "CATER",
  "CARE",
  "CART",
  "RACE",
  "NICE",
  "ANTI",
  "ACRE",
  "RICE",
  "CITE",
  // 7-letter bag 4: CHAPTER
  "CHAPTER",
  "CARPET",
  "PREACH",
  "CHEAP",
  "HEART",
  "EARTH",
  "REACH",
  "CHART",
  "PATCH",
  "EACH",
  "CHAT",
  "HEAT",
  "HEAR",
  "PATH",
  "HATE",
  "HARE",
  // 7-letter bag 5: NETWORK
  "NETWORK",
  "OWNER",
  "WROTE",
  "TOWER",
  "TOKEN",
  "WORK",
  "KNOW",
  "NOTE",
  "TOWN",
  "WENT",
  "KNEW",
  "TONE",
  "WORN",
  "TORN",
  "WORE",
  // 7-letter bag 6: TEACHER
  "TEACHER",
  "HEATER",
  "CREATE",
  "THREE",
  "THERE",
  "CHEAT",
  "TEACH",
  "HERE",
  "TREE",
  "ARCH",
  "CHAR",
  "ECHO",
  // 8-letter bag 1: PAINTERS
  "PAINTERS",
  "PANTRIES",
  "PAINTS",
  "STRAIN",
  "TRAINS",
  "SPRITE",
  "STRIPE",
  "PRIEST",
  "PRAISE",
  "PARTS",
  "TRAPS",
  "STRIP",
  "TRIPS",
  "STAIR",
  "PAIRS",
  "SPIN",
  // 8-letter bag 2: COMPUTER
  "COMPUTER",
  "COMPUTE",
  "COURT",
  "ROUTE",
  "METRO",
  "TROUP",
  "OUTER",
  "MORE",
  "COME",
  "TERM",
  "TRUE",
  "TOUR",
  "CORE",
  "PURE",
  "CURE",
  "POUR",
  "CROP",
  // 8-letter bag 3: CALENDAR
  "CALENDAR",
  "ARCADE",
  "CANDLE",
  "DANCE",
  "CLEAN",
  "CLEAR",
  "LEARN",
  "ARENA",
  "CANAL",
  "REAL",
  "AREA",
  "CARD",
  "LAND",
  "DEAL",
  "LEAD",
  "LEND",
  // 8-letter bag 4: PRACTICE
  "PRACTICE",
  "ACCEPT",
  "CAPRICE",
  "PRICE",
  "REACT",
  "CRATE",
  "CRISP",
  "PACE",
  "CAPE",
  "CITE",
  "EPIC",
  "PIER",
  "APER",
  // 9-letter bag 1: TRIANGLES
  "TRIANGLES",
  "TRIANGLE",
  "INTEGRAL",
  "RELATING",
  "ALERTING",
  "ALTERING",
  "GRANITE",
  "RETAIL",
  "SINGER",
  "STRING",
  "RATING",
  "TRAILS",
  "TRAIL",
  "GRAIN",
  "GIANT",
  "ANGLE",
  "ANGEL",
  "LARGE",
  "GREAT",
  "LATER",
  "ALERT",
  "ALTER",
  "RING",
  "SING",
  "GRIN",
  "LINE",
  "GATE",
  "GAIN",
  // 9-letter bag 2: BEAUTIFUL
  "BEAUTIFUL",
  "FUTILE",
  "ALBEIT",
  "TABLE",
  "BUILT",
  "FAULT",
  "FLUTE",
  "LIFE",
  "FILE",
  "LEFT",
  "BLUE",
  "ABLE",
  "FLAT",
  "FUEL",
  "FELT",
  "TUBE",
  "BELT",
  "BITE",
  "TILE",
  // Noise / denylist / invalid-length entries
  "BANNEDWORD",
  "BAD",
  "TOOLONGWORD",
].join("\n");

const makeSpec = (
  level: number,
  root: string,
  decoys: string,
  hidden: readonly number[],
  answers: readonly string[],
  totalSubWords = answers.length,
  rootRank = 5
) =>
  CandidateSpec.make({
    id: `L${String(level)}-${root}`,
    level,
    root,
    rack: `${root}${decoys}`,
    decoys,
    hidden: [...hidden],
    answers: [...answers],
    totalSubWords,
    rootRank,
  });

const compilerSeed = "compiler";

const checks = { seed: compilerSeed, runs: 20 };

it.effect("generates valid compiler inputs and round-trips their codecs", () =>
  Effect.gen(function* verifyCodecs() {
    for (const codec of [
      CandidateManifestJson,
      ReviewFileJson,
      ReviewVerdict,
      SolveOptions,
    ]) {
      const assertions = new TestSchema.Asserts(codec);
      assertions.arbitrary().verifyGeneration(checks);
      yield* assertions.verifyRoundTripEffect(checks);
    }
  })
);

it.effect("samples nonempty manifests with level-dependent hidden tiles", () =>
  Effect.gen(function* sampleManifests() {
    const manifests = yield* Arbitrary.sampleEffect(
      Arbitrary.schema(CandidateManifestJson),
      {
        seed: compilerSeed,
        count: checks.runs,
      }
    );

    const candidates = manifests.flatMap((manifest) => manifest.candidates);

    assert.ok(candidates.some((candidate) => candidate.hidden.length > 0));
    assert.ok(candidates.some((candidate) => candidate.extras !== undefined));
  })
);

const replayOptions = SolveOptions.make({
  seed: "replay",
  perLevel: 3,
  reserveMultiplier: 1.5,
  minAnswers: 8,
  maxAnswers: 16,
});

it("covers every encoded solver option", () => {
  assert.deepEqual(
    missingPaths(SchemaAST.toEncoded(SolveOptions.ast), [replayOptions]),
    []
  );
});

it.effect.prop(
  "replays nonempty candidate manifests exactly for generated solver seeds",
  [Schema.NonEmptyString],
  ([seed]) =>
    Effect.gen(function* replaySolver() {
      const index = buildIndex(parseWordList(sampleLexicon));

      const options = { ...replayOptions, seed };
      const candidates = yield* generateCandidates(index, options);
      assert.ok(candidates.length > 0);

      const manifest = CandidateManifest.make({
        version: 1,
        seed,
        perLevel: 3,
        candidates,
      });

      const encoded = yield* Schema.encodeEffect(CandidateManifestJson)(
        manifest
      );

      const stored = yield* Schema.decodeEffect(CandidateManifestJson)(encoded);
      assert.deepEqual(stored, manifest);

      const replay = yield* generateCandidates(index, {
        ...options,
        seed: stored.seed,
      });

      assert.deepEqual(replay, stored.candidates);
    }),
  { arbitrary: { seed: "solver-replay", runs: 20 } }
);

const reviewCandidate = makeSpec(
  1,
  "STARE",
  "",
  [],
  [
    "STAR",
    "RATE",
    "RATS",
    "TEAR",
    "EARS",
    "EAST",
    "REST",
    "SEAT",
    "TEARS",
    "STARE",
  ]
);

it.prop(
  "applies verdicts without losing the root or admitting undersized trims",
  [
    Schema.Literals(["keep", "drop", "trim"]),
    Schema.NonEmptyArray(
      Schema.Literals([...reviewCandidate.answers, "OTHER"])
    ),
  ],
  ([status, removeWords]) => {
    const verdict = ReviewVerdict.make(
      status === "trim" ? { status, removeWords } : { status }
    );

    const review = ReviewFile.make({
      version: 1,
      verdicts: { [reviewCandidate.id]: verdict },
    });

    const { selected, stats } = applyReview([reviewCandidate], review, {
      strictReview: true,
    });

    const answers = reviewCandidate.answers.filter(
      (word) => status !== "trim" || !removeWords.includes(word)
    );

    const invalid =
      !answers.includes(reviewCandidate.root) || answers.length < 8;

    assert.deepEqual(
      selected,
      status === "drop" || invalid ? [] : [{ ...reviewCandidate, answers }]
    );
    assert.equal(stats.reviewedKeep, Number(status === "keep"));
    assert.equal(stats.reviewedDrop, Number(status === "drop"));
    assert.equal(stats.reviewedTrim, Number(status === "trim" && !invalid));
    assert.equal(stats.trimmedInvalid, Number(invalid));
    assert.equal(stats.unreviewedUsed, 0);
  },
  { arbitrary: { seed: "review-verdicts", runs: 100 } }
);

it("validates schemas, cross-field constraints, and CLI error messages strictly", () => {
  assert.ok(Schema.is(AnswerWord)("CAT"));
  assert.ok(Schema.is(AnswerWord)("STAR"));
  assert.ok(Schema.is(AnswerWord)("TRIANGLES"));
  assert.ok(!Schema.is(AnswerWord)("AT"));
  assert.ok(!Schema.is(AnswerWord)("ABCDEFGHIJ"));
  assert.ok(!Schema.is(AnswerWord)("star"));

  assert.ok(Schema.is(RootWord)("STARE"));
  assert.ok(!Schema.is(RootWord)("STAR"));
  assert.ok(!Schema.is(RootWord)("1STARE"));
  assert.ok(!Schema.is(RootWord)("STARE1"));

  assert.ok(Schema.is(WordEntry)({ word: "STAR", rank: 0 }));
  assert.ok(!Schema.is(WordEntry)({ word: "STAR", rank: -1 }));
  assert.ok(Schema.is(LengthQuota)({ length: 5, count: 0 }));
  assert.ok(!Schema.is(LengthQuota)({ length: 4, count: 1 }));
  assert.ok(Schema.is(LevelPlan)({ level: 1, quotas: [] }));
  assert.ok(!Schema.is(LevelPlan)({ level: 0, quotas: [] }));
  assert.ok(Schema.is(ApplyReviewOptions)({ perLevel: 5, minAnswers: 8 }));
  assert.ok(!Schema.is(ApplyReviewOptions)({ perLevel: 0 }));
  assert.ok(!Schema.is(ApplyReviewOptions)({ minAnswers: 5 }));
  assert.ok(
    Schema.is(ReviewStats)({
      reviewedKeep: 0,
      reviewedTrim: 0,
      reviewedDrop: 0,
      unreviewedUsed: 0,
      trimmedInvalid: 0,
      shortfalls: [],
    })
  );
  assert.ok(!Schema.is(ReviewStats)({ reviewedKeep: -1 }));
  assert.ok(
    Schema.is(ReviewOutcome)({
      selected: [],
      stats: {
        reviewedKeep: 0,
        reviewedTrim: 0,
        reviewedDrop: 0,
        unreviewedUsed: 0,
        trimmedInvalid: 0,
        shortfalls: [],
      },
    })
  );
  assert.ok(!Schema.is(ReviewOutcome)({ selected: "bad" }));
  assert.ok(
    Schema.is(CatalogSummary)({
      total: 0,
      byLevel: {},
      byRootLength: {},
      minAnswers: 0,
      maxAnswers: 0,
      minWordLength: 0,
    })
  );
  assert.ok(!Schema.is(CatalogSummary)({ total: -1 }));
  assert.ok(
    Schema.is(WorkspacePaths)({
      dataDir: "/tmp/data",
      defaultCatalogOut: "/tmp/catalog.ts",
    })
  );
  assert.ok(!Schema.is(WorkspacePaths)({ dataDir: "", defaultCatalogOut: "" }));

  const valid = makeSpec(
    3,
    "PLANET",
    "X",
    [2],
    ["PLAN", "PALE", "LEAP", "LATE", "TALE", "PLANT", "PLATE", "PLANET"]
  );

  assert.ok(Schema.is(CandidateSpec)(valid));

  for (const broken of [
    { ...valid, rack: "PLANETY" },
    { ...valid, rack: "1PLANETX" },
    { ...valid, rack: "PLANETX1" },
    { ...valid, decoys: "1X" },
    { ...valid, decoys: "X1" },
    { ...valid, answers: valid.answers.slice(0, 7) },
    {
      ...valid,
      answers: [
        "PLAN",
        "PALE",
        "LEAP",
        "LATE",
        "TALE",
        "PLANT",
        "PLATE",
        "PLANE",
      ],
    },
    { ...valid, totalSubWords: 7 },
    { ...valid, hidden: [7] },
    { ...valid, hidden: [0, 1] },
    { ...valid, hidden: [] },
    { ...valid, level: 0 },
    { ...valid, level: 6 },
    { ...valid, rootRank: -1 },
    { ...valid, extras: ["PLAN"] },
  ]) {
    assert.ok(!Schema.is(CandidateSpec)(broken));
  }

  const badSpecResult = Schema.decodeResult(CandidateSpec)({
    ...valid,
    rack: "PLANETY",
  });

  assert.ok(Result.isFailure(badSpecResult));
  assert.match(badSpecResult.failure.message, /Candidate rack, root coverage/u);

  assert.ok(Schema.is(SolveOptions)({ minAnswers: 8, maxAnswers: 16 }));
  assert.ok(Schema.is(SolveOptions)({ minAnswers: 10, maxAnswers: 10 }));

  const badSolveResult = Schema.decodeResult(SolveOptions)({
    minAnswers: 12,
    maxAnswers: 10,
  });

  assert.ok(Result.isFailure(badSolveResult));
  assert.match(
    badSolveResult.failure.message,
    /minAnswers must not exceed maxAnswers/u
  );
  assert.ok(!Schema.is(SolveOptions)({ perLevel: 0 }));
  assert.ok(!Schema.is(SolveOptions)({ reserveMultiplier: 0.5 }));

  const ioErr = new WorkspaceIoError({
    operation: "read",
    path: "/data/words.txt",
    cause: "boom",
  });

  assert.ok(Schema.is(WorkspaceIoError)(ioErr));
  assert.equal(ioErr[CliError.userMessage], "Failed to read /data/words.txt");

  const manifestErr = new InvalidManifestError({
    path: "/data/candidates.json",
    cause: "bad",
  });

  assert.ok(Schema.is(InvalidManifestError)(manifestErr));
  assert.equal(
    manifestErr[CliError.userMessage],
    "Invalid candidate manifest at /data/candidates.json"
  );

  const reviewErr = new InvalidReviewFileError({
    path: "/data/reviews.json",
    cause: "bad",
  });

  assert.ok(Schema.is(InvalidReviewFileError)(reviewErr));
  assert.equal(
    reviewErr[CliError.userMessage],
    "Invalid review file at /data/reviews.json"
  );

  const shortfallErr = new QuotaShortfallError({
    shortfalls: [
      "Level 1 length 5: got 0 of 1",
      "Level 2 length 6: got 0 of 2",
    ],
  });

  assert.ok(Schema.is(QuotaShortfallError)(shortfallErr));
  assert.equal(
    shortfallErr[CliError.userMessage],
    "Insufficient puzzles to satisfy level quotas:\n- Level 1 length 5: got 0 of 1\n- Level 2 length 6: got 0 of 2"
  );

  const invalidPuzzleErr = new InvalidCompiledPuzzleError({
    candidateId: "L1-STARE",
  });

  assert.ok(Schema.is(InvalidCompiledPuzzleError)(invalidPuzzleErr));
  assert.equal(
    invalidPuzzleErr[CliError.userMessage],
    "Compiled puzzle L1-STARE failed @word-rally/core Puzzle schema validation"
  );
});

it("parses frequency lists, letter counts, denylist filtering, and exact sub-anagrams", () => {
  const counts = letterCounts("@AZ[AA");
  assert.equal(counts.length, 26);
  assert.equal(counts[0], 3);
  assert.equal(counts[25], 1);
  assert.equal(counts[1], 0);
  assert.equal(
    counts.reduce((sum, n) => sum + n, 0),
    4
  );
  assert.equal(sortedBag("STREAM"), "AEMRST");

  const denied = parseDenylist("# comment\n\n  bannedword   extra \n  BAD\n");
  assert.equal(denied.size, 2);
  assert.ok(denied.has("BANNEDWORD"));
  assert.ok(denied.has("BAD"));

  const mini = parseWordList(
    "# header\n#STAR\n\n  stare,,  100\nTEARS   90\nSTARE 50\nBAD\nTOOLONGWORD\nbannedword\n",
    denied
  );

  assert.deepEqual(mini, [
    { word: "STARE", rank: 0 },
    { word: "TEARS", rank: 1 },
  ]);

  const unblocked = parseWordList("STARE\nTEARS\n");
  assert.equal(unblocked.length, 2);

  const entries = parseWordList(sampleLexicon, denied);
  assert.ok(entries.every((e) => e.word.length >= 3 && e.word.length <= 9));
  assert.ok(!entries.some((e) => e.word === "BANNEDWORD"));

  const index = buildIndex(entries);
  const stare = index.byWord.get("STARE");
  const stream = index.byWord.get("STREAM");
  assert.ok(stare && stream);
  assert.deepEqual(stare.unique, [0, 4, 17, 18, 19]);
  assert.equal(
    index.byLength.get(5)?.length,
    entries.filter((e) => e.word.length === 5).length
  );
  assert.equal(fitsInCounts(stare, letterCounts("STREAM")), true);
  assert.equal(fitsInCounts(stream, letterCounts("STARE")), false);
  assert.equal(fitsInCounts(stare, letterCounts("STAR")), false);

  const sub = findSubWords("STARE", index);
  assert.equal(sub.length, 14);
  assert.ok(sub.some((e) => e.word === "STARE"));
  assert.ok(sub.some((e) => e.word === "TEARS"));
  assert.ok(!sub.some((e) => e.word === "STREAM"));
  assert.ok(!sub.some((e) => e.word === "STARES"));
});

it("emits exact catalog TypeScript source and accurate puzzle summaries", () => {
  const emptySummary = summarizePuzzles([]);
  assert.deepEqual(emptySummary, {
    total: 0,
    byLevel: {},
    byRootLength: {},
    minAnswers: 0,
    maxAnswers: 0,
    minWordLength: 0,
  });

  const p1 = makeSpec(
    1,
    "STARE",
    "",
    [],
    ["ARTS", "EARS", "EAST", "RATE", "STAR", "TEAR", "TEARS", "STARE"]
  );

  const p2 = makeSpec(
    4,
    "PAINTER",
    "Q",
    [0, 3],
    [
      "PAIN",
      "PAIR",
      "PART",
      "RAIN",
      "RENT",
      "TRAP",
      "TRIP",
      "PAINT",
      "TRAIN",
      "PAINTER",
    ]
  );

  assert.deepEqual(summarizePuzzles([p1, p2]), {
    total: 2,
    byLevel: { "1": 1, "4": 1 },
    byRootLength: { "5": 1, "7": 1 },
    minAnswers: 8,
    maxAnswers: 10,
    minWordLength: 4,
  });

  const emitted = emitCatalogSource([p1, p2]);

  assert.equal(
    emitted,
    [
      "/** Generated by packages/puzzle-compiler. Run `bun run compile:puzzles` to rebuild. */",
      'import { make } from "#puzzle/rack";',
      "",
      "export const catalog = [",
      "  make(",
      "    1,",
      '    "STARE",',
      '    "",',
      "    [],",
      '    "ARTS EARS EAST RATE STAR TEAR TEARS STARE"',
      "  ),",
      "  make(",
      "    4,",
      '    "PAINTERQ",',
      '    "Q",',
      "    [0, 3],",
      '    "PAIN PAIR PART RAIN RENT TRAP TRIP PAINT TRAIN PAINTER"',
      "  ),",
      "];",
      "",
    ].join("\n")
  );
});

it.effect(
  "generates deterministic multi-level candidates across all 5 levels with valid decoys and hidden tiles",
  () =>
    Effect.gen(function* generateAllLevels() {
      const index = buildIndex(parseWordList(sampleLexicon));

      const first = yield* generateCandidates(index, {
        perLevel: 3,
        reserveMultiplier: 1.5,
        seed: "test-seed",
      });

      const replay = yield* generateCandidates(index, {
        perLevel: 3,
        reserveMultiplier: 1.5,
        seed: "test-seed",
      });

      const otherSeed = yield* generateCandidates(index, {
        perLevel: 3,
        reserveMultiplier: 1.5,
        seed: "different-seed",
      });

      const defaults = yield* generateCandidates(index);

      assert.deepEqual(first, replay);
      assert.ok(defaults.length > 0);
      assert.notDeepEqual(first, otherSeed);

      const seenLevels = new Set(first.map((spec) => spec.level));
      assert.deepEqual(
        [...seenLevels].toSorted((a, b) => a - b),
        [1, 2, 3, 4, 5]
      );

      const seenLengths = new Set(first.map((spec) => spec.root.length));
      assert.deepEqual(
        [...seenLengths].toSorted((a, b) => a - b),
        [5, 6, 7, 8, 9]
      );

      const bags = new Set<string>();
      const byLevel = new Map<number, (typeof first)[number][]>();

      for (const spec of first) {
        assert.ok(Schema.is(CandidateSpec)(spec));
        assert.ok(spec.answers.length >= 8 && spec.answers.length <= 16);
        assert.ok(spec.answers.every((word) => word.length >= 4));
        assert.ok(spec.answers.includes(spec.root));
        assert.ok(Option.isSome(toCorePuzzle(spec)), spec.id);

        for (const decoy of spec.decoys) {
          assert.ok(!spec.root.includes(decoy));
        }

        const bag = sortedBag(spec.root);
        assert.ok(!bags.has(bag), `Duplicate bag ${bag}`);
        bags.add(bag);

        const existing = byLevel.get(spec.level) ?? [];

        for (const other of existing) {
          assert.equal(canCollideAtRuntime(other, spec), false);
        }

        existing.push(spec);
        byLevel.set(spec.level, existing);
      }

      const lv3 = first.find((spec) => spec.level === 3);

      const lv5Nine = first.find(
        (spec) => spec.level === 5 && spec.root.length === 9
      );

      assert.ok(lv3 && lv5Nine);
      assert.equal(lv3.decoys.length, 1);
      assert.equal(lv3.hidden.length, 1);
      assert.equal(lv5Nine.decoys.length, 0);
      assert.equal(lv5Nine.hidden.length, 2);
      assert.equal(visibleSignature("TPALXEN", [2]), "?ELNPTX");

      const stareEntry = index.byWord.get("STARE");
      assert.ok(stareEntry);
      assert.ok(Option.isNone(selectAnswers(stareEntry, [stareEntry], 8, 12)));

      const subStare = findSubWords("STARE", index);
      const chosenStare = selectAnswers(stareEntry, subStare, 8, 10);
      assert.ok(Option.isSome(chosenStare));
      assert.equal(chosenStare.value.length, 10);
      assert.ok(chosenStare.value.includes("STARE"));

      // Popularity bias prefers lower-rank words over rarer longer sub-words.
      const popularIndex = buildIndex(
        parseWordList(
          [
            "CARE",
            "CASH",
            "EACH",
            "RACE",
            "HEAR",
            "CHAR",
            "CASE",
            "CARS",
            "SHARE",
            "REACH",
            "SEARCH",
            "CHASER",
            "ARCHES",
          ].join("\n")
        )
      );

      const searchEntry = popularIndex.byWord.get("SEARCH");
      assert.ok(searchEntry);

      const chosenSearch = selectAnswers(
        searchEntry,
        findSubWords("SEARCH", popularIndex),
        8,
        10
      );

      assert.ok(Option.isSome(chosenSearch));
      assert.ok(chosenSearch.value.includes("SEARCH"));
      assert.ok(chosenSearch.value.includes("CARE"));
      assert.ok(chosenSearch.value.includes("RACE"));
      assert.ok(!chosenSearch.value.includes("CHASER"));
      assert.ok(!chosenSearch.value.includes("ARCHES"));

      const scrabbleIndex = buildIndex(
        parseWordList(
          [
            "ARE",
            "ART",
            "ATE",
            "EAR",
            "EAT",
            "ERA",
            "RAT",
            "SAT",
            "SEA",
            "SET",
            "TAE",
            "TAR",
            "TEA",
            "TAX",
            "STAR",
            "RATE",
            "RATS",
            "TEAR",
            "EARS",
            "EAST",
            "REST",
            "SEAT",
            "STARE",
            "TEARS",
            "RATES",
          ].join("\n")
        )
      );

      const baseSpec = makeSpec(
        1,
        "STARE",
        "",
        [],
        ["STAR", "RATE", "RATS", "TEAR", "EARS", "EAST", "REST", "STARE"]
      );

      const popularized = popularizeAnswers(baseSpec, index, new Set(["RATS"]));
      assert.ok(!popularized.answers.includes("RATS"));
      assert.ok(popularized.answers.includes("STARE"));

      const enriched = attachExtras(baseSpec, scrabbleIndex);
      assert.ok(Option.isSome(enriched));
      assert.deepEqual(enriched.value.answers, baseSpec.answers);
      assert.ok(enriched.value.extras !== undefined);
      assert.ok(enriched.value.extras.includes("TAE"));
      assert.ok(enriched.value.extras.includes("ARE"));
      assert.ok(!enriched.value.extras.includes("STAR"));
      assert.ok(!enriched.value.extras.includes("TAX"));
      assert.equal(enriched.value.extras.length, 16);

      const emittedWithExtras = emitCatalogSource([enriched.value]);
      assert.ok(emittedWithExtras.includes("TAE"));
    })
);

it("applies keep, drop, trim, priority ordering, lead-deck ordering, collisions, and shortfalls in applyReview", () => {
  const l1Five = reviewCandidate;

  const l1SixA = makeSpec(
    1,
    "STREAM",
    "",
    [],
    [
      "TEAM",
      "MEAT",
      "MATE",
      "SEAM",
      "SAME",
      "STEM",
      "STEAM",
      "SMART",
      "MASTER",
      "STREAM",
    ]
  );

  const l1SixB = makeSpec(
    1,
    "GARDEN",
    "",
    [],
    [
      "READ",
      "DEAR",
      "GEAR",
      "DARE",
      "NEAR",
      "EARN",
      "GRADE",
      "RANGE",
      "DANGER",
      "GARDEN",
    ]
  );

  const l1SixDupBag = makeSpec(
    1,
    "MASTER",
    "",
    [],
    [
      "TEAM",
      "MEAT",
      "MATE",
      "SEAM",
      "SAME",
      "STEM",
      "STEAM",
      "SMART",
      "STREAM",
      "MASTER",
    ]
  );

  const central = makeSpec(
    2,
    "CENTRAL",
    "",
    [0],
    [
      "REAL",
      "CARE",
      "RATE",
      "CART",
      "NEAR",
      "LATE",
      "LEARN",
      "CLEAR",
      "LATER",
      "RENTAL",
      "TRANCE",
      "CENTRAL",
    ]
  );

  const certain = makeSpec(
    2,
    "CERTAIN",
    "",
    [0],
    [
      "CARE",
      "RATE",
      "CART",
      "NEAR",
      "NICE",
      "ANTI",
      "TRAIN",
      "INTER",
      "TRACE",
      "RETAIN",
      "TRANCE",
      "CERTAIN",
    ]
  );

  const l2Six = makeSpec(
    2,
    "CASTLE",
    "",
    [0],
    ["CASE", "CAST", "CATS", "ACTS", "LACE", "LAST", "LATE", "CASTLE"]
  );

  const l3Six = makeSpec(
    3,
    "PLANET",
    "X",
    [0],
    ["PLAN", "PALE", "LEAP", "LATE", "TALE", "PLANT", "PLATE", "PLANET"]
  );

  const l4Eight = makeSpec(
    4,
    "COMPUTER",
    "Z",
    [0, 3],
    ["MORE", "COME", "TERM", "TRUE", "TOUR", "CORE", "PURE", "COMPUTER"]
  );

  const l5Nine = makeSpec(
    5,
    "BEAUTIFUL",
    "",
    [0, 4],
    ["LIFE", "FILE", "LEFT", "BLUE", "ABLE", "FLAT", "FUEL", "BEAUTIFUL"]
  );

  const pool = [
    l1Five,
    l1SixA,
    l1SixB,
    l1SixDupBag,
    central,
    certain,
    l2Six,
    l3Six,
    l4Eight,
    l5Nine,
  ];

  const reviewFile = ReviewFile.make({
    version: 1,
    verdicts: {
      [l1Five.id]: {
        status: "trim",
        removeWords: ["RATS"],
        note: "trimmed plural",
      },
      [l1SixB.id]: { status: "keep" },
      [l1SixA.id]: { status: "drop", note: "drop A" },
      [central.id]: { status: "keep" },
      [certain.id]: { status: "keep" },
      [l2Six.id]: { status: "keep" },
      [l3Six.id]: { status: "keep" },
      [l4Eight.id]: { status: "keep" },
      [l5Nine.id]: { status: "keep" },
    },
  });

  const outcome = applyReview(pool, reviewFile, {
    perLevel: 2,
    strictReview: false,
  });

  assert.equal(outcome.stats.reviewedKeep, 7);
  assert.equal(outcome.stats.reviewedTrim, 1);
  assert.equal(outcome.stats.reviewedDrop, 1);
  assert.equal(outcome.stats.trimmedInvalid, 0);
  assert.equal(outcome.stats.unreviewedUsed, 0);
  assert.ok(!outcome.selected.some((item) => item.id === l1SixA.id));
  assert.ok(!outcome.selected.some((item) => item.id === certain.id));

  // Compat: First 5 items form a 1..5 deck starting with a 6-letter Level 1 rack.
  assert.equal(outcome.selected[0]?.id, l1SixB.id);
  assert.equal(outcome.selected[0]?.rack.length, 6);
  assert.deepEqual(
    outcome.selected.slice(0, 5).map((item) => item.level),
    [1, 2, 3, 4, 5]
  );

  const trimmed = outcome.selected.find((item) => item.id === l1Five.id);
  assert.ok(trimmed);
  assert.ok(!trimmed.answers.includes("RATS"));
  assert.ok(outcome.stats.shortfalls.includes("Level 3 length 7: got 0 of 1"));
  assert.ok(
    !outcome.stats.shortfalls.some((line) =>
      line.startsWith("Level 1 length 5")
    )
  );

  // Verify exact minAnswers boundary trim (10 -> 8 succeeds) and bag dedupe across kept specs.
  const exactMinTrim = applyReview(
    [l1SixA, l1SixDupBag],
    ReviewFile.make({
      version: 1,
      verdicts: {
        [l1SixA.id]: { status: "trim", removeWords: ["TEAM", "MEAT"] },
        [l1SixDupBag.id]: { status: "keep" },
      },
    }),
    { perLevel: 3, strictReview: true }
  );

  assert.equal(exactMinTrim.stats.reviewedTrim, 1);
  assert.equal(exactMinTrim.stats.reviewedKeep, 1);
  assert.equal(exactMinTrim.selected.length, 1);
  assert.equal(exactMinTrim.selected[0]?.answers.length, 8);

  // Verify unreviewed candidates are used when strictReview is omitted (default false) and skipped when true.
  const unreviewedOutcome = applyReview(
    [l1Five],
    ReviewFile.make({ version: 1, verdicts: {} })
  );

  assert.equal(unreviewedOutcome.stats.unreviewedUsed, 1);
  assert.equal(unreviewedOutcome.selected.length, 1);
  assert.equal(unreviewedOutcome.selected[0]?.id, l1Five.id);

  const strictEmpty = applyReview(
    [l1Five],
    ReviewFile.make({ version: 1, verdicts: {} }),
    { perLevel: 1, strictReview: true }
  );

  assert.equal(strictEmpty.stats.unreviewedUsed, 0);
  assert.equal(strictEmpty.selected.length, 0);

  // Invalid core puzzle (decoy appears in root) is rejected on both unreviewed and keep paths.
  const badDecoySpec = makeSpec(
    3,
    "PLANET",
    "A",
    [0],
    ["PLAN", "PALE", "LEAP", "LATE", "TALE", "PLANT", "PLATE", "PLANET"]
  );

  const badKeep = applyReview(
    [badDecoySpec],
    ReviewFile.make({
      version: 1,
      verdicts: { [badDecoySpec.id]: { status: "keep" } },
    }),
    { perLevel: 1, strictReview: false }
  );

  assert.equal(badKeep.stats.reviewedKeep, 0);
  assert.equal(badKeep.selected.length, 0);

  const badUnreviewed = applyReview(
    [badDecoySpec],
    ReviewFile.make({ version: 1, verdicts: {} }),
    { perLevel: 1, strictReview: false }
  );

  assert.equal(badUnreviewed.selected.length, 0);

  // Reviewed candidates are prioritized ahead of unreviewed ones in the same bucket.
  const priorityOutcome = applyReview(
    [l1SixA, l1SixB],
    ReviewFile.make({
      version: 1,
      verdicts: { [l1SixB.id]: { status: "keep" } },
    }),
    { perLevel: 2, strictReview: false }
  );

  assert.equal(priorityOutcome.selected[0]?.id, l1SixB.id);
  assert.equal(priorityOutcome.stats.unreviewedUsed, 0);

  // Invalid trims (root removal or falling below minAnswers) are counted and skipped.
  const invalidTrimOutcome = applyReview(
    [l1Five, l2Six],
    ReviewFile.make({
      version: 1,
      verdicts: {
        [l1Five.id]: { status: "trim", removeWords: ["STARE"] },
        [l2Six.id]: { status: "trim", removeWords: ["CASE"] },
      },
    }),
    { perLevel: 2, strictReview: true }
  );

  assert.equal(invalidTrimOutcome.stats.trimmedInvalid, 2);
  assert.equal(invalidTrimOutcome.selected.length, 0);

  // Verify exact prompt formatting and chunking.
  const prompt = formatReviewPrompt([l1Five, l3Six], 2, 5);

  assert.equal(
    prompt,
    [
      "# Word Rally Puzzle Quality Review — Batch 2 / 5",
      "",
      "Review each candidate puzzle for a family-friendly multiplayer word game.",
      "",
      "## Rubric",
      "- **keep**: Root word and every answer are recognizable, everyday English words suitable for all ages.",
      "- **trim**: Root word is great, but 1–3 specific answers are obscure, archaic, awkward abbreviations, proper-noun-like, or unpleasant. List those exact uppercase words in `removeWords` (must leave at least 8 answers and never remove the root word).",
      "- **drop**: The root word itself is obscure, unpleasant, proper-noun-like, or too many answers are weak.",
      "",
      "## Required JSON Output",
      'Return a JSON object mapping each candidate `id` to `{ status: "keep" | "drop" | "trim", removeWords?: string[], note?: string }`.',
      "",
      "## Candidates",
      "",
      "- `L1-STARE` | Lv 1 | root **STARE** (5) | decoys: `none` | answers (10): STAR RATE RATS TEAR EARS EAST REST SEAT TEARS STARE",
      "- `L3-PLANET` | Lv 3 | root **PLANET** (6) | decoys: `X` | answers (8): PLAN PALE LEAP LATE TALE PLANT PLATE PLANET",
      "",
    ].join("\n")
  );

  assert.equal(chunkCandidates(pool, 0).length, pool.length);
  assert.equal(chunkCandidates(pool, 4).length, 3);
  assert.equal(chunkCandidates(pool, 4)[2]?.length, 2);
  assert.equal(chunkCandidates(pool).length, 1);

  // Exercise every branch of canCollideAtRuntime.
  assert.equal(canCollideAtRuntime(central, certain), true);
  assert.equal(canCollideAtRuntime(central, l1Five), false);
  assert.equal(canCollideAtRuntime(central, l2Six), false);
  assert.equal(
    canCollideAtRuntime(central, {
      ...certain,
      answers: certain.answers.slice(0, 11),
    }),
    false
  );

  const differentSlotLengths = makeSpec(
    2,
    "CERTAIN",
    "",
    [0],
    [
      "CARE",
      "RATE",
      "CART",
      "NEAR",
      "NICE",
      "TRAIN",
      "INTER",
      "TRACE",
      "CRANE",
      "RETAIN",
      "TRANCE",
      "CERTAIN",
    ]
  );

  assert.equal(canCollideAtRuntime(central, differentSlotLengths), false);

  const differentTarget = makeSpec(
    2,
    "CERTAIN",
    "",
    [0],
    [
      "CARE",
      "ACRE",
      "CART",
      "RACE",
      "NICE",
      "RICE",
      "TRAIN",
      "INTER",
      "TRACE",
      "RETAIN",
      "TRANCE",
      "CERTAIN",
    ]
  );

  assert.equal(canCollideAtRuntime(central, differentTarget), false);
});

it.effect(
  "enforces strict JSON codec contracts for ReviewFileJson and CandidateManifestJson and exact plan quotas",
  () =>
    Effect.gen(function* codecAndPlans() {
      const plan50 = defaultPlan(50);

      assert.deepEqual(plan50, [
        {
          level: 1,
          quotas: [
            { length: 5, count: 8 },
            { length: 6, count: 42 },
          ],
        },
        {
          level: 2,
          quotas: [
            { length: 6, count: 24 },
            { length: 7, count: 26 },
          ],
        },
        {
          level: 3,
          quotas: [
            { length: 6, count: 22 },
            { length: 7, count: 28 },
          ],
        },
        {
          level: 4,
          quotas: [
            { length: 7, count: 20 },
            { length: 8, count: 30 },
          ],
        },
        {
          level: 5,
          quotas: [
            { length: 7, count: 15 },
            { length: 8, count: 25 },
            { length: 9, count: 10 },
          ],
        },
      ]);

      assert.deepEqual(defaultPlan(), plan50);

      const spec = makeSpec(
        1,
        "STARE",
        "",
        [],
        ["ARTS", "EARS", "EAST", "RATE", "STAR", "TEAR", "TEARS", "STARE"]
      );

      const manifest = CandidateManifest.make({
        version: 1,
        seed: "codec-seed",
        perLevel: 5,
        candidates: [
          spec,
          CandidateSpec.make({
            ...makeSpec(
              3,
              "PLANET",
              "X",
              [2],
              [
                "PLAN",
                "PALE",
                "LEAP",
                "LATE",
                "TALE",
                "PLANT",
                "PLATE",
                "PLANET",
              ]
            ),
            extras: ["PANE"],
          }),
        ],
      });

      const encodedManifest = yield* Schema.encodeEffect(CandidateManifestJson)(
        manifest
      );

      assert.ok(encodedManifest.includes("\n  "));

      const decodedManifest = yield* Schema.decodeEffect(CandidateManifestJson)(
        encodedManifest,
        { onExcessProperty: "error" }
      );

      assert.deepEqual(decodedManifest, manifest);

      const review = ReviewFile.make({
        version: 1,
        verdicts: {
          "L1-STARE": { status: "keep", note: "approved" },
          "L1-STREAM": {
            status: "trim",
            removeWords: ["RAMS", "MARS"],
            note: "plural",
          },
          "L1-GARDEN": { status: "drop", note: "skip" },
        },
      });

      const encodedReview = yield* Schema.encodeEffect(ReviewFileJson)(review);
      assert.ok(encodedReview.includes("\n  "));

      const decodedReview = yield* Schema.decodeEffect(ReviewFileJson)(
        encodedReview,
        { onExcessProperty: "error" }
      );

      assert.deepEqual(decodedReview, review);

      // Inspect the JSON object shapes inside the string codecs.
      assert.deepEqual(
        missingPaths(SchemaAST.toEncoded(CandidateManifest.ast), [
          decodedManifest,
        ]),
        []
      );
      assert.deepEqual(
        missingPaths(SchemaAST.toEncoded(ReviewFile.ast), [decodedReview]),
        []
      );
      assert.deepEqual(
        missingPaths(
          SchemaAST.toEncoded(ReviewVerdict.ast),
          Object.values(decodedReview.verdicts)
        ),
        []
      );

      for (const raw of [
        '{"version":1,"verdicts":{"L1-STARE":{"status":"keep","removeWords":["STAR"]}}}',
        '{"version":1,"verdicts":{"L1-STARE":{"status":"trim"}}}',
        '{"version":1,"verdicts":{"L1-STARE":{"status":"trim","removeWords":[]}}}',
        '{"version":1,"verdicts":{"L1-STARE":{"status":"keep","typo":true}}}',
        '{"version":2,"verdicts":{}}',
      ]) {
        const failed = yield* Effect.flip(
          Schema.decodeEffect(ReviewFileJson)(raw, {
            onExcessProperty: "error",
          })
        );

        assert.equal(failed._tag, "SchemaError");
      }
    })
);
