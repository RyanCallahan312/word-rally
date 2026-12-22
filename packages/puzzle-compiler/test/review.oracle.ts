/**
 * This oracle owns the selected puzzles, accounting and lead deck returned by
 * applyReview, the batches returned by chunkCandidates and the Markdown
 * returned by formatReviewPrompt in src/review.ts.
 *
 * ```ts
 * applyReview(pool, reviews, {minAnswers: 9})
 *   // → stable reviewed-first quota fills with counts and shortfalls
 *   // → only puzzles with nine or more answers
 *   // → levels 1..5 in front, six-letter L1 first when available
 * chunkCandidates(pool, 4) // → consecutive fours and any remainder
 * formatReviewPrompt(pool, 2, 5) // → batch 2 / 5 rubric and one row per input
 * ```
 *
 * Why can two keeps yield only one pick even with room for both?
 * A quota is a ceiling, not permission to repeat a bag or give players
 * indistinguishable boards. Verdict counts describe the pool; only the
 * unreviewed count describes picks. The lead deck moves picks, never adds them.
 *
 * For every pool, README Pipeline steps 1 and 3 and compiler.test.ts's
 * applyReview contract require valid keeps and surviving trims before
 * reserves in each bucket, stable within priority, filling free slots
 * without repeating bags or colliding within a level; strict mode bars reserves.
 * For every verdict path, ApplyReviewOptions.minAnswers sets the selection
 * floor above the README's unconditional eight, even without a trim.
 * For every selection the compatibility deck in compiler.test.ts permutes
 * those picks with levels 1 through 5 in front, skipping empty levels and
 * preferring a six-letter L1. No other output order is required.
 * For every integer batch size, batches preserve input order and fill to
 * capacity (default 40, minimum one); for every batch the prompt preserves
 * the exact rubric and candidate fields specified by compiler.test.ts.
 *
 * A ranked manifest spends a supplied budget; comparing full picks by id
 * catches substitutions even when the deficit is right. Shifted alphabets
 * make bag overlap controllable. Separate checks read the prefix and the
 * answer counts. Batch offsets and a Markdown template predict the exports.
 *
 * Quota derivation belongs to the solver; only representative budgets are
 * exercised. Synthetic roots have distinct letters and ids are unique.
 * Trims name present words because absent-word credit is unspecified.
 * Cross-level contention has no specified winner; either may fill the slot.
 * No lexicon quality or CLI file handling is judged.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { GeneratedHistories } from "@tanstack/oracles";
import { Result, Schema } from "effect";
import * as fc from "fast-check";

import {
  applyReview,
  chunkCandidates,
  formatReviewPrompt,
} from "../src/review.ts";
import { ApplyReviewOptions } from "../src/schema.ts";
import type { CandidateSpecData, ReviewVerdictData } from "../src/schema.ts";

const budget = { runs: 100, fixedSeeds: [1512] };

const authority =
  "README Pipeline steps 1–3; compiler.test.ts applyReview priority, collisions, lead deck, shortfalls and prompt examples";

const limits =
  "Up to 24 synthetic candidates, budgets 2/5/50; distinct-letter roots, present-word trims. Shared L1/L2 bag winner unspecified.";

// Record synchronous errors as data so they cannot masquerade as setup failures.
type Draw<A> = A extends fc.Arbitrary<infer T> ? T : never;

const record = <T>(
  observe: (key: string, value: T | { error: string }) => void,
  read: () => T
) => {
  let result: T | { error: string };

  try {
    result = read();
  } catch (error) {
    result = { error: String(error) };
  }

  observe("return", result);
};

// Columns are solver buckets. Budgets are fixtures, not a second rounding algorithm.
const buckets = [
  [1, 5],
  [1, 6],
  [2, 6],
  [2, 7],
  [3, 6],
  [3, 7],
  [4, 7],
  [4, 8],
  [5, 7],
  [5, 8],
  [5, 9],
] as const;

const budgets = {
  2: [1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1],
  5: [1, 4, 2, 3, 2, 3, 2, 3, 2, 2, 1],
  50: [8, 42, 24, 26, 22, 28, 20, 30, 15, 25, 10],
};

const row = fc.record({
  bucket: fc.integer({ min: 0, max: 10 }),
  shift: fc.integer({ min: 0, max: 4 }),
  reverse: fc.boolean(),
  count: fc.integer({ min: 8, max: 16 }),
  action: fc.constantFrom("keep", "reserve", "drop", "trim", "root"),
  invalid: fc.boolean(),
});

type Row = Draw<typeof row>;

const item = (
  bucket: number,
  action: Row["action"] = "keep",
  shift = 0,
  count = 9
): Row => ({ bucket, action, shift, count, reverse: false, invalid: false });

const pool = fc.record({
  rows: fc.array(row, { maxLength: 24 }),
  rotation: fc.integer({ min: 0, max: 25 }),
  perLevel: fc.constantFrom(2, 5, 50, undefined),
  strict: fc.constantFrom(true, false, undefined),
  shared: fc.boolean(),
});

type Pool = Draw<typeof pool>;

// Permutations of four distinct playable letters supply 24 answers.
// A foreign answer keeps CandidateSpec legal but violates core rack coverage.
const alphabet = "AEILNORSTUDGBCMPFHVWYKJXQZ".repeat(3);

const candidate = (
  r: Row,
  index: number,
  rotation: number,
  shared = false
): CandidateSpecData => {
  const [level, length] = buckets[r.bucket] ?? buckets[0];
  const start = rotation + (shared ? 0 : 5 * level) + r.shift;
  const letters = alphabet.slice(start, start + length);
  const root = r.reverse ? letters.split("").toReversed().join("") : letters;

  const decoys = alphabet.slice(
    start + length,
    start + length + (level === 5 ? 9 - length : Number(level >= 3))
  );

  const answers = Array.from({ length: r.count - 1 }, (_, n) => {
    const available = root.split("").slice(0, 4);

    return [6, 2, 1, 1]
      .map((divisor) =>
        available.splice(Math.floor(n / divisor) % available.length, 1).join("")
      )
      .join("");
  });

  if (r.invalid) {
    answers[1] = "ZZZZ";
  }

  return {
    id: `candidate-${String(index)}`,
    level,
    root,
    rack: root + decoys,
    decoys,
    hidden: [0, 1].slice(0, Number(level >= 2) + Number(level >= 4)),
    answers: [...answers, root],
    totalSubWords: r.count,
    rootRank: index,
  };
};

const resolve = (p: Pool) => {
  const rows = p.shared
    ? [item(1, "reserve"), { ...item(2), reverse: true }]
    : p.rows;

  const candidates = rows.map((r, i) => candidate(r, i, p.rotation, p.shared));
  const verdicts: Record<string, ReviewVerdictData> = {};

  for (const [i, c] of candidates.entries()) {
    const action = rows[i]?.action;

    if (action === "keep" || action === "drop") {
      verdicts[c.id] = { status: action };
    }

    if (action === "root" || action === "trim") {
      verdicts[c.id] = {
        status: "trim",
        removeWords: [action === "root" ? c.root : (c.answers[0] ?? c.root)],
      };
    }
  }

  interface Options {
    perLevel?: 2 | 5 | 50;
    strictReview?: boolean;
  }

  const options: Options = {};

  if (p.perLevel !== undefined) {
    options.perLevel = p.perLevel;
  }

  if (p.strict !== undefined) {
    options.strictReview = p.strict;
  }

  return {
    candidates,
    review: { version: 1 as const, verdicts },
    options,
    shared: p.shared,
  };
};

type Plan = ReturnType<typeof resolve>;

const bag = (c: CandidateSpecData) => c.root.split("").toSorted().join("");

// Equal length vectors can still cost different points. Calculate the
// percentage target from the public tile values before comparing overlap.
const goal = (c: CandidateSpecData) => {
  const points = "AEILNORSTUDGBCMPFHVWYKJXQZ".split("");

  const scores = [
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 4, 5, 8, 8, 10,
    10,
  ];

  return Math.ceil(
    (c.answers
      .join("")
      .split("")
      .reduce((sum, ch) => sum + (scores[points.indexOf(ch)] ?? 0), 0) *
      (30 + 5 * c.level)) /
      100
  );
};

const conflicts = (a: CandidateSpecData, b: CandidateSpecData) => {
  const overlap = a.root
    .split("")
    .filter((letter) => b.root.includes(letter)).length;

  return (
    bag(a) === bag(b) ||
    (a.level === b.level &&
      a.rack.length === b.rack.length &&
      goal(a) === goal(b) &&
      a.answers.map((w) => w.length).join(",") ===
        b.answers.map((w) => w.length).join(",") &&
      overlap >= a.root.length - a.hidden.length - b.decoys.length &&
      overlap >= b.root.length - b.hidden.length - a.decoys.length)
  );
};

const byId = (a: { readonly id: string }, b: { readonly id: string }) =>
  a.id.localeCompare(b.id);

const deficits = (remaining: number[], budgetRow: number[]) => {
  const shortfalls: string[] = [];

  for (const [i, [level, length]] of buckets.entries()) {
    const deficit = remaining[i] ?? 0;
    const quota = budgetRow[i] ?? 0;

    if (deficit > 0) {
      shortfalls.push(
        `Level ${String(level)} length ${String(length)}: got ${String(quota - deficit)} of ${String(quota)}`
      );
    }
  }

  return shortfalls;
};

const allocation = ({ candidates, review, options }: Plan, reverse = false) => {
  const stats = {
    reviewedKeep: 0,
    reviewedDrop: 0,
    reviewedTrim: 0,
    trimmedInvalid: 0,
    unreviewedUsed: 0,
    shortfalls: new Array<string>(),
  };

  const selected: CandidateSpecData[] = [];
  const quotaRow = budgets[options.perLevel ?? 50];
  const remaining = [...quotaRow];

  const reviewed = (c: CandidateSpecData) =>
    Number(Object.hasOwn(review.verdicts, c.id));

  // Global ranking suffices because distinct buckets cannot compete here
  // except in the two-party shared-bag history, where either order is legal.
  const ranked = candidates.toSorted((a, b) => reviewed(b) - reviewed(a));

  for (const c of reverse ? ranked.toReversed() : ranked) {
    const verdict = review.verdicts[c.id];

    if (verdict?.status === "drop") {
      stats.reviewedDrop += 1;
      continue;
    }

    if (!verdict && options.strictReview === true) {
      continue;
    }

    const answers = c.answers.filter(
      (w) => verdict?.status !== "trim" || !verdict.removeWords.includes(w)
    );

    const valid =
      answers.length >= 8 &&
      answers.includes(c.root) &&
      !answers.includes("ZZZZ");

    if (verdict?.status === "trim") {
      if (valid) {
        stats.reviewedTrim += 1;
      } else {
        stats.trimmedInvalid += 1;
      }
    }

    if (!valid) {
      continue;
    }

    if (verdict?.status === "keep") {
      stats.reviewedKeep += 1;
    }

    const spec = { ...c, answers };

    const column = buckets.findIndex(
      ([level, length]) => level === c.level && length === c.root.length
    );

    const slots = remaining[column] ?? 0;

    if (slots > 0 && !selected.some((other) => conflicts(other, spec))) {
      selected.push(spec);
      remaining[column] = slots - 1;
      stats.unreviewedUsed += Number(!verdict);
    }
  }

  stats.shortfalls = deficits(remaining, quotaRow);

  return { selected: selected.toSorted(byId), stats };
};

const cases = {
  priority: [item(0, "reserve"), item(0, "trim", 1), item(0, "keep", 2)],
  collision: [item(2), item(2, "keep", 1), item(2, "reserve", 3)],
  duplicate: [item(1), { ...item(1, "keep", 0, 10), reverse: true }],
  invalid: [
    item(1, "root"),
    item(0, "trim", 1, 8),
    item(0, "drop"),
    ...(["keep", "reserve", "trim"] as const).map((action) => ({
      ...item(1, action),
      invalid: true,
    })),
  ],
  strict: [item(1, "reserve")],
  deck: [item(0), item(1), item(2), item(4), item(6), item(8), item(10)],
  fallback: [item(0), item(3), item(10)],
  empty: [],
};

const histories: GeneratedHistories<Pool> = {
  ...budget,
  arbitrary: pool,
  states: [...Object.keys(cases), "shared"],
  measured: ["shortfall"],
  constructed: [
    ...Object.entries(cases).map(([name, rows]) => ({
      name,
      enters: [name],
      build: (base: Pool): Pool => ({
        ...base,
        rows,
        rotation: name === "collision" ? 16 : base.rotation,
        shared: false,
        strict: ["priority", "invalid", "collision", "strict"].includes(name)
          ? name === "strict"
          : base.strict,
        perLevel: name === "priority" ? 5 : base.perLevel,
      }),
    })),
    {
      name: "shared",
      enters: ["shared"],
      build: (base) => ({ ...base, shared: true, strict: false }),
    },
  ],
};

const reached = (p: Plan) => {
  const states: string[] = [];
  const cs = p.candidates;
  const actions = cs.map((c) => p.review.verdicts[c.id]?.status);

  if (p.shared && p.options.strictReview !== true) {
    states.push("shared");
  }

  if (cs.length === 0) {
    states.push("empty");
  }

  if (p.options.strictReview === true && actions.includes(undefined)) {
    states.push("strict");
  }

  if (cs.some((c) => c.answers.includes("ZZZZ")) && actions.includes("drop")) {
    states.push("invalid");
  }

  if (!p.shared && new Set(cs.map(bag)).size < cs.length) {
    states.push("duplicate");
  }

  if (
    cs.some((a, i) =>
      cs.slice(i + 1).some((b) => bag(a) !== bag(b) && conflicts(a, b))
    )
  ) {
    states.push("collision");
  }

  if (
    p.options.strictReview !== true &&
    cs.some(
      (a, i) =>
        !actions[i] &&
        cs
          .slice(i + 1)
          .some(
            (b) =>
              b.level === a.level &&
              b.root.length === a.root.length &&
              p.review.verdicts[b.id]?.status === "keep"
          )
    )
  ) {
    states.push("priority");
  }

  const { selected, stats } = allocation(p);

  if (stats.shortfalls.length > 0) {
    states.push("shortfall");
  }

  if (
    new Set(selected.map((c) => c.level)).size === 5 &&
    selected.some((c) => c.level === 1 && c.rack.length === 6)
  ) {
    states.push("deck");
  }

  if (
    selected.some((c) => c.level === 1) &&
    !selected.some((c) => c.level === 1 && c.rack.length === 6)
  ) {
    states.push("fallback");
  }

  return states;
};

const alternatives = (p: Plan) =>
  p.shared && p.options.strictReview !== true
    ? [allocation(p), allocation(p, true)]
    : [allocation(p)];

oracleProperty({
  id: "review-allocation",
  work: { ratio: 1.07 },
  owns: ["src/review.ts#applyReview"],
  law: {
    statement:
      "Fill each quota stably, reviewed first, conserving eligible picks, unique bags, runtime signatures, verdict counts and deficits.",
    authority,
    limits,
  },
  histories,
  resolve,
  reached,
  model: alternatives,
  driver: (p, observe) => {
    record(observe, () => {
      const result = applyReview(p.candidates, p.review, p.options);

      return { ...result, selected: result.selected.toSorted(byId) };
    });
  },
  check: (_, trace, allowed) =>
    allowed.every((value) =>
      differs("return", "allocation", trace[0]?.value, value)
    )
      ? (differs("return", "allocation", trace[0]?.value, allowed) ?? pass)
      : pass,
  calibrations: [
    {
      name: "discard approvals",
      law: "allocation",
      history: { constructed: "priority" },
      driver: (p, observe) => {
        observe(
          "return",
          applyReview(p.candidates, { version: 1, verdicts: {} }, p.options)
        );
      },
    },
  ],
});

const DeckEntry = Schema.Struct({
  id: Schema.String,
  level: Schema.Finite,
  rack: Schema.String,
});

const isDeck = Schema.is(Schema.Array(DeckEntry));

// Check the prefix separately from the allocation's order-free comparison.
oracleProperty({
  id: "review-deck",
  owns: ["src/review.ts#applyReview"],
  law: {
    statement:
      "The lead deck visits each represented level once in ascending order, starting with a six-letter L1 if selected.",
    authority,
    limits,
  },
  histories,
  resolve,
  reached,
  model: alternatives,
  driver: (p, observe) => {
    record(
      observe,
      () => applyReview(p.candidates, p.review, p.options).selected
    );
  },
  check: (_, trace, allowed) => {
    const actual = trace[0]?.value;

    if (!isDeck(actual)) {
      return differs("return", "deck", actual, allowed) ?? pass;
    }

    for (const { selected } of allowed) {
      const levels = [...new Set(selected.map((c) => c.level))].toSorted(
        (a, b) => a - b
      );

      if (
        !differs(
          "return",
          "deck",
          actual.slice(0, levels.length).map((c) => c.level),
          levels
        ) &&
        !differs("return", "deck", actual.toSorted(byId), selected) &&
        (!selected.some((c) => c.level === 1 && c.rack.length === 6) ||
          actual[0]?.rack.length === 6)
      ) {
        return pass;
      }
    }

    return (
      differs(
        "return",
        "deck",
        actual,
        allowed.map((a) => a.selected)
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "reverse deck",
      law: "deck",
      history: { constructed: "deck" },
      driver: (p, observe) => {
        observe(
          "return",
          applyReview(p.candidates, p.review, p.options).selected.toReversed()
        );
      },
    },
  ],
});

// A singleton always has room. This isolates the configurable floor from
// quota competition and keeps the clean trim boundary available to calibrate.
const floor = fc.record({
  // Preserve the eligibility path in a shrunk replay.
  action: fc.noShrink(fc.constantFrom("keep", "reserve", "trim")),
  count: fc.integer({ min: 8, max: 16 }),
  minimum: fc.integer({ min: 6, max: 16 }),
  rotation: fc.integer({ min: 0, max: 25 }),
});

type Floor = Draw<typeof floor>;

oracleProperty({
  id: "review-minimum",
  owns: ["src/review.ts#applyReview"],
  law: {
    statement:
      "Every otherwise eligible singleton is selected exactly when its remaining answer count meets both eight and minAnswers.",
    authority:
      "README Pipeline step 3 >= 8; schema.ts ApplyReviewOptions.minAnswers and CandidateSpec; compiler.test.ts exact minimum trim",
    limits: "One valid L1, permissive mode, 6–16 minimum, single removal.",
  },
  histories: {
    ...budget,
    arbitrary: floor,
    states: ["keep", "reserve", "trim", "exact", "below eight"],
    measured: ["relaxed"],
    constructed: [
      ...(["keep", "reserve", "trim"] as const).map((action) => ({
        name: action,
        enters: [action],
        build: (base: Floor): Floor => ({
          ...base,
          action,
          count: action === "trim" ? 9 : 8,
          minimum: 9,
        }),
      })),
      {
        name: "below eight",
        enters: ["below eight"],
        build: (base): Floor => ({
          ...base,
          action: "trim",
          count: 8,
          minimum: Math.min(base.minimum, 7),
        }),
      },
      {
        name: "exact",
        enters: ["exact"],
        build: (base): Floor => ({
          ...base,
          count:
            Math.max(8, Math.min(base.minimum, 15)) +
            Number(base.action === "trim"),
          minimum: Math.max(8, Math.min(base.minimum, 15)),
        }),
      },
    ],
  },
  reached: ({ action, count, minimum }) => {
    const n = count - Number(action === "trim");
    const states: string[] = [];

    if (minimum < 8) {
      states.push("relaxed");
    }

    if (n < minimum) {
      states.push(action);
    }

    if (n === minimum) {
      states.push("exact");
    }

    if (n < 8) {
      states.push("below eight");
    }

    return states;
  },
  model: ({ action, count, minimum }) => {
    const n = count - Number(action === "trim");

    return n >= Math.max(8, minimum) ? [n] : [];
  },
  driver: ({ action, count, minimum, rotation }, observe) => {
    record(observe, () => {
      const p = resolve({
        rows: [item(1, action, 0, count)],
        rotation,
        shared: false,
        perLevel: 5,
        strict: false,
      });

      return applyReview(p.candidates, p.review, {
        minAnswers: minimum,
      }).selected.map((c) => c.answers.length);
    });
  },
  check: (_, trace, expected) =>
    differs("return", "minimum", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "exclude exact minimum",
      law: "minimum",
      history: { constructed: "exact" },
      corrupt: () => [{ checkpoint: "return", value: [] }],
    },
  ],
});

// A size of zero is the CLI boundary control. A 41st item distinguishes
// the default from an unbounded batch even for a tiny generated manifest.
const batches = fc.record({
  count: fc.integer({ min: 0, max: 83 }),
  size: fc.option(fc.integer({ min: -2, max: 50 }), { nil: undefined }),
  rotation: fc.integer({ min: 0, max: 25 }),
});

type Batch = Draw<typeof batches>;

const batchHistories: GeneratedHistories<Batch> = {
  ...budget,
  arbitrary: batches,
  states: ["empty", "clamp", "default", "exact", "tail"],
  constructed: (
    [
      ["empty", 0, 1],
      ["clamp", 2, 0],
      ["default", 41, undefined],
      ["exact", 8, 4],
      ["tail", 9, 4],
    ] as const
  ).map(([name, count, size]) => ({
    name,
    enters: [name],
    build: (base: Batch) => ({
      ...base,
      count: name === "clamp" ? Math.max(1, base.count) : count,
      size: name === "empty" ? base.size : size,
    }),
  })),
};

const batchReach = ({ count, size }: Batch) => {
  const states: string[] = [];

  if (count === 0) {
    states.push("empty");
  }

  if (size === undefined && count > 40) {
    states.push("default");
  }

  if (size !== undefined && size <= 0) {
    states.push("clamp");
  }

  if (size !== undefined && size > 0 && count >= size) {
    states.push(count % size === 0 ? "exact" : "tail");
  }

  return states;
};

const manifest = ({ count, rotation }: Pick<Batch, "count" | "rotation">) =>
  Array.from({ length: count }, (_, i) =>
    candidate(item(i % 11, "keep", i % 5, 8 + (i % 9)), i, rotation)
  );

oracleProperty({
  id: "review-batches",
  owns: ["src/review.ts#chunkCandidates"],
  law: {
    statement:
      "Batches flatten to the original candidates and fill to the requested size except the final remainder, minimum one and default forty.",
    authority,
    limits: "0–83 candidates, integer sizes -2..50 or omitted.",
  },
  histories: batchHistories,
  reached: batchReach,
  model: (p) => {
    const width = Math.max(1, p.size ?? 40);

    return {
      flat: manifest(p),
      sizes: Array.from({ length: Math.ceil(p.count / width) }, (_, i) =>
        Math.min(width, p.count - i * width)
      ),
    };
  },
  driver: (p, observe) => {
    record(observe, () => {
      const result = chunkCandidates(manifest(p), p.size);

      return {
        flat: result.flat(),
        sizes: result.map((group) => group.length),
      };
    });
  },
  check: (_, trace, expected) =>
    differs("return", "batches", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "omit tail",
      law: "batches",
      history: { constructed: "tail" },
      corrupt: (_, p) => [
        {
          checkpoint: "return",
          value: { flat: manifest(p).slice(0, 8), sizes: [4, 4] },
        },
      ],
    },
  ],
});

// The published example in compiler.test.ts fixes whitespace and punctuation.
// Substitute only the batch coordinates and candidate fields in that contract.
const prompts = fc.record({
  count: fc.integer({ min: 0, max: 83 }),
  rotation: fc.integer({ min: 0, max: 25 }),
  batch: fc.integer({ min: 1, max: 20 }),
  extra: fc.integer({ min: 0, max: 20 }),
});

type Prompt = Draw<typeof prompts>;

const markdown = (p: Prompt) => {
  const header = `# Word Rally Puzzle Quality Review — Batch ${String(p.batch)} / ${String(p.batch + p.extra)}

Review each candidate puzzle for a family-friendly multiplayer word game.

## Rubric
- **keep**: Root word and every answer are recognizable, everyday English words suitable for all ages.
- **trim**: Root word is great, but 1–3 specific answers are obscure, archaic, awkward abbreviations, proper-noun-like, or unpleasant. List those exact uppercase words in \`removeWords\` (must leave at least 8 answers and never remove the root word).
- **drop**: The root word itself is obscure, unpleasant, proper-noun-like, or too many answers are weak.

## Required JSON Output
Return a JSON object mapping each candidate \`id\` to \`{ status: "keep" | "drop" | "trim", removeWords?: string[], note?: string }\`.

## Candidates

`;

  let content = header;

  for (const c of manifest(p)) {
    content += `- \`${c.id}\` | Lv ${String(c.level)} | root **${c.root}** (${String(c.root.length)}) | decoys: \`${c.decoys === "" ? "none" : c.decoys}\` | answers (${String(c.answers.length)}): ${c.answers.join(" ")}\n`;
  }

  return content;
};

oracleProperty({
  id: "review-prompt",
  owns: ["src/review.ts#formatReviewPrompt"],
  law: {
    statement:
      "Every prompt gives the exact batch coordinates, rubric, JSON instructions and ordered candidate rows including decoys and answer counts.",
    authority,
    limits:
      "0–83 synthetic candidates, batch 1..20 and up to 20 later batches; plain ids.",
  },
  histories: {
    ...budget,
    arbitrary: prompts,
    states: ["empty", "no decoys", "with decoys", "last batch"],
    constructed: [
      {
        name: "empty",
        enters: ["empty"],
        build: (base) => ({ ...base, count: 0 }),
      },
      {
        name: "no decoys",
        enters: ["no decoys"],
        build: (base) => ({ ...base, count: 1 + (base.count % 4) }),
      },
      {
        name: "with decoys",
        enters: ["with decoys"],
        build: (base) => ({ ...base, count: Math.max(5, base.count) }),
      },
      {
        name: "last batch",
        enters: ["last batch"],
        build: (base) => ({ ...base, extra: 0 }),
      },
    ],
  },
  reached: (p) => {
    const rows = manifest(p);
    const states: string[] = [];

    if (rows.length === 0) {
      states.push("empty");
    } else if (rows.some((c) => c.decoys.length > 0)) {
      states.push("with decoys");
    } else {
      states.push("no decoys");
    }

    if (p.extra === 0) {
      states.push("last batch");
    }

    return states;
  },
  model: markdown,
  driver: (p, observe) => {
    record(observe, () =>
      formatReviewPrompt(manifest(p), p.batch, p.batch + p.extra)
    );
  },
  check: (_, trace, expected) =>
    differs("return", "prompt", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "erase decoys",
      law: "prompt",
      history: { constructed: "with decoys" },
      corrupt: (trace) => [
        {
          checkpoint: "return",
          value: String(trace[0]?.value).replaceAll(
            /decoys: `[^`]+`/gu,
            "decoys: `none`"
          ),
        },
      ],
    },
  ],
});

const decodeApplyReviewOptions = Schema.decodeUnknownResult(ApplyReviewOptions);

// Isolate each malformed field so one rejection cannot hide another.
oracleProperty({
  id: "review options decoding",
  owns: ["src/schema.ts#ApplyReviewOptions", "src/schema.ts#PositiveInt"],
  law: {
    statement:
      "For every strict ApplyReviewOptions decode, accept omitted fields or positive integer perLevel, integer minAnswers 6–16 and boolean strictReview; reject malformed or extra fields.",
    authority:
      "src/schema.ts ApplyReviewOptions and Effect onExcessProperty: error.",
    limits:
      "Single-field faults on plain records; no diagnostics or error ordering.",
  },
  histories: {
    ...budget,
    arbitrary: fc.record({
      perLevel: fc.integer({ min: 1, max: 50 }),
      minAnswers: fc.integer({ min: 6, max: 16 }),
      strictReview: fc.boolean(),
    }),
    states: ["lower bound", "upper bound"],
    constructed: [
      {
        name: "lower bound",
        enters: ["lower bound"],
        build: (base) => ({ ...base, minAnswers: 6, perLevel: 1 }),
      },
      {
        name: "upper bound",
        enters: ["upper bound"],
        build: (base) => ({ ...base, minAnswers: 16 }),
      },
    ],
  },
  resolve: (base) => ({
    base,
    valid: [
      base,
      {},
      { perLevel: base.perLevel },
      { minAnswers: base.minAnswers },
      { strictReview: base.strictReview },
    ],
    invalid: [
      { perLevel: 0 },
      { perLevel: 1.5 },
      { perLevel: "1" },
      { perLevel: undefined },
      { minAnswers: 5 },
      { minAnswers: 17 },
      { minAnswers: 8.5 },
      { minAnswers: "8" },
      { minAnswers: undefined },
      { strictReview: 1 },
      { strictReview: "false" },
      { strictReview: undefined },
      { ...base, unexpected: true },
    ],
  }),
  reached: ({ base }) => {
    const states: string[] = [];

    if (base.minAnswers === 6 && base.perLevel === 1) {
      states.push("lower bound");
    }

    if (base.minAnswers === 16) {
      states.push("upper bound");
    }

    return states;
  },
  model: ({ valid, invalid }) => [
    ...valid.map(() => true),
    ...invalid.map(() => false),
  ],
  driver: ({ valid, invalid }, observe) => {
    observe(
      "return",
      [...valid, ...invalid].map((input) =>
        Result.isSuccess(
          decodeApplyReviewOptions(input, { onExcessProperty: "error" })
        )
      )
    );
  },
  check: (_, trace, expected) =>
    differs("return", "review options", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "accept malformed review options",
      law: "review options",
      history: { constructed: "lower bound" },
      corrupt: (_, { valid, invalid }) => [
        { checkpoint: "return", value: [...valid, ...invalid].map(() => true) },
      ],
    },
  ],
});
