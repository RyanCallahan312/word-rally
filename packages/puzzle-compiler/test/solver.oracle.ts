/**
 * This oracle owns src/solver.ts from quota planning through enrichment. At
 * return, candidates must be playable and distinguishable on the opening
 * host board, and each dictionary pass must respect its own word ranks.
 *
 * ```ts
 * defaultPlan(3) // → three places at each level
 * canCollideAtRuntime(a, b) // → true iff some opening board fits both
 * selectAnswers(root, pool, 8, 10) // → root and up to nine best alternatives, or none below eight
 * generateCandidates(index, options) // → repeatable, unique, playable boards
 * popularizeAnswers(spec, roots, removed) // → best remaining board words
 * attachExtras(spec, dictionary) // → exactly the playable off-board words
 * ```
 *
 * If two racks differ by two A's, can two hidden tiles erase the difference?
 * The deal hides distinct faces first. Nor can a decoy supply an A already
 * playable on that side. The host sees the decoy count even before reveal.
 * Meanwhile make sorts answers by length: a root moved to the front of a
 * manifest cannot change the slots the host sees.
 *
 * For every pair the collision relation is reflexive, symmetric and invariant
 * under answer permutation. For every pair of playable boards it must agree
 * with intersection of possible openings. Enumerate masks and distinct
 * off-root decoys, then compare slot profiles from real Playing snapshots;
 * subtracting letter counts alone loses the distinct-face constraint.
 *
 * Every positive plan conserves places in nonnegative length buckets.
 * For every ranked pool the root is compulsory and better ranks win scarce
 * places. For every seed, replay must preserve every candidate, each bag
 * can occur once and no two picks can collide. Each bag is represented by
 * its best-ranked anagram, and hidden faces should have another answer
 * as a clue whenever possible (README Pipeline 1). For every enrichment the
 * board and bonus sets stay disjoint; repeating the pass must do nothing.
 * An empty replacement drops the bonus field and resets totalSubWords to
 * the board size; popularity keeps the larger previous or eligible count.
 *
 * The histories use synthetic word families, not English frequency estimates.
 * Extreme ranks and decoy friction separate clear winners without fixing
 * quality weights, exact quota percentages or individual random
 * draws. Zero places is outside PositiveInt. SolveOptions admits bounds
 * outside the board floor and preferred level caps; no fill policy resolves
 * that conflict. We check emitted boards there, without requiring a full pool.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { Observation } from "@tanstack/oracles";
import { GameState, snapshot } from "@word-rally/core/game";
import { make } from "@word-rally/core/puzzle";
import { target } from "@word-rally/core/scoring";
import { DateTime, Effect, Option, Schema } from "effect";
import * as fc from "fast-check";

import { buildIndex } from "../src/lexicon.ts";
import { CandidateSpec, LevelPlan, SolveOptions } from "../src/schema.ts";
import type { CandidateSpecData } from "../src/schema.ts";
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

const states = (flags: Record<string, boolean>) =>
  Object.keys(flags).filter((name) => flags[name] === true);

const campaign = { fixedSeeds: [42], runs: 100 };
const bag = (text: string) => text.split("").toSorted().join("");

const ranked = (words: readonly string[]) =>
  words.map((word, rank) => ({ word, rank }));

const calibration = <A>(
  law: string,
  constructed: string,
  name: string,
  value: A
) => ({
  law,
  name,
  history: { constructed },
  corrupt: () => [{ checkpoint: "return", value }],
});

// Convert thrown errors to observations, including failed Effect executions.
const capture = <A>(read: () => A) => {
  try {
    return read();
  } catch (error) {
    return String(error);
  }
};

oracleProperty({
  id: "solver.quota",
  owns: ["src/solver.ts#defaultPlan", "src/schema.ts#LevelPlan"],
  law: {
    statement:
      "Every positive plan has one valid bucket plan per level and exactly the requested number of places in each.",
    authority:
      "CandidateManifest.perLevel, LevelPlan and LengthQuota; README Pipeline 1.",
    limits:
      "Positive safe integers; no specified rounding shares. Zero is outside the manifest domain.",
  },
  histories: {
    ...campaign,
    arbitrary: fc.oneof(
      fc.integer({ min: 1, max: 100 }),
      fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER })
    ),
    states: ["single place", "default size"],
    measured: ["large"],
    constructed: [
      { name: "one", enters: ["single place"], build: () => 1 },
      { name: "standard", enters: ["default size"], build: () => 50 },
    ],
  },
  reached: (n) =>
    states({
      "single place": n === 1,
      "default size": n === 50,
      large: n > 100,
    }),
  model: (n) =>
    [1, 2, 3, 4, 5].map((level) => ({ level, valid: true, places: n })),
  driver: (n, observe) => {
    observe(
      "return",
      capture(() =>
        defaultPlan(n).map((plan) => ({
          level: plan.level,
          valid: Option.isSome(
            Schema.decodeOption(LevelPlan)(plan, {
              onExcessProperty: "error",
            })
          ),
          places: plan.quotas.reduce((sum, q) => sum + q.count, 0),
        }))
      )
    );
  },
  check: (_, trace, expected) =>
    differs("return", "places", trace[0]?.value, expected) ?? pass,
  calibrations: [calibration("places", "one", "omit a level", [])],
});

// Vary the valid neighbours as well as the faults: each invalid object
// breaks one requirement, so one rejection cannot mask another.
oracleProperty({
  id: "solver.settings",
  owns: ["src/schema.ts#LevelPlan", "src/schema.ts#SolveOptions"],
  law: {
    statement:
      "Strict plans require a legal level, root lengths and nonnegative counts. Solver options require positive quotas, a finite reserve of at least one, nonempty seeds and ordered integer answer bounds in 6..16.",
    authority: "LevelPlan, LengthQuota and SolveOptions in src/schema.ts.",
    limits: "Boundary inputs and single-field faults, not error text.",
  },
  histories: {
    ...campaign,
    arbitrary: fc.record({
      level: fc.integer({ min: 1, max: 5 }),
      length: fc.integer({ min: 5, max: 9 }),
      count: fc.nat(100),
      minimum: fc.integer({ min: 6, max: 16 }),
    }),
    states: ["empty quota", "single answer limit"],
    constructed: [
      {
        name: "zero",
        enters: ["empty quota"],
        build: (p) => ({ ...p, count: 0 }),
      },
      {
        name: "maximum",
        enters: ["single answer limit"],
        build: (p) => ({ ...p, minimum: 16 }),
      },
    ],
  },
  resolve: ({ level, length, count, minimum }) => {
    const plan = { level, quotas: [{ length, count }] };

    const options = {
      perLevel: count + 1,
      minAnswers: minimum,
      maxAnswers: 16,
      reserveMultiplier: 1,
      seed: "x",
    };

    return {
      plan,
      options,
      count,
      invalidPlans: [
        ...[0, 6, 1.5].map((bad) => ({ ...plan, level: bad })),
        ...[4, 10, 5.5].map((bad) => ({
          level,
          quotas: [{ length: bad, count }],
        })),
        ...[-1, 0.5].map((bad) => ({
          level,
          quotas: [{ length, count: bad }],
        })),
        { level },
        { ...plan, unknown: true },
      ],
      invalidOptions: [
        { perLevel: "1" },
        { perLevel: 0 },
        { perLevel: 1.5 },
        { seed: "" },
        { reserveMultiplier: 0.99 },
        { reserveMultiplier: Infinity },
        { reserveMultiplier: Number.NaN },
        { maxAnswers: 7 },
        { minAnswers: 12, maxAnswers: 11 },
        { unknown: true },
        ...[5, 17, 8.5].flatMap((bad) => [
          { minAnswers: bad },
          { minAnswers: 6, maxAnswers: bad },
        ]),
      ],
    };
  },
  reached: ({ count, options }) =>
    states({
      "empty quota": count === 0,
      "single answer limit": options.minAnswers === options.maxAnswers,
    }),
  model: () => ({ plans: true, options: true }),
  driver: ({ plan, options, invalidPlans, invalidOptions }, observe) => {
    const strict = { onExcessProperty: "error" } as const;

    const validPlan = (input: typeof plan | (typeof invalidPlans)[number]) =>
      Option.isSome(Schema.decodeUnknownOption(LevelPlan)(input, strict));

    const validOptions = (
      input: typeof options | (typeof invalidOptions)[number]
    ) => Option.isSome(Schema.decodeUnknownOption(SolveOptions)(input, strict));

    observe(
      "return",
      capture(() => ({
        plans: validPlan(plan) && !invalidPlans.some(validPlan),
        options: validOptions(options) && !invalidOptions.some(validOptions),
      }))
    );
  },
  check: (_, trace, expected) =>
    differs("return", "settings", trace[0]?.value, expected) ?? pass,
  calibrations: [
    calibration("settings", "maximum", "accept a reversed interval", {
      plans: true,
      options: false,
    }),
  ],
});

// Shared four-letter anagrams give both boards the same slots and points
// while their full-length answers vary independently.
const shortWords = [
  "AEIL",
  "AELI",
  "AIEL",
  "AILE",
  "ALEI",
  "ALIE",
  "EAIL",
  "EALI",
  "ELAI",
  "ELIA",
  "EIAL",
  "EILA",
  "IALE",
  "IAEL",
  "IEAL",
  "IELA",
  "ILAE",
  "ILEA",
];

const board = (
  level: number,
  root: string,
  answers: readonly string[]
): CandidateSpecData => {
  const decoys = "XZ".slice(
    0,
    level === 5 ? 9 - root.length : Number(level >= 3)
  );

  return {
    id: `L${String(level)}-${root}`,
    level,
    root,
    answers,
    decoys,
    rack: root + decoys,
    hidden: [0, 1].slice(0, level === 1 ? 0 : 1 + Number(level >= 4)),
    rootRank: 0,
    totalSubWords: answers.length,
  };
};

const tail = fc.string({
  unit: fc.constantFrom(..."AEILNRSTUQ".split("")),
  minLength: 5,
  maxLength: 5,
});

const pairs = fc.record({
  level: fc.integer({ min: 1, max: 5 }),
  otherLevel: fc.option(fc.integer({ min: 1, max: 5 }), { nil: null }),
  binary: fc.boolean(),
  indices: fc.shuffledSubarray([0, 1, 2, 3, 4, 5, 6, 7, 8], { minLength: 9 }),
  left: tail,
  right: tail,
  size: fc.integer({ min: 0, max: 2 }),
  otherSize: fc.integer({ min: 0, max: 2 }),
  extraSlot: fc.boolean(),
  differentLength: fc.boolean(),
});

type Pair = typeof pairs extends fc.Arbitrary<infer A> ? A : never;

const pairPlan = ({
  level,
  otherLevel,
  binary,
  indices,
  left,
  right,
  size,
  otherSize,
  extraSlot,
  differentLength,
}: Pair) => {
  const side = (suffix: string, width: number, second: boolean) => {
    const tier = second ? (otherLevel ?? level) : level;

    const length =
      tier === 5 ? 7 + width : tier + 4 - Number(tier >= 3) + (width % 2);

    // Every two-face rack has two of each letter even at the shortest length.
    const prefix = binary ? "AAEE" : "AEIL";
    const tailFaces = binary ? suffix.replaceAll(/[^A]/gu, "E") : suffix;
    const root = prefix + tailFaces.slice(0, length - prefix.length);

    const pool = binary
      ? ["AAEE", "AEAE", "AEEA", "EAAE", "EAEA", "EEAA", "AEA", "EAE"]
      : shortWords;

    const words = pool.slice(0, second && extraSlot ? 8 : 7);

    if (second && differentLength) {
      words[0] = binary ? "AAE" : "AEI";
    }

    const spec = board(tier, root, [...words, root]);

    const hidden = indices
      .filter((i) => i < length)
      .slice(0, spec.hidden.length);

    return { ...spec, hidden };
  };

  return { a: side(left, size, false), b: side(right, otherSize, true) };
};

const twins = (base: Pair): Pair => ({
  ...base,
  otherLevel: null,
  right: base.left,
  otherSize: base.size,
  extraSlot: false,
  differentLength: false,
});

const pairHistories = {
  ...campaign,
  arbitrary: pairs,
  states: [
    "same",
    "cross level",
    "last hidden",
    "mixed surplus",
    "one-sided double",
    "different decoy counts",
    "repeated surplus",
    "shared excess",
    "shared doubles",
    "no matched faces",
    "distinct masks",
    "decoys exhausted",
    "swappable decoys",
    "no mask",
    "different goal",
    "different slots",
    "different count",
  ],
  measured: ["two masks"],
  constructed: [
    { name: "twins", enters: ["same"], build: twins },
    {
      name: "same six letters on two levels",
      enters: ["cross level"],
      build: (p: Pair) => ({
        ...twins(p),
        level: 2,
        otherLevel: 3,
        size: 0,
        otherSize: 0,
      }),
    },
    {
      name: "mask the last playable tile",
      enters: ["last hidden"],
      build: (p: Pair) => ({
        ...p,
        level: 5,
        indices: p.indices.toSorted((a, b) => b - a),
      }),
    },
    {
      name: "shared double alongside an exclusive face",
      enters: ["mixed surplus"],
      build: (p: Pair) => ({
        ...twins(p),
        binary: false,
        level: 5,
        size: 0,
        otherSize: 0,
        left: "AANAA",
        right: "EESAA",
      }),
    },
    {
      name: "only the right surplus has a shared double",
      enters: ["one-sided double"],
      build: (p: Pair) => ({
        ...twins(p),
        binary: false,
        level: 5,
        size: 0,
        otherSize: 0,
        left: "NRSAA",
        right: "AANAA",
      }),
    },
    {
      name: "seven and eight",
      enters: ["different decoy counts"],
      build: (p: Pair) => ({ ...twins(p), level: 5, size: 0, otherSize: 1 }),
    },
    {
      name: "triples",
      enters: ["repeated surplus"],
      build: (p: Pair) => ({
        ...twins(p),
        binary: false,
        level: 5,
        size: 0,
        otherSize: 0,
        left: "AAAAA",
        right: "EEEEE",
      }),
    },
    {
      name: "two excess copies on a shared face",
      enters: ["shared doubles"],
      build: (p: Pair) => ({
        ...twins(p),
        binary: false,
        level: 3,
        size: 0,
        otherSize: 0,
        left: "AAAAA",
        right: "EEEEE",
      }),
    },
    {
      name: "one surplus face leaves a mask without a match",
      enters: ["no matched faces"],
      build: (p: Pair) => ({
        ...twins(p),
        binary: true,
        level: 4,
        size: 0,
        otherSize: 0,
        left: "AAEAA",
        right: "AEEAA",
      }),
    },
    {
      name: "shared copies cannot be decoys",
      enters: ["shared excess"],
      build: (p: Pair) => ({
        ...twins(p),
        binary: false,
        level: 3,
        size: 0,
        otherSize: 0,
        left: "AEAAA",
        right: "NRAAA",
      }),
    },
    {
      name: "all four shared faces differ",
      enters: ["distinct masks"],
      build: (p: Pair) => ({
        ...twins(p),
        binary: false,
        level: 4,
        size: 0,
        otherSize: 0,
        left: "AENAA",
        right: "ILNAA",
      }),
    },
    {
      name: "two absent faces each need a decoy",
      enters: ["decoys exhausted"],
      build: (p: Pair) => ({
        ...twins(p),
        binary: false,
        level: 4,
        size: 1,
        otherSize: 1,
        left: "NNRRA",
        right: "SSTTA",
      }),
    },
    {
      name: "swap",
      enters: ["swappable decoys"],
      build: (p: Pair) => ({
        ...twins(p),
        binary: false,
        level: 3,
        size: 0,
        otherSize: 0,
        left: "NNNNN",
        right: "SSSSS",
      }),
    },
    {
      name: "exposed",
      enters: ["no mask"],
      build: (p: Pair) => ({
        ...twins(p),
        binary: false,
        level: 1,
        size: 0,
        otherSize: 0,
        left: "AAAAA",
        right: "EEEEE",
      }),
    },
    {
      name: "score",
      enters: ["different goal"],
      build: (p: Pair) => ({
        ...twins(p),
        binary: false,
        level: 2,
        size: 0,
        otherSize: 0,
        left: "AAAAA",
        right: "AQAAA",
      }),
    },
    {
      name: "short slot",
      enters: ["different slots"],
      build: (p: Pair) => ({ ...twins(p), differentLength: true }),
    },
    {
      name: "extra answer",
      enters: ["different count"],
      build: (p: Pair) => ({ ...twins(p), extraSlot: true }),
    },
  ],
};

type Boards = ReturnType<typeof pairPlan>;

const pairReach = ({ a, b }: Boards) => {
  const sameAnswers = a.answers.join(" ") === b.answers.join(" ");

  const faces = [...new Set(a.root + b.root)].map((face) => {
    const left = a.root.split(face).length - 1;
    const right = b.root.split(face).length - 1;

    return { difference: left - right, shared: left > 0 && right > 0 };
  });

  const left = faces.filter((face) => face.difference > 0);
  const right = faces.filter((face) => face.difference < 0);
  const masks = a.hidden.length;
  const surplus = left.reduce((sum, face) => sum + face.difference, 0);

  const sharedDouble = left.some(
    (face) => face.shared && face.difference === 2
  );

  const exclusive = left.some((face) => !face.shared);

  return states({
    same: a.level === b.level && sameAnswers,
    "cross level": a.level !== b.level && sameAnswers,
    "last hidden": a.hidden.includes(a.root.length - 1),
    "different decoy counts": a.decoys.length !== b.decoys.length,
    "repeated surplus": left.some((face) => face.difference >= 3),
    "shared doubles": sharedDouble && !exclusive,
    "one-sided double":
      left.every((face) => face.difference === 1) &&
      right.some((face) => face.shared && face.difference === -2),
    "mixed surplus": masks === 2 && sharedDouble && exclusive,
    "no matched faces":
      a.root.length === b.root.length &&
      Math.min(left.length, right.length) < masks &&
      faces.every((face) => face.difference !== 0),
    "shared excess": left.length > masks && left.every((face) => face.shared),
    "distinct masks":
      masks === 2 &&
      left.length === masks &&
      right.length === masks &&
      surplus === masks,
    "decoys exhausted": surplus > masks + a.decoys.length && exclusive,
    "swappable decoys":
      exclusive &&
      surplus > masks &&
      surplus <= masks + a.decoys.length &&
      right.some((face) => !face.shared),
    "different slots":
      a.answers.length === b.answers.length &&
      a.answers.some((word, i) => word.length !== b.answers[i]?.length),
    "different count": a.answers.length !== b.answers.length,
    "no mask": masks === 0 && a.root !== b.root,
    "different goal":
      a.level === 2 && target(a.answers, 40) !== target(b.answers, 40),
    "two masks": masks === 2,
  });
};

// Choose faces rather than indices: all roots have at least two distinct
// faces, so the runtime deal never has to hide a second copy of one face.
const choose = (faces: readonly string[], count: number): string[] => {
  if (count === 0) {
    return [""];
  }

  return faces.flatMap((face, i) =>
    choose(faces.slice(i + 1), count - 1).map((rest) => face + rest)
  );
};

const openings = (spec: CandidateSpecData, alphabet: readonly string[]) => {
  const masks = choose([...new Set(spec.root)], spec.hidden.length);

  const decoys = choose(
    alphabet.filter((face) => !spec.root.includes(face)),
    spec.decoys.length
  );

  const possible = new Set<string>();

  for (const mask of masks) {
    let visible = spec.root;

    for (const face of mask) {
      visible = visible.replace(face, "");
    }

    for (const add of decoys) {
      possible.add(bag(visible + add));
    }
  }

  return possible;
};

const overlap = ({ a, b }: Boards) => {
  // Any face outside both roots must be supplied on both sides. X and Z
  // represent all such shared fillers; at most two are ever needed.
  const alphabet = [...new Set(`${a.root}${b.root}XZ`)];
  const possible = openings(a, alphabet);

  return [...openings(b, alphabet)].some((key) => possible.has(key));
};

// Real core make canonicalizes the slots before the host sees them.
// Keep only the fields independent of the deal; face visibility above
// accounts for the random part. Ignore round identity and wall time.
const profile = (spec: CandidateSpecData) => {
  const puzzle = make(
    spec.level,
    spec.rack,
    spec.decoys,
    spec.hidden,
    spec.answers.join(" ")
  );

  const playing = GameState.cases.Playing.make({
    campaign: "oracle",
    players: [],
    total: 0,
    deck: [],
    puzzle,
    finds: [],
    score: 0,
    start: 0,
    end: puzzle.seconds * 1000,
    target: target(puzzle.answers, puzzle.percent),
  });

  const host = snapshot(playing, 1, DateTime.makeUnsafe(0));

  return JSON.stringify([host.level, host.slots, host.target, host.decoys]);
};

oracleProperty({
  id: "solver.feasible",
  work: { ratio: 1.02 },
  owns: ["src/solver.ts#canCollideAtRuntime"],
  law: {
    statement:
      "For playable boards, a collision is possible iff the host profiles agree and the opening racks intersect.",
    authority:
      "canCollideAtRuntime contract; infra rooms/play.randomizePuzzle and core game.snapshot.",
    limits:
      "Canonical slot order; two or four required shared faces and bounded suffixes. A longer root necessarily has a longer final slot even at level five.",
  },
  histories: pairHistories,
  resolve: pairPlan,
  reached: pairReach,
  model: overlap,
  driver: ({ a, b }, observe) => {
    observe(
      "profiles",
      capture(() => profile(a) === profile(b))
    );
    observe(
      "collision",
      capture(() => canCollideAtRuntime(a, b))
    );
  },
  check: (_, trace, possible) => {
    const same = trace[0]?.value;

    return (
      differs(
        "profiles",
        "feasibility",
        Schema.is(Schema.Boolean)(same),
        true
      ) ??
      differs("collision", "feasibility", trace[1]?.value, possible && same) ??
      pass
    );
  },
  calibrations: [
    {
      name: "ignore a shared opening",
      law: "feasibility",
      history: { constructed: "twins" },
      corrupt: (trace) =>
        trace.map((item) =>
          item.checkpoint === "collision" ? { ...item, value: false } : item
        ),
    },
  ],
});

oracleProperty({
  id: "solver.relation",
  work: { ratio: 1 },
  owns: ["src/solver.ts#canCollideAtRuntime", "src/solver.ts#visibleSignature"],
  law: {
    statement:
      "Every board matches itself, swapping boards preserves collision, and masking replaces exactly the hidden faces in the sorted signature.",
    authority:
      "README Pipeline 1 per-level visible signatures; compiler.test.ts visibleSignature and collision examples.",
    limits:
      "Only legal hidden indices and canonical answers; differing levels must never collide.",
  },
  histories: pairHistories,
  resolve: pairPlan,
  reached: pairReach,
  model: ({ a }) => ({
    reflexive: true,
    symmetric: true,
    sameLevelOnly: true,
    signature: bag(
      "?".repeat(a.hidden.length) +
        a.rack
          .split("")
          .filter((_, i) => !a.hidden.includes(i))
          .join("")
    ),
  }),
  driver: ({ a, b }, observe) => {
    observe(
      "return",
      capture(() => ({
        reflexive: canCollideAtRuntime(a, a),
        symmetric: canCollideAtRuntime(a, b) === canCollideAtRuntime(b, a),
        sameLevelOnly: a.level === b.level || !canCollideAtRuntime(a, b),
        signature: visibleSignature(a.rack, a.hidden),
      }))
    );
  },
  check: (_, trace, expected) =>
    differs("return", "relation", trace[0]?.value, expected) ?? pass,
  calibrations: [
    calibration("relation", "twins", "drop the masked signature", {
      reflexive: true,
      symmetric: true,
    }),
  ],
});

oracleProperty({
  id: "solver.permutation",
  owns: ["src/solver.ts#canCollideAtRuntime"],
  law: {
    statement:
      "Reordering any answer list preserves a self-collision: make sorts the host slots by length.",
    authority:
      "CandidateSpec unique answers, core puzzle.make and game.snapshot; canCollideAtRuntime contract.",
    limits:
      "Cyclic permutations across all slot boundaries, including identity.",
  },
  histories: {
    ...campaign,
    arbitrary: fc.record({
      level: fc.integer({ min: 1, max: 5 }),
      shift: fc.integer({ min: 0, max: 7 }),
    }),
    states: ["identity", "root first"],
    measured: ["rotated"],
    constructed: [
      {
        name: "identity",
        enters: ["identity"],
        build: (p) => ({ ...p, shift: 0 }),
      },
      {
        name: "front",
        enters: ["root first"],
        build: (p) => ({ ...p, shift: 7 }),
      },
    ],
  },
  reached: ({ shift }) =>
    states({
      identity: shift === 0,
      "root first": shift === 7,
      rotated: shift > 0 && shift < 7,
    }),
  model: () => true,
  driver: ({ level, shift }, observe) => {
    const { a } = pairPlan({
      level,
      otherLevel: null,
      indices: [0, 1, 2, 3, 4, 5, 6, 7, 8],
      binary: false,
      left: "NNNNN",
      right: "NNNNN",
      size: 0,
      otherSize: 0,
      extraSlot: false,
      differentLength: false,
    });

    const answers = [...a.answers.slice(shift), ...a.answers.slice(0, shift)];
    observe(
      "return",
      capture(() => canCollideAtRuntime(a, { ...a, answers }))
    );
  },
  check: (_, trace, expected) =>
    differs("return", "slot permutation", trace[0]?.value, expected) ?? pass,
  calibrations: [
    calibration(
      "slot permutation",
      "identity",
      "deny an identical board",
      false
    ),
  ],
});

// The plan's dictionary is already in frequency order. Reserve one seat
// for the root, then read forwards; a reversed driver pool ensures no
// accidental dependence on enumeration order.
const root = "AEILN";

const subWords = [
  ...shortWords,
  "AEIN",
  "EILN",
  "ILAN",
  "LIAN",
  "NAIL",
  "LANE",
  "LINE",
  "ALIEN",
  "ALINE",
  "ELAIN",
];

const best = (
  words: readonly string[],
  required: string,
  min: number,
  max: number
) => {
  const picks = new Set([required]);

  for (const word of words) {
    if (picks.size < max) {
      picks.add(word);
    }
  }

  if (picks.size < min || !words.includes(required)) {
    return null;
  }

  return words
    .filter((word) => picks.has(word))
    .toSorted((a, b) => a.length - b.length);
};

oracleProperty({
  id: "solver.rank",
  work: { ratio: 1.03 },
  owns: ["src/solver.ts#selectAnswers"],
  law: {
    statement:
      "A feasible pool yields the compulsory root and the best ranks up to capacity, ordered by length then rank; a short pool yields none.",
    authority:
      "compiler.test.ts popularity bias and rank-first selectAnswers contract.",
    limits:
      "Unique dense ranks, root present, legal ordered bounds 6..16; root rank and subword enumeration order vary.",
  },
  histories: {
    ...campaign,
    arbitrary: fc.record({
      words: fc.shuffledSubarray(subWords),
      position: fc.integer({ min: 0, max: 28 }),
      low: fc.integer({ min: 6, max: 16 }),
      high: fc.integer({ min: 6, max: 16 }),
    }),
    states: ["short", "late root", "exact"],
    measured: ["full capacity"],
    constructed: [
      {
        name: "shortage",
        enters: ["short"],
        build: (p) => ({ ...p, words: [] }),
      },
      {
        name: "rare root",
        enters: ["late root"],
        build: (p) => ({ ...p, words: subWords, position: 28 }),
      },
      {
        name: "threshold",
        enters: ["exact"],
        build: (p) => ({ ...p, words: subWords.slice(0, 7), low: 8, high: 8 }),
      },
    ],
  },
  resolve: ({ words, position, low, high }) => ({
    pool: words.toSpliced(position, 0, root),
    min: Math.min(low, high),
    max: Math.max(low, high),
  }),
  reached: ({ pool, min, max }) =>
    states({
      short: pool.length < min,
      exact: pool.length === min,
      "late root": pool.indexOf(root) >= max,
      "full capacity": pool.length >= max,
    }),
  model: ({ pool, min, max }) => best(pool, root, min, max),
  driver: ({ pool, min, max }, observe) => {
    observe(
      "return",
      capture(() => {
        const index = buildIndex(ranked(pool));
        const entry = index.byWord.get(root);

        return entry
          ? Option.getOrNull(
              selectAnswers(entry, index.entries.toReversed(), min, max)
            )
          : "missing root";
      })
    );
  },
  check: (_, trace, expected) =>
    differs("return", "best ranks", trace[0]?.value, expected) ?? pass,
  calibrations: [
    calibration("best ranks", "rare root", "discard the rare root", null),
  ],
});

const baseAnswers = [...shortWords.slice(0, 7), root];
const baseSpec = board(1, root, baseAnswers);
const bonus = "EALI";
const enriched = { ...baseSpec, extras: [bonus], totalSubWords: 9 };

const playable = (spec: CandidateSpecData) =>
  Schema.is(CandidateSpec)(spec) &&
  Option.exists(
    toCorePuzzle(spec),
    (puzzle) =>
      puzzle.answers.length === spec.answers.length &&
      (puzzle.extras ?? []).join(" ") === (spec.extras ?? []).join(" ")
  );

oracleProperty({
  id: "solver.popularity",
  work: { ratio: 1 },
  owns: ["src/solver.ts#popularizeAnswers", "src/solver.ts#toCorePuzzle"],
  law: {
    statement:
      "Given eight eligible entries, popularity selects the best board excluding removed alternatives, even if a new answer used to be a bonus. Otherwise it preserves the input.",
    authority:
      "README Pipeline 1 and 3; data/README.md frequency list, CandidateSpec disjointness and compiler.test.ts removed-word example.",
    limits:
      "One eight-answer board and variable root dictionary. A displaced word need not become a bonus; attachExtras owns bonus completeness.",
  },
  histories: {
    ...campaign,
    arbitrary: fc.record({
      pool: fc.shuffledSubarray(subWords),
      removed: fc.shuffledSubarray([...subWords, root], { maxLength: 6 }),
      hasRoot: fc.boolean(),
      hasExtras: fc.boolean(),
    }),
    states: [
      "fallback",
      "rerank",
      "promote bonus",
      "absent root",
      "filtered",
      "retain bonus",
      "protected root",
    ],
    measured: ["removed"],
    constructed: [
      {
        name: "root missing",
        enters: ["absent root"],
        build: (p) => ({ ...p, hasRoot: false }),
      },
      {
        name: "too few",
        enters: ["fallback"],
        build: (p) => ({ ...p, hasRoot: true, pool: p.pool.slice(0, 6) }),
      },
      {
        name: "new dictionary",
        enters: ["rerank"],
        build: (p) => ({
          ...p,
          hasRoot: true,
          pool: subWords.toReversed(),
        }),
      },
      {
        name: "removed root remains eligible",
        enters: ["protected root"],
        build: (p) => ({
          ...p,
          hasRoot: true,
          pool: subWords.toReversed(),
          removed: [
            root,
            ...p.removed.filter((word) => word !== root).slice(0, 5),
          ],
        }),
      },
      {
        name: "unchanged bonus",
        enters: ["retain bonus"],
        build: (p) => ({
          ...p,
          hasRoot: true,
          hasExtras: true,
          pool: shortWords.slice(0, 7).toReversed(),
          removed: p.removed.filter((word) => !baseAnswers.includes(word)),
        }),
      },
      {
        name: "promotion",
        enters: ["promote bonus"],
        build: (p) => ({
          ...p,
          hasRoot: true,
          hasExtras: true,
          pool: [...new Set([...shortWords.slice(0, 8), ...p.pool])],
          removed: ["AEIL"],
        }),
      },
      {
        name: "filtered",
        enters: ["filtered"],
        build: (p) => ({
          ...p,
          hasRoot: true,
          hasExtras: false,
          pool: shortWords,
          removed: [...new Set(["AEIL", ...p.removed])].slice(0, 6),
        }),
      },
    ],
  },
  resolve: ({ pool, removed, hasRoot, hasExtras }) => ({
    spec: hasExtras ? enriched : baseSpec,
    removed,
    words: hasRoot ? [...pool, root] : pool,
  }),
  model: ({ words, removed, spec }) => {
    const eligible = words.filter(
      (word) => word === root || !removed.includes(word)
    );

    const picks = best(eligible, root, 8, spec.answers.length);

    const remaining = spec.extras?.filter(
      (word) => picks?.includes(word) !== true
    );

    return {
      answers: picks ?? spec.answers,
      extras:
        remaining !== undefined && remaining.length > 0 ? remaining : undefined,
      fallback: picks ? null : spec,
      playable: true,
      stable: true,
      totalSubWords: picks
        ? Math.max(spec.totalSubWords, eligible.length)
        : spec.totalSubWords,
    };
  },
  reached: ({ words, spec, removed }, _, expected) =>
    states({
      "absent root": !words.includes(root),
      fallback: words.includes(root) && expected.fallback !== null,
      rerank: expected.answers.join(" ") !== spec.answers.join(" "),
      "retain bonus":
        expected.extras !== undefined && expected.fallback === null,
      "promote bonus": Boolean(
        spec.extras?.some((w) => expected.answers.includes(w))
      ),
      removed: removed.length > 0,
      "protected root":
        removed.includes(root) &&
        expected.fallback === null &&
        expected.answers.includes(root),
      filtered:
        removed.some((w) => w !== root && words.includes(w)) &&
        !spec.extras &&
        expected.answers.join(" ") !== spec.answers.join(" "),
    }),
  driver: ({ spec, words, removed }, observe) => {
    observe(
      "return",
      capture(() => {
        const index = buildIndex(ranked([...words, "ZZZZ"]));
        const drop = removed.length ? new Set(removed) : undefined;
        const next = popularizeAnswers(spec, index, drop);

        return {
          answers: next.answers,
          extras: next.extras,
          candidate: next,
          totalSubWords: next.totalSubWords,
          playable: playable(next),
          stable:
            JSON.stringify(next) ===
            JSON.stringify(popularizeAnswers(next, index, drop)),
        };
      })
    );
  },
  check: (_, trace, { fallback, ...expected }) => {
    const result = trace[0]?.value;

    if (!Schema.is(Schema.Struct({ candidate: CandidateSpec }))(result)) {
      return (
        differs("return", "promotions", result, {
          ...expected,
          candidate: fallback,
        }) ?? pass
      );
    }

    const { candidate, ...actual } = result;

    return (
      differs("return", "promotions", actual, expected) ??
      (fallback
        ? differs("return", "promotions", candidate, fallback)
        : undefined) ??
      pass
    );
  },
  calibrations: [
    calibration("promotions", "new dictionary", "keep obsolete board", {
      answers: baseAnswers,
      extras: undefined,
      candidate: baseSpec,
      totalSubWords: subWords.length + 1,
      playable: true,
      stable: true,
    }),
  ],
});

oracleProperty({
  id: "solver.extras",
  work: { ratio: 1.02 },
  owns: ["src/solver.ts#attachExtras", "src/solver.ts#toCorePuzzle"],
  law: {
    statement:
      "Attaching a dictionary replaces the bonuses by all playable non-board entries, in length then alphabetical order, omits empty extras, counts answers plus extras exactly and is idempotent.",
    authority:
      "data/README.md ENABLE1 enumeration and exclusions; compiler.test.ts Scrabble enrichment; CandidateSpec.",
    limits: "All generated dictionary entries are playable except ZZZZ.",
  },
  histories: {
    ...campaign,
    arbitrary: fc.record({
      pool: fc.shuffledSubarray([...subWords, "AIL", "ALE", "LIE"]),
      hasExtras: fc.boolean(),
    }),
    states: ["replace", "clear", "fresh"],
    fixed: [
      { name: "empty replacement", history: { pool: [], hasExtras: true } },
    ],
    measured: ["three letters"],
    constructed: [
      {
        name: "replace",
        enters: ["replace"],
        build: (p) => ({
          ...p,
          pool: [
            ...new Set(["AIL", "ALE", "LINE", "ALIEN", "AEIL", ...p.pool]),
          ].filter((word) => word !== bonus),
          hasExtras: true,
        }),
      },
      {
        name: "clear",
        enters: ["clear"],
        build: (p) => ({
          ...p,
          pool: p.pool.filter((word) => baseAnswers.includes(word)),
          hasExtras: true,
        }),
      },
      {
        name: "first pass",
        enters: ["fresh"],
        build: (p) => ({ ...p, hasExtras: false }),
      },
    ],
  },
  model: ({ pool }) => {
    const extras = pool
      .filter((word) => !baseAnswers.includes(word))
      .toSorted()
      .toSorted((a, b) => a.length - b.length);

    return {
      answers: baseAnswers,
      extras: extras.length ? extras : undefined,
      playable: true,
      stable: true,
      totalSubWords: baseAnswers.length + extras.length,
    };
  },
  reached: ({ hasExtras }, _, { extras = [] }) =>
    states({
      replace: hasExtras && extras.length > 0 && !extras.includes(bonus),
      clear: hasExtras && extras.length === 0,
      fresh: !hasExtras,
      "three letters": extras.some((w) => w.length === 3),
    }),
  driver: ({ pool, hasExtras }, observe) => {
    observe(
      "return",
      capture(() => {
        const index = buildIndex(ranked([...pool, "ZZZZ"]));

        const next = Option.getOrNull(
          attachExtras(hasExtras ? enriched : baseSpec, index)
        );

        if (!next) {
          return null;
        }

        const twice = Option.getOrNull(attachExtras(next, index));

        return {
          answers: next.answers,
          extras: next.extras,
          totalSubWords: next.totalSubWords,
          playable: playable(next),
          stable: JSON.stringify(twice) === JSON.stringify(next),
        };
      })
    );
  },
  check: (_, trace, expected) =>
    differs("return", "bonus replacement", trace[0]?.value, expected) ?? pass,
  calibrations: [
    calibration("bonus replacement", "clear", "retain a stale count", {
      answers: baseAnswers,
      extras: undefined,
      totalSubWords: enriched.totalSubWords,
      playable: true,
      stable: true,
    }),
    calibration("bonus replacement", "replace", "leave the old bonus", {
      answers: baseAnswers,
      extras: [bonus],
      totalSubWords: enriched.totalSubWords,
      playable: true,
      stable: true,
    }),
  ],
});

// A family includes both orders of its longest word and a dense supply of
// shorter anagrams. Disjoint six-letter bags allow levels 1, 2 and 3 to
// draw without reusing a root. Longer families can share some subwords.
const families = [
  "ABCDE",
  "FGHIJK",
  "LMNOPQ",
  "RSTUVW",
  "WXYZABC",
  "EFGHIJK",
  "MNOPQRST",
  "TUVWXYZAB",
  "AEILNRS",
  "AEILNRT",
];

const family = (word: string, count: number) => {
  const key = "AEIL";

  return [
    word,
    ...shortWords.slice(0, count).map((text) =>
      text
        .split("")
        .map((face) => word.charAt(key.indexOf(face)))
        .join("")
    ),
    word.split("").toReversed().join(""),
  ];
};

// Isolate two large differences without predicting score coefficients or
// individual random draws. Only one five-letter place is open; both roots
// are common, but all the first root's alternatives are obscure. Only one
// decoy on the eight-letter board adds no playable off-board words.
oracleProperty({
  id: "solver.generation.quality",
  owns: ["src/solver.ts#generateCandidates"],
  law: {
    statement:
      "Among otherwise comparable roots, prefer a board of common answers over obscure alternatives, and a decoy with no false leads over many.",
    authority:
      "README Pipeline 1 (frequency ranks and low-friction decoys), compiler.test.ts popularity bias.",
    limits:
      "Isolated choices with a wide margin; no order among close scores or prescribed random draws.",
  },
  histories: {
    runs: 30,
    fixedSeeds: [42],
    arbitrary: fc.record({
      seed: fc.string({ minLength: 1, maxLength: 24, unit: "grapheme" }),
      supply: fc.integer({ min: 8, max: 18 }),
      obscure: fc.integer({ min: 5000, max: 9000 }),
      clear: fc.constantFrom(..."ABCDEFGHIKLYZ".split("")),
    }),
    states: ["ordinary decoy", "rare decoy"],
    constructed: [
      {
        name: "ordinary",
        enters: ["ordinary decoy"],
        build: (p) => ({ ...p, clear: "Y" }),
      },
      {
        name: "rare",
        enters: ["rare decoy"],
        build: (p) => ({ ...p, clear: "Z" }),
      },
    ],
  },
  resolve: ({ seed, supply, obscure, clear }) => {
    const rare = family("ABCDE", supply);
    const common = family("FGHIJ", supply);
    const long = "MNOPQRST";

    const distractors = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
      .split("")
      .filter((letter) => !long.includes(letter) && letter !== clear)
      .flatMap((letter) => family(`MNO${letter}`, 18).slice(1, -1));

    const entries = ranked([
      "ABCDE",
      ...common,
      ...family(long, supply),
      ...distractors,
    ]);

    const alternatives = rare
      .slice(1)
      .map((word, i) => ({ word, rank: obscure + i }));

    return { seed, clear, entries: [...entries, ...alternatives] };
  },
  reached: ({ clear }) =>
    states({
      "ordinary decoy": !"QJXZWV".includes(clear),
      "rare decoy": "QJXZWV".includes(clear),
    }),
  model: ({ clear }) => ({ preferred: "FGHIJ", decoy: clear }),
  driver: ({ seed, entries }, observe) => {
    observe(
      "return",
      capture(() => {
        const picks = Effect.runSync(
          generateCandidates(buildIndex(entries), {
            perLevel: 2,
            reserveMultiplier: 1,
            seed,
          })
        );

        return {
          preferred: picks.find((spec) => spec.root.length === 5)?.root,
          decoy: picks.find((spec) => spec.root.length === 8)?.decoys,
        };
      })
    );
  },
  check: (_, trace, expected) =>
    differs("return", "quality", trace[0]?.value, expected) ?? pass,
  calibrations: [
    calibration("quality", "ordinary", "prefer the first root", {
      preferred: "ABCDE",
      decoy: "Y",
    }),
    calibration("quality", "rare", "introduce a false lead", {
      preferred: "FGHIJ",
      decoy: "A",
    }),
  ],
});

const solved = fc.record({
  roots: fc.shuffledSubarray(families),
  rankOffset: fc.constantFrom(0, 100_000),
  defaults: fc.boolean(),
  repeated: fc.boolean(),
  implicitBounds: fc.boolean(),
  supply: fc.integer({ min: 0, max: 18 }),
  perLevel: fc.integer({ min: 1, max: 5 }),
  reserve: fc.constantFrom(1, 1.5, 2),
  seed: fc.string({ minLength: 1, maxLength: 24, unit: "grapheme" }),
  low: fc.integer({ min: 6, max: 16 }),
  high: fc.integer({ min: 6, max: 16 }),
});

const allLevels = {
  roots: families,
  rankOffset: 0 as const,
  defaults: false,
  repeated: false,
  implicitBounds: false,
  supply: 18,
  perLevel: 2,
  reserve: 1 as const,
  low: 8,
  high: 16,
};

const collision = (picks: readonly CandidateSpecData[]) =>
  picks.some((a, i) =>
    picks.slice(i + 1).some((b) => canCollideAtRuntime(a, b))
  );

const validList = Schema.is(Schema.Array(CandidateSpec));

const hidesSingleClue = (
  trace: readonly Observation[],
  faces: ReadonlySet<string>
) => {
  const masked = trace.find((item) => item.checkpoint === "masked")?.value;

  return (
    Schema.is(Schema.Array(Schema.String))(masked) &&
    masked.some((face) => faces.has(face))
  );
};

const checkPoolCoverage = (
  trace: readonly Observation[],
  faces: ReadonlySet<string>,
  rankOffset: number,
  picks: readonly CandidateSpecData[],
  ample: boolean
) => {
  if (ample) {
    return differs(
      "levels",
      "generation",
      new Set(picks.map((spec) => spec.level)),
      new Set([1, 2, 3, 4, 5])
    );
  }

  if (faces.size === 5) {
    return differs("masked", "generation", hidesSingleClue(trace, faces), true);
  }

  return differs(
    "rare roots",
    "generation",
    rankOffset > 0 && picks.length > 0,
    false
  );
};

oracleProperty({
  id: "solver.generation",
  work: { ratio: 1 },
  owns: ["src/solver.ts", "src/schema.ts#SolveOptions"],
  law: {
    statement:
      "Every seed replays exactly; generated boards meet both schemas, use the best available answer ranks, never reuse a bag or collide, and cover all levels given independent ample pools at standard bounds. Extremely rare roots are excluded; one other answer suffices to make a hidden face discoverable.",
    authority:
      "README Pipeline 1; compiler.test.ts deterministic multi-level generation, playable decoys, uniqueness and rank bias.",
    limits:
      "Ten synthetic families; a panel of eight seeds exercises single-clue masks. No exact quality ranking. SolveOptions allows 6–7 below CandidateSpec and minima beyond preferred caps; shortage vs rejection there is unspecified.",
  },
  histories: {
    runs: 30,
    fixedSeeds: [42],
    arbitrary: solved,
    states: [
      "ample",
      "empty",
      "below floor",
      "high minimum",
      "competing bags",
      "exact supply",
      "repeated tiles",
      "default bounds",
      "implicit seed and quotas",
      "scarce hidden faces",
      "one other clue",
      "rare roots",
      "competing lengths",
    ],
    measured: ["reserve"],
    constructed: [
      {
        name: "complete",
        enters: ["ample"],
        build: (p) => ({ ...p, ...allLevels }),
      },
      {
        name: "ample pool under the default seed",
        enters: ["ample"],
        build: (p) => ({ ...p, ...allLevels, seed: "word-rally-v2" }),
      },
      {
        name: "decoy competition with playable faces",
        enters: ["ample"],
        build: (p) => ({ ...p, ...allLevels, seed: "bind" }),
      },
      {
        name: "omitted bounds",
        enters: ["default bounds"],
        build: (p) => ({ ...p, ...allLevels, implicitBounds: true }),
      },
      {
        name: "defaults",
        enters: ["implicit seed and quotas"],
        build: (p) => ({
          ...p,
          ...allLevels,
          implicitBounds: true,
          defaults: true,
        }),
      },
      {
        name: "only four faces shared by the short answers",
        enters: ["scarce hidden faces"],
        build: (p) => ({
          ...p,
          ...allLevels,
          roots: ["MNOPQRST", "TUVWXYZAB"],
          high: 8,
          repeated: true,
          seed: "sparse",
        }),
      },
      {
        name: "only the full anagram clues the final five faces",
        enters: ["one other clue"],
        build: (p) => ({ ...p, ...allLevels, roots: ["TUVWXYZAB"], supply: 6 }),
      },
      {
        name: "all root lengths far outside the frequency list",
        enters: ["rare roots"],
        build: (p) => ({ ...p, ...allLevels, rankOffset: 100_000 }),
      },
      {
        name: "repeated root faces",
        enters: ["repeated tiles"],
        build: (p) => ({ ...p, ...allLevels, repeated: true }),
      },
      {
        name: "one six-letter place per level",
        enters: ["competing lengths"],
        build: (p) => ({ ...p, ...allLevels, roots: families.slice(1, 4) }),
      },
      {
        name: "same opening",
        enters: ["competing bags"],
        build: (p) => ({
          ...p,
          ...allLevels,
          roots: ["AEILNRS", "AEILNRT"],
          perLevel: 5,
        }),
      },
      {
        name: "eight words",
        enters: ["exact supply"],
        build: (p) => ({ ...p, ...allLevels, roots: ["ABCDE"], supply: 6 }),
      },
      {
        name: "no words",
        enters: ["empty"],
        build: (p) => ({ ...p, roots: [] }),
      },
      {
        name: "seven",
        enters: ["below floor"],
        build: (p) => ({ ...p, ...allLevels, low: 6, high: 7 }),
      },
      {
        name: "thirteen",
        enters: ["high minimum"],
        build: (p) => ({ ...p, ...allLevels, low: 13 }),
      },
    ],
  },
  resolve: ({
    roots,
    rankOffset,
    defaults,
    repeated,
    implicitBounds,
    supply,
    low,
    high,
    perLevel,
    reserve,
    seed,
  }) => ({
    words: [
      ...new Set(
        roots.flatMap((w) =>
          family(repeated ? w.slice(0, -1) + w.charAt(0) : w, supply)
        )
      ),
    ],
    rankOffset,
    implicitBounds,
    defaults,
    options: {
      seed: defaults ? "word-rally-v2" : seed,
      perLevel: defaults ? 50 : perLevel,
      reserveMultiplier: defaults ? 1.5 : reserve,
      minAnswers: implicitBounds ? 8 : Math.min(low, high),
      maxAnswers: implicitBounds ? 16 : Math.max(low, high),
    },
  }),
  model: ({ words, options, rankOffset }) => {
    const pools = new Map<string, string[]>();

    for (const word of words) {
      // Spend each occurrence only once, including a repeated final face.
      if (word.length >= 5) {
        pools.set(
          word,
          words.filter((w) => {
            let remaining = word;

            for (const face of w) {
              remaining = remaining.replace(face, "");
            }

            return word.length - remaining.length === w.length;
          })
        );
      }
    }

    const ample =
      rankOffset === 0 &&
      families.every((w) => (pools.get(w)?.length ?? 0) >= 16) &&
      options.minAnswers === 8 &&
      options.maxAnswers === 16 &&
      options.perLevel === 2 &&
      options.reserveMultiplier === 1;

    const feasibleFirst =
      rankOffset === 0 &&
      options.minAnswers <= 11 &&
      options.maxAnswers >= 8 &&
      [...pools].some(
        ([w, pool]) =>
          w.length === 5 && pool.length >= Math.max(8, options.minAnswers)
      );

    // On an isolated nine-letter board the other full-length anagram
    // can be the only clue to five of its faces. They must still be in
    // contention for a mask, even alongside heavily clued faces.
    const singleClues = new Set<string>();

    if (
      rankOffset === 0 &&
      words.length === 8 &&
      options.minAnswers <= 8 &&
      options.maxAnswers >= 8
    ) {
      for (const [word, pool] of pools) {
        if (word.length === 9 && pool.length === words.length) {
          for (const face of word) {
            if (pool.filter((item) => item.includes(face)).length === 2) {
              singleClues.add(face);
            }
          }
        }
      }
    }

    return { pools, ample, feasibleFirst, singleClues };
  },
  reached: (
    { words, options, implicitBounds, defaults, rankOffset },
    _,
    { ample, singleClues }
  ) =>
    states({
      ample,
      "one other clue": singleClues.size === 5,
      "rare roots": rankOffset > 0 && words.length > 0,
      "default bounds": implicitBounds,
      "implicit seed and quotas": defaults && implicitBounds,
      "scarce hidden faces":
        options.maxAnswers === 8 && words.includes("TUVWXYZAT"),
      empty: words.length === 0,
      "competing bags": words.includes("AEILNRS") && words.includes("AEILNRT"),
      "repeated tiles": words.some((word) => new Set(word).size < word.length),
      "competing lengths":
        families.slice(1, 4).every((word) => words.includes(word)) &&
        options.perLevel === 2 &&
        options.reserveMultiplier === 1,
      "exact supply": words.length === 8 && options.minAnswers === 8,
      "below floor": options.maxAnswers < 8,
      "high minimum": options.minAnswers > 12,
      reserve: options.reserveMultiplier > 1,
    }),
  driver: (
    { words, options, implicitBounds, defaults, rankOffset },
    observe
  ) => {
    const { minAnswers, maxAnswers, ...otherOptions } = options;

    const input = defaults ? {} : otherOptions;

    const requested = implicitBounds
      ? input
      : { ...input, minAnswers, maxAnswers };

    const run = (settings: typeof requested) =>
      Effect.runSync(
        generateCandidates(
          buildIndex(words.map((word, i) => ({ word, rank: i + rankOffset }))),
          Schema.decodeSync(SolveOptions)(settings, {
            onExcessProperty: "error",
          })
        )
      );

    const first = capture(() => run(requested));
    observe("candidates", first);
    // Rebuild from the fully specified plan: a missing seed must replay
    // just as specifying the documented default would.
    observe(
      "replay",
      capture(() => run(options))
    );

    if (validList(first)) {
      observe(
        "playable",
        capture(() => first.every(playable))
      );
      observe(
        "collision",
        capture(() => collision(first))
      );

      // A panel checks eligibility, without specifying any individual draw.
      if (words.length === 8 && words.some((word) => word.length === 9)) {
        observe(
          "masked",
          capture(() =>
            Array.from({ length: 8 }, (_, i) =>
              run({ ...options, seed: String(i) })
            ).flatMap((draw) =>
              draw.flatMap((c) => c.hidden.map((index) => c.root.charAt(index)))
            )
          )
        );
      }

      // Compare the allocations with the public plan rather than repeating
      // the solver's rounding shares in the model.
      observe(
        "budget",
        capture(() =>
          defaultPlan(options.perLevel).every(({ level, quotas }) =>
            quotas.every(
              ({ length, count }) =>
                first.filter(
                  (c) => c.level === level && c.root.length === length
                ).length <= Math.ceil(count * options.reserveMultiplier)
            )
          )
        )
      );
    }
  },
  check: (
    { words, options, rankOffset },
    trace,
    { pools, ample, feasibleFirst, singleClues }
  ) => {
    const picks = trace[0]?.value;

    if (!validList(picks)) {
      return differs("candidates", "generation", picks, []) ?? pass;
    }

    const bags = picks.map((spec) => bag(spec.root));

    for (const spec of picks) {
      const pool = pools.get(spec.root) ?? [];

      const ranks = best(
        pool,
        spec.root,
        options.minAnswers,
        spec.answers.length
      );

      // A family may have several full-length anagrams. Its most
      // popular representative precedes the others in the ranked pool.
      const representative = pool.find(
        (word) => word.length === spec.root.length
      );

      // README Pipeline 1: a hidden face discoverable in another answer
      // should not be displaced by one found only in the compulsory root.
      const clues = new Set(
        spec.answers.filter((word) => word !== spec.root).join("")
      );

      const hiddenFaces = new Set(spec.hidden.map((i) => spec.rack.charAt(i)));
      const clued = [...hiddenFaces].filter((face) => clues.has(face));

      const problem =
        differs("representative", "generation", spec.root, representative) ??
        differs(
          "id",
          "generation",
          spec.id,
          `L${String(spec.level)}-${spec.root}`
        ) ??
        differs(
          "discoverable faces",
          "generation",
          clued.length,
          Math.min(clues.size, spec.hidden.length)
        ) ??
        differs("answers", "generation", spec.answers, ranks) ??
        differs(
          "cap",
          "generation",
          spec.answers.length <= options.maxAnswers,
          true
        ) ??
        differs(
          "rank",
          "generation",
          spec.rootRank,
          words.indexOf(spec.root) + rankOffset
        ) ??
        differs("supply", "generation", spec.totalSubWords, pool.length);

      if (problem) {
        return problem;
      }
    }

    return (
      checkPoolCoverage(trace, singleClues, rankOffset, picks, ample) ??
      differs(
        "available five",
        "generation",
        picks.some((spec) => spec.root.length === 5),
        feasibleFirst
      ) ??
      differs("replay", "generation", trace[1]?.value, picks) ??
      differs(
        "boards",
        "generation",
        trace.slice(2).filter((item) => item.checkpoint !== "masked"),
        [
          { checkpoint: "playable", value: true },
          { checkpoint: "collision", value: false },
          { checkpoint: "budget", value: true },
        ]
      ) ??
      differs("bags", "generation", new Set(bags).size, bags.length) ??
      pass
    );
  },
  calibrations: [
    {
      name: "empty a viable catalog",
      law: "generation",
      history: { constructed: "complete" },
      corrupt: (trace) =>
        trace.map((item) =>
          item.checkpoint === "candidates" ? { ...item, value: [] } : item
        ),
    },
  ],
});
