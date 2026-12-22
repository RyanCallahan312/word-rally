import { difficulty, make } from "@word-rally/core/puzzle";
import type { PuzzleData } from "@word-rally/core/puzzle";
import { target } from "@word-rally/core/scoring";
import {
  Array as Arr,
  Effect,
  Function as Fn,
  Option,
  Order,
  Random,
  pipe,
} from "effect";

import { findSubWords, letterCounts, sortedBag } from "#lexicon";
import type { IndexedWord, LexiconIndex } from "#lexicon";
import { CandidateSpec } from "#schema";
import type {
  CandidateSpecData,
  LevelPlanData,
  SolveOptionsData,
} from "#schema";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");

export const defaultPlan = (perLevel = 50): readonly LevelPlanData[] => {
  const l1Five = Math.max(1, Math.round(perLevel * 0.16));
  const l1Six = perLevel - l1Five;

  const l2Six = Math.round(perLevel * 0.48);
  const l2Seven = perLevel - l2Six;

  const l3Six = Math.round(perLevel * 0.44);
  const l3Seven = perLevel - l3Six;

  const l4Seven = Math.round(perLevel * 0.4);
  const l4Eight = perLevel - l4Seven;

  const l5Nine = Math.max(1, Math.round(perLevel * 0.2));
  const l5Seven = Math.round(perLevel * 0.3);
  const l5Eight = perLevel - l5Nine - l5Seven;

  return [
    {
      level: 1,
      quotas: [
        { length: 5, count: l1Five },
        { length: 6, count: l1Six },
      ],
    },
    {
      level: 2,
      quotas: [
        { length: 6, count: l2Six },
        { length: 7, count: l2Seven },
      ],
    },
    {
      level: 3,
      quotas: [
        { length: 6, count: l3Six },
        { length: 7, count: l3Seven },
      ],
    },
    {
      level: 4,
      quotas: [
        { length: 7, count: l4Seven },
        { length: 8, count: l4Eight },
      ],
    },
    {
      level: 5,
      quotas: [
        { length: 7, count: l5Seven },
        { length: 8, count: l5Eight },
        { length: 9, count: l5Nine },
      ],
    },
  ];
};

export const visibleSignature = (
  rack: string,
  hidden: readonly number[]
): string => {
  const masked = rack
    .split("")
    .map((face, i) => (hidden.includes(i) ? "?" : face));

  return pipe(masked, Arr.sortWith(Fn.identity, Order.String), Arr.join(""));
};

/**
 * The deal hides at most one copy per surplus face. Only a face absent
 * from the other root can also be matched by a single decoy there.
 */
const surplus = (a: Uint8Array, b: Uint8Array) => {
  let tiles = 0;
  let faces = 0;
  let exclusive = 0;
  let matched = 0;

  for (const [i, copies] of a.entries()) {
    const other = b[i] ?? 0;

    if (copies > other) {
      const difference = copies - other;
      const absent = Number(other === 0);

      if (difference > 1 + absent) {
        return null;
      }

      tiles += difference;
      faces += 1;
      exclusive += absent;
    } else if (copies > 0 && copies === other) {
      matched += 1;
    }
  }

  return { tiles, faces, exclusive, matched };
};

const slotLengths = (answers: readonly string[]) =>
  Arr.sortWith(
    answers.map((answer) => answer.length),
    Fn.identity,
    Order.Number
  ).join(",");

/**
 * Checks whether two same-level puzzles can ever produce an indistinguishable
 * initial host board after runtime hidden-tile and decoy randomization.
 */
export const canCollideAtRuntime = (
  a: CandidateSpecData,
  b: CandidateSpecData
): boolean => {
  if (
    a.level !== b.level ||
    a.root.length !== b.root.length ||
    slotLengths(a.answers) !== slotLengths(b.answers)
  ) {
    return false;
  }

  const rule = difficulty(a.level);

  if (Option.isNone(rule)) {
    return false;
  }

  const goalA = target(a.answers, rule.value.percent);
  const goalB = target(b.answers, rule.value.percent);

  if (goalA !== goalB) {
    return false;
  }

  const countsA = letterCounts(a.root);
  const countsB = letterCounts(b.root);
  const left = surplus(countsA, countsB);
  const right = surplus(countsB, countsA);

  if (!left || !right) {
    return false;
  }

  /**
   * Equal root sizes imply equal surplus totals. Hide as many surplus
   * faces as both sides allow; spare masks must hide the same matched
   * faces. Each remaining surplus needs a distinct opposite decoy.
   */
  const { hidden } = rule.value;
  const masks = Math.min(hidden, left.faces, right.faces);
  const swaps = left.tiles - masks;

  return (
    hidden - masks <= left.matched &&
    swaps <= Math.min(a.decoys.length, left.exclusive, right.exclusive)
  );
};

