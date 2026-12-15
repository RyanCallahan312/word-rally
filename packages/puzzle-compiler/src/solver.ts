import { difficulty, make } from "@word-rally/core/puzzle";
import type { PuzzleData } from "@word-rally/core/puzzle";
import { target } from "@word-rally/core/scoring";
import {
  Array as Arr,
  Effect,
  Function as Fn,
  Number as Num,
  Option,
  Order,
  Random,
  pipe,
} from "effect";

import { findSubWords, letterCounts } from "#lexicon";
import type { IndexedWord, LexiconIndex } from "#lexicon";
import { CandidateSpec } from "#schema";
import type {
  CandidateSpecData,
  LevelPlanData,
  SolveOptionsData,
} from "#schema";

const alphabet = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];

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

const targetAnswerCap = (level: number, maxAnswers: number): number => {
  const caps = [11, 12, 13, 14, 15];
  const preferred = caps[level - 1] ?? 12;

  return Math.min(maxAnswers, preferred);
};

const decoyCountFor = (level: number, rootLength: number): number =>
  Option.match(difficulty(level), {
    onNone: () => 0,
    onSome: (rule) =>
      Num.clamp({ minimum: rule.minDecoys, maximum: rule.maxDecoys })(
        rule.maxSize - rootLength
      ),
  });

export const visibleSignature = (
  rack: string,
  hidden: readonly number[]
): string => {
  const masked = [...rack].map((face, i) => (hidden.includes(i) ? "?" : face));

  return pipe(masked, Arr.sortWith(Fn.identity, Order.String), Arr.join(""));
};

const multisetDiff = (a: Uint8Array, b: Uint8Array): number => {
  let diff = 0;

  for (let i = 0; i < 26; i += 1) {
    const countA = a[i] ?? 0;
    const countB = b[i] ?? 0;

    if (countA > countB) {
      diff += countA - countB;
    }
  }

  return diff;
};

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
    a.rack.length !== b.rack.length ||
    a.answers.length !== b.answers.length
  ) {
    return false;
  }

  for (const [index, answer] of a.answers.entries()) {
    if (answer.length !== b.answers[index]?.length) {
      return false;
    }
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
  const diffAB = multisetDiff(countsA, countsB);
  const diffBA = multisetDiff(countsB, countsA);
  const { hidden } = rule.value;

  return (
    diffAB <= hidden + b.decoys.length && diffBA <= hidden + a.decoys.length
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

const countExtraWords = (
  rootCounts: Uint8Array,
  maxLength: number,
  code: number,
  index: LexiconIndex
): number => {
  const extended = new Uint8Array(rootCounts);
  extended[code] = (extended[code] ?? 0) + 1;

  let extraWords = 0;

  for (const entry of index.entries) {
    if (entry.length > maxLength || (entry.counts[code] ?? 0) === 0) {
      continue;
    }

    let fits = true;

    for (const c of entry.unique) {
      if ((entry.counts[c] ?? 0) > (extended[c] ?? 0)) {
        fits = false;
        break;
      }
    }

    if (fits) {
      extraWords += 1;
    }
  }

  return extraWords;
};

const pickDecoys = Effect.fnUntraced(function* pickDecoys(
  root: string,
  count: number,
  index: LexiconIndex
) {
  if (count <= 0) {
    return "";
  }

  const rootSet = new Set(root);
  const rootCounts = letterCounts(root);
  const candidates: { readonly letter: string; readonly score: number }[] = [];

  for (const letter of alphabet) {
    if (rootSet.has(letter)) {
      continue;
    }

    const code = (letter.codePointAt(0) ?? 65) - 65;

    const extraWords = countExtraWords(
      rootCounts,
      root.length + 1,
      code,
      index
    );

    const rarePenalty = "QJXZWV".includes(letter) ? 4 : 0;
    const jitter = (yield* Random.next) * 6;

    candidates.push({
      letter,
      score: extraWords + rarePenalty + jitter,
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
  rack: string,
  decoys: string,
  count: number,
  answers: readonly string[]
) {
  if (count <= 0) {
    return Arr.empty<number>();
  }

  const decoySet = new Set(decoys);

  const playable: {
    readonly face: string;
    readonly index: number;
    readonly score: number;
  }[] = [];

  for (const [index, face] of [...rack].entries()) {
    if (decoySet.has(face)) {
      continue;
    }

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

      const subWords = findSubWords(entry.word, index);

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
    (entry) => entry.word === spec.root || !removedWords?.has(entry.word)
  );

  const answers = selectAnswers(rootEntry, subWords, 8, spec.answers.length);

  if (Option.isNone(answers)) {
    return spec;
  }

  const next = CandidateSpec.makeOption({
    ...spec,
    answers: [...answers.value],
    totalSubWords: Math.max(spec.totalSubWords, subWords.length),
  }).pipe(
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

  const next =
    extras.length > 0
      ? {
          ...spec,
          extras: [...extras],
          totalSubWords: spec.answers.length + extras.length,
        }
      : {
          ...spec,
          totalSubWords: Math.max(spec.totalSubWords, spec.answers.length),
        };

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
  cap: number,
  minAnswers: number,
  item: {
    readonly entry: IndexedWord;
    readonly subWords: readonly IndexedWord[];
  },
  index: LexiconIndex
) {
  const answers = selectAnswers(item.entry, item.subWords, minAnswers, cap);

  if (Option.isNone(answers)) {
    return Option.none<CandidateSpecData>();
  }

  const decoyCount = decoyCountFor(level, item.entry.length);
  const decoys = yield* pickDecoys(item.entry.word, decoyCount, index);

  if (decoys.length !== decoyCount) {
    return Option.none<CandidateSpecData>();
  }

  const rack = `${item.entry.word}${decoys}`;
  const hidden = yield* pickHidden(rack, decoys, hiddenCount, answers.value);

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
  const poolsByLength = buildScoredPools(index, minAnswers, maxAnswers);
  const usedBags = new Set<string>();
  const candidatesByLevel = new Map<number, CandidateSpecData[]>();
  const candidates: CandidateSpecData[] = [];

  for (const levelPlan of plan) {
    const rule = difficulty(levelPlan.level);

    if (Option.isNone(rule)) {
      continue;
    }

    const levelList = candidatesByLevel.get(levelPlan.level) ?? [];
    candidatesByLevel.set(levelPlan.level, levelList);
    const cap = targetAnswerCap(levelPlan.level, maxAnswers);

    for (const quota of levelPlan.quotas) {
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
          rule.value.hidden,
          cap,
          minAnswers,
          item,
          index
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
