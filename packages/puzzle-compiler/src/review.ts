import { Array as Arr, Option, Order } from "effect";

import { sortedBag } from "#lexicon";
import { CandidateSpec, ReviewOutcome, ReviewVerdict } from "#schema";
import type {
  ApplyReviewOptionsData,
  CandidateSpecData,
  LevelPlanData,
  ReviewFileData,
  ReviewOutcomeData,
} from "#schema";
import { canCollideAtRuntime, defaultPlan, toCorePuzzle } from "#solver";

const applyTrim = (
  candidate: CandidateSpecData,
  removeWords: readonly string[],
  minAnswers: number
): Option.Option<CandidateSpecData> => {
  const removed = new Set(removeWords);

  // Invariant: Removing the root word can break full playable tile coverage.
  if (removed.has(candidate.root)) {
    return Option.none();
  }

  const nextAnswers = candidate.answers.filter((word) => !removed.has(word));

  if (nextAnswers.length < minAnswers) {
    return Option.none();
  }

  return CandidateSpec.makeOption({
    ...candidate,
    answers: nextAnswers,
  }).pipe(Option.flatMap((spec) => Option.as(toCorePuzzle(spec), spec)));
};

const partitionCandidates = (
  candidates: readonly CandidateSpecData[],
  reviewFile: ReviewFileData,
  minAnswers: number,
  strictReview: boolean
) => {
  const counts = {
    reviewedKeep: 0,
    reviewedTrim: 0,
    reviewedDrop: 0,
    trimmedInvalid: 0,
  };

  const eligibleByBucket = new Map<
    string,
    { readonly spec: CandidateSpecData; readonly reviewed: boolean }[]
  >();

  const push = (spec: CandidateSpecData, reviewed: boolean) => {
    const key = `${String(spec.level)}:${String(spec.root.length)}`;
    const list = eligibleByBucket.get(key) ?? [];
    list.push({ spec, reviewed });
    eligibleByBucket.set(key, list);
  };

  const eligible = (candidate: CandidateSpecData) =>
    candidate.answers.length >= minAnswers &&
    Option.isSome(toCorePuzzle(candidate));

  const recordCandidate = (candidate: CandidateSpecData) => {
    const verdict = reviewFile.verdicts[candidate.id];

    if (!verdict) {
      if (!strictReview && eligible(candidate)) {
        push(candidate, false);
      }

      return;
    }

    ReviewVerdict.match(verdict, {
      drop: () => {
        counts.reviewedDrop += 1;
      },
      keep: () => {
        if (eligible(candidate)) {
          counts.reviewedKeep += 1;
          push(candidate, true);
        }
      },
      trim: ({ removeWords }) => {
        const trimmed = applyTrim(candidate, removeWords, minAnswers);

        if (Option.isSome(trimmed)) {
          counts.reviewedTrim += 1;
          push(trimmed.value, true);
        } else {
          counts.trimmedInvalid += 1;
        }
      },
    });
  };

  for (const candidate of candidates) {
    recordCandidate(candidate);
  }

  return {
    eligibleByBucket,
    ...counts,
  };
};

const orderWithLeadDeck = (
  plan: readonly LevelPlanData[],
  pickedByLevel: ReadonlyMap<number, readonly CandidateSpecData[]>
): readonly CandidateSpecData[] => {
  // Compat: Keep indices 0..4 as a 1..5 deck starting with a 6-letter Level 1 rack.
  const lead: CandidateSpecData[] = [];
  const rest: CandidateSpecData[] = [];

  for (const levelPlan of plan) {
    const levelItems = pickedByLevel.get(levelPlan.level);
    const items = levelItems ? [...levelItems] : [];

    const leadIndex =
      levelPlan.level === 1
        ? items.findIndex((item) => item.rack.length === 6)
        : 0;

    const chosenIndex = Math.max(leadIndex, 0);
    const [first] = items.splice(chosenIndex, 1);

    if (first) {
      lead.push(first);
    }

    rest.push(...items);
  }

  return [...lead, ...rest];
};

export const applyReview = (
  candidates: readonly CandidateSpecData[],
  reviewFile: ReviewFileData,
  options: ApplyReviewOptionsData = {}
): ReviewOutcomeData => {
  const perLevel = options.perLevel ?? 50;
  const minAnswers = options.minAnswers ?? 8;
  const strictReview = options.strictReview ?? false;
  const plan: readonly LevelPlanData[] = defaultPlan(perLevel);

  const {
    eligibleByBucket,
    reviewedKeep,
    reviewedTrim,
    reviewedDrop,
    trimmedInvalid,
  } = partitionCandidates(candidates, reviewFile, minAnswers, strictReview);

  const usedBags = new Set<string>();
  const pickedByLevel = new Map<number, CandidateSpecData[]>();
  const shortfalls: string[] = [];
  let unreviewedUsed = 0;

  for (const levelPlan of plan) {
    const levelPicks: CandidateSpecData[] = [];
    pickedByLevel.set(levelPlan.level, levelPicks);

    for (const quota of levelPlan.quotas) {
      const key = `${String(levelPlan.level)}:${String(quota.length)}`;

      const pool = Arr.sortWith(
        eligibleByBucket.get(key) ?? [],
        (item) => (item.reviewed ? 0 : 1),
        Order.Number
      );

      let taken = 0;

      for (const item of pool) {
        if (taken >= quota.count) {
          break;
        }

        const bag = sortedBag(item.spec.root);

        if (
          usedBags.has(bag) ||
          levelPicks.some((existing) =>
            canCollideAtRuntime(existing, item.spec)
          )
        ) {
          continue;
        }

        usedBags.add(bag);
        levelPicks.push(item.spec);
        taken += 1;

        if (!item.reviewed) {
          unreviewedUsed += 1;
        }
      }

      if (taken < quota.count) {
        shortfalls.push(
          `Level ${String(levelPlan.level)} length ${String(quota.length)}: got ${String(taken)} of ${String(quota.count)}`
        );
      }
    }
  }

  return ReviewOutcome.make({
    selected: [...orderWithLeadDeck(plan, pickedByLevel)],
    stats: {
      reviewedKeep,
      reviewedTrim,
      reviewedDrop,
      unreviewedUsed,
      trimmedInvalid,
      shortfalls,
    },
  });
};

export const formatReviewPrompt = (
  candidates: readonly CandidateSpecData[],
  batchNumber: number,
  totalBatches: number
): string => {
  const header = [
    `# Word Rally Puzzle Quality Review — Batch ${String(batchNumber)} / ${String(totalBatches)}`,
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
  ];

  const rows = candidates.map(
    (c) =>
      `- \`${c.id}\` | Lv ${String(c.level)} | root **${c.root}** (${String(c.root.length)}) | decoys: \`${c.decoys || "none"}\` | answers (${String(c.answers.length)}): ${c.answers.join(" ")}`
  );

  return [...header, ...rows, ""].join("\n");
};

export const chunkCandidates = (
  candidates: readonly CandidateSpecData[],
  batchSize = 40
): readonly (readonly CandidateSpecData[])[] =>
  Arr.chunksOf(candidates, Math.max(1, batchSize));