const byRankOrder = Order.mapInput(
  Order.Number,
  (entry: IndexedWord) => entry.rank
);

const byLengthThenRankOrder = Order.combine(
  Order.mapInput(Order.Number, (entry: IndexedWord) => entry.length),
  byRankOrder
);

const byLengthThenWordOrder = Order.combine(
  Order.mapInput(Order.Number, (entry: IndexedWord) => entry.length),
  Order.mapInput(Order.String, (entry: IndexedWord) => entry.word)
);

export const selectAnswers = (
  root: IndexedWord,
  subWords: readonly IndexedWord[],
  minAnswers: number,
  maxAnswers: number
): Option.Option<readonly string[]> => {
  if (subWords.length < minAnswers) {
    return Option.none();
  }

  // Why: Rank-first selection fills the visible board with the most recognizable everyday words.
  const others = pipe(
    subWords,
    Arr.filter((entry) => entry.word !== root.word),
    Arr.sortBy(byRankOrder),
    Arr.take(Math.max(0, maxAnswers - 1))
  );

  const chosen = [root, ...others];

  if (chosen.length < minAnswers) {
    return Option.none();
  }

  return Option.some(
    pipe(
      chosen,
      Arr.sortBy(byLengthThenRankOrder),
      Arr.map((entry) => entry.word)
    )
  );
};

/**
 * Generation looks up thousands of racks in the same dictionary. A rack
 * has at most nine tiles, so it has at most 512 sub-bags. Skip duplicate
 * choices of the same face at each depth, retaining all its anagrams.
 */
const makeBagLookup = (index: LexiconIndex) => {
  const groups = Arr.groupBy(index.entries, (entry) => entry.bag);

  return (bag: string) => {
    const matches: IndexedWord[] = [];

    const visit = (prefix: string, offset: number) => {
      const words = groups[prefix];

      if (words) {
        matches.push(...words);
      }

      for (let i = offset; i < bag.length; i += 1) {
        if (i === offset || bag[i] !== bag[i - 1]) {
          visit(prefix + bag.charAt(i), i + 1);
        }
      }
    };

    visit("", 0);

    return matches;
  };
};

const pickDecoys = Effect.fnUntraced(function* pickDecoys(
  root: string,
  count: number,
  lookup: ReturnType<typeof makeBagLookup>
) {
  if (count <= 0) {
    return "";
  }

  const candidates: { readonly letter: string; readonly score: number }[] = [];

  for (const letter of alphabet) {
    if (root.includes(letter)) {
      continue;
    }

    // Why: All decoys share the same base words, so comparing extended totals ranks only the new words.
    const extendedWords = lookup(sortedBag(root + letter)).length;
    const rarePenalty = "QJXZWV".includes(letter) ? 4 : 0;
    const jitter = (yield* Random.next) * 6;

    candidates.push({
      letter,
      score: extendedWords + rarePenalty + jitter,
    });
  }

  return pipe(
    candidates,
    Arr.sortWith((item) => item.score, Order.Number),
    Arr.take(count),
    Arr.map((item) => item.letter),
    Arr.join("")
  );
});

const pickHidden = Effect.fnUntraced(function* pickHidden(
  root: string,
  count: number,
  answers: readonly string[]
) {
  if (count <= 0) {
    return Arr.empty<number>();
  }

  const playable: {
    readonly face: string;
    readonly index: number;
    readonly score: number;
  }[] = [];

  for (const [index, face] of root.split("").entries()) {
    const occurrences = answers.filter((word) => word.includes(face)).length;
    const jitter = (yield* Random.next) * 3;

    playable.push({
      face,
      index,
      score: (occurrences >= 2 ? 0 : 10) + jitter,
    });
  }

  const ordered = Arr.sortWith(playable, (item) => item.score, Order.Number);
  const distinct = Arr.dedupeWith(ordered, (a, b) => a.face === b.face);

  return pipe(
    Arr.appendAll(distinct, ordered),
    Arr.dedupeWith((a, b) => a.index === b.index),
    Arr.take(count),
    Arr.map((item) => item.index),
    Arr.sortWith(Fn.identity, Order.Number)
  );
});

const maxRootRankForLength = (length: number): number => {
  if (length <= 5) {
    return 14_000;
  }

  if (length <= 7) {
    return 9500;
  }

  return 13_500;
};

const scoreRoot = (
  entry: IndexedWord,
  subWords: readonly IndexedWord[],
  minAnswers: number,
  maxAnswers: number
): number => {
  const sample = subWords.slice(0, maxAnswers);

  const meanRank =
    sample.reduce((sum, item) => sum + item.rank, 0) /
    Math.max(1, sample.length);

  const pluralPenalty =
    entry.word.endsWith("S") && !entry.word.endsWith("SS") ? 900 : 0;

  const ingPenalty = entry.word.endsWith("ING") ? 350 : 0;
  const edPenalty = entry.word.endsWith("ED") ? 550 : 0;

  const bloatPenalty = subWords.length > 45 ? (subWords.length - 45) * 28 : 0;

  const scarcePenalty = subWords.length < minAnswers + 2 ? 400 : 0;

  return (
    entry.rank * 1.1 +
    meanRank * 0.9 +
    pluralPenalty +
    ingPenalty +
    edPenalty +
    bloatPenalty +
    scarcePenalty
  );
};

const buildScoredPools = (
  index: LexiconIndex,
  lookup: ReturnType<typeof makeBagLookup>,
  minAnswers: number,
  maxAnswers: number
) => {
  const poolsByLength = new Map<
    number,
    readonly {
      readonly entry: IndexedWord;
      readonly subWords: readonly IndexedWord[];
      readonly quality: number;
    }[]
  >();

  for (const length of [5, 6, 7, 8, 9]) {
    const wordsOfLength = index.byLength.get(length) ?? [];
    const maxRank = maxRootRankForLength(length);

    const bestByBag = new Map<
      string,
      {
        readonly entry: IndexedWord;
        readonly subWords: readonly IndexedWord[];
        readonly quality: number;
      }
    >();

    for (const entry of wordsOfLength) {
      if (entry.rank > maxRank || bestByBag.has(entry.bag)) {
        continue;
      }

      const subWords = pipe(lookup(entry.bag), Arr.sortBy(byRankOrder));

      if (subWords.length < minAnswers) {
        continue;
      }

      const quality = scoreRoot(entry, subWords, minAnswers, maxAnswers);
      bestByBag.set(entry.bag, { entry, subWords, quality });
    }

    poolsByLength.set(
      length,
      Arr.sortWith(
        [...bestByBag.values()],
        (item) => item.quality,
        Order.Number
      )
    );
  }

  return poolsByLength;
};

export const popularizeAnswers = (
  spec: CandidateSpecData,
  rootIndex: LexiconIndex,
  removedWords?: ReadonlySet<string>
): CandidateSpecData => {
  const rootEntry = rootIndex.byWord.get(spec.root);

  if (!rootEntry) {
    return spec;
  }

  const subWords = findSubWords(spec.root, rootIndex).filter(
    (entry) =>
      entry.word === spec.root || removedWords?.has(entry.word) !== true
  );

  const answers = selectAnswers(rootEntry, subWords, 8, spec.answers.length);

  if (Option.isNone(answers)) {
    return spec;
  }

  const { extras = [], ...board } = spec;
  const remaining = extras.filter((word) => !answers.value.includes(word));

  const updated = {
    ...board,
    answers: answers.value,
    totalSubWords: Math.max(spec.totalSubWords, subWords.length),
  };

  const next = CandidateSpec.makeOption(
    remaining.length > 0 ? { ...updated, extras: remaining } : updated
  ).pipe(
    Option.flatMap((candidate) => Option.as(toCorePuzzle(candidate), candidate))
  );

  return Option.getOrElse(next, () => spec);
};

export const attachExtras = (
  spec: CandidateSpecData,
  answerIndex: LexiconIndex
): Option.Option<CandidateSpecData> => {
  const boardWords = new Set(spec.answers);

  const extras = pipe(
    findSubWords(spec.root, answerIndex),
    Arr.filter((entry) => !boardWords.has(entry.word)),
    Arr.sortBy(byLengthThenWordOrder),
    Arr.map((entry) => entry.word)
  );

  const { extras: previous, ...board } = spec;

  const totalSubWords = spec.answers.length + extras.length;

  const next =
    extras.length > 0
      ? { ...board, extras, totalSubWords }
      : { ...board, totalSubWords };

  return CandidateSpec.makeOption(next).pipe(
    Option.flatMap((candidate) => Option.as(toCorePuzzle(candidate), candidate))
  );
};

export const toCorePuzzle = (
  spec: CandidateSpecData
): Option.Option<PuzzleData> =>
  Option.liftThrowable(() =>
    make(
      spec.level,
      spec.rack,
      spec.decoys,
      spec.hidden,
      spec.answers.join(" "),
      spec.extras?.join(" ")
    )
  )();

const assembleCandidate = Effect.fnUntraced(function* assembleCandidate(
  level: number,
  hiddenCount: number,
  decoyCount: number,
  cap: number,
  minAnswers: number,
  item: {
    readonly entry: IndexedWord;
    readonly subWords: readonly IndexedWord[];
  },
  lookup: ReturnType<typeof makeBagLookup>
) {
  const answers = selectAnswers(item.entry, item.subWords, minAnswers, cap);

  if (Option.isNone(answers)) {
    return Option.none<CandidateSpecData>();
  }

  const decoys = yield* pickDecoys(item.entry.word, decoyCount, lookup);

  const rack = `${item.entry.word}${decoys}`;
  const hidden = yield* pickHidden(item.entry.word, hiddenCount, answers.value);

  return CandidateSpec.makeOption({
    id: `L${String(level)}-${item.entry.word}`,
    level,
    root: item.entry.word,
    rack,
    decoys,
    hidden: [...hidden],
    answers: [...answers.value],
    totalSubWords: item.subWords.length,
    rootRank: item.entry.rank,
  }).pipe(Option.flatMap((spec) => Option.as(toCorePuzzle(spec), spec)));
});

const generateCandidatesWithRandom = Effect.fn(
  "PuzzleCompiler.generateCandidates"
)(function* generateCandidatesWithRandom(
  index: LexiconIndex,
  options: SolveOptionsData
) {
  const perLevel = options.perLevel ?? 50;
  const reserveMultiplier = options.reserveMultiplier ?? 1.5;
  const minAnswers = options.minAnswers ?? 8;
  const maxAnswers = options.maxAnswers ?? 16;
  const plan = defaultPlan(perLevel);
  const lookup = makeBagLookup(index);
  const poolsByLength = buildScoredPools(index, lookup, minAnswers, maxAnswers);
  const usedBags = new Set<string>();
  const candidates: CandidateSpecData[] = [];

  for (const levelPlan of plan) {
    const rule = Option.getOrThrow(difficulty(levelPlan.level));
    const levelList: CandidateSpecData[] = [];
    const cap = Math.min(10 + levelPlan.level, maxAnswers);

    for (const quota of levelPlan.quotas) {
      // Invariant: Every planned root already leaves room for the required decoys.
      const decoyCount = Math.min(rule.maxDecoys, rule.maxSize - quota.length);

      const targetCount = Math.ceil(quota.count * reserveMultiplier);
      const pool = poolsByLength.get(quota.length) ?? [];
      let added = 0;

      for (const item of pool) {
        if (added >= targetCount) {
          break;
        }

        if (usedBags.has(item.entry.bag)) {
          continue;
        }

        const spec = yield* assembleCandidate(
          levelPlan.level,
          rule.hidden,
          decoyCount,
          cap,
          minAnswers,
          item,
          lookup
        );

        if (Option.isNone(spec)) {
          continue;
        }

        if (
          levelList.some((existing) =>
            canCollideAtRuntime(existing, spec.value)
          )
        ) {
          continue;
        }

        usedBags.add(item.entry.bag);
        levelList.push(spec.value);
        candidates.push(spec.value);
        added += 1;
      }
    }
  }

  return candidates;
});

export const generateCandidates = (
  index: LexiconIndex,
  options: SolveOptionsData = {}
): Effect.Effect<readonly CandidateSpecData[]> =>
  generateCandidatesWithRandom(index, options).pipe(
    Random.withSeed(options.seed ?? "word-rally-v2")
  );
