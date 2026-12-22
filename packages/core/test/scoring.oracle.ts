/**
 * This oracle owns src/scoring/points.ts. Check the credit for each
 * occurrence and the minimum passing score for a board at the return
 * of points and target respectively.
 *
 * ```ts
 * points("Q?A") // → 11: the placeholder earns nothing
 * target(["QUIZ"], 35) // → 8: seven points fall short
 * target(["A", "A"], 50) // → 1: the share applies to the whole board
 * ```
 *
 * Two one-point words do not each cost one point toward a half-board
 * target. Only the combined credit matters, including repeated letters.
 *
 * For every uppercase tile string with optional placeholders, each letter
 * contributes its English tile value and non-letter placeholders earn zero
 * (puzzle.property.test.ts and support/letter-values.ts). Compare against
 * the independent alphabetical table, visiting every letter separately
 * and repeating a letter on both sides of a hidden tile.
 *
 * For every answer list and integer percentage from -100 to 100, the target
 * is the smallest integer score meeting the combined share, with zero always +0
 * (puzzle.property.test.ts and campaign.test.ts's QUIZ example). Count
 * complete hundreds after allowing for a final partial hundred. Exercise
 * exact shares and both sides of a whole-point boundary.
 *
 * These are scoring inputs, not rack admission: spelling, uniqueness and
 * puzzle size are separate concerns. Bound words to nine tiles and lists
 * to sixteen answers (including empty lists); placeholders are ?, @ and [.
 * No policy for case folding or fractional percentages.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";

import { wordValue } from "./support/letter-values.ts";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const letters = alphabet.split("");
const budget = { fixedSeeds: [42], runs: 100 };
const mark = (entered: boolean, name: string) => (entered ? [name] : []);

oracleProperty({
  id: "scoring.tiles",
  owns: ["src/scoring/points.ts"],
  // Count each tile once, including placeholders.
  work: { ratio: 1 },
  law: {
    statement:
      "For every uppercase tile string with optional placeholders, each occurrence earns its English tile value and non-letter placeholders earn zero.",
    authority: "test/puzzle.property.test.ts and test/support/letter-values.ts",
    limits: "Up to nine uppercase tiles or ASCII placeholders (?, @, [).",
  },
  histories: {
    ...budget,
    arbitrary: fc.string({
      unit: fc.constantFrom(...letters, "?", "@", "["),
      maxLength: 9,
    }),
    states: ["letter", "masked", "repeated", "mixed", "empty"],
    constructed: [
      ...letters.map((face) => ({
        name: `face ${face}`,
        enters: ["letter"],
        build: () => face,
      })),
      { name: "empty word", enters: ["empty"], build: () => "" },
      { name: "before A", enters: ["masked"], build: () => "@" },
      { name: "after Z", enters: ["masked"], build: () => "[" },
      { name: "placeholder", enters: ["masked"], build: () => "?" },
      {
        name: "split pair",
        enters: ["mixed", "repeated"],
        build: (base) => `Q?${base.slice(0, 6)}Q`,
      },
    ],
  },
  reached: (word) => [
    ...mark(!word.length, "empty"),
    ...mark(word.length === 1 && alphabet.includes(word), "letter"),
    ...mark(word.length === 1 && !alphabet.includes(word), "masked"),
    ...mark(/[^A-Z]/u.test(word) && /[A-Z]/u.test(word), "mixed"),
    ...mark(new Set(word).size < word.length, "repeated"),
  ],
  model: (word) => wordValue(word.replaceAll(/[^A-Z]/gu, "")),
  driver: async (word, observe) => {
    try {
      const { points } = await import("../src/scoring/points.ts");
      observe("points", points(word));
    } catch (error) {
      observe("error", String(error));
    }
  },
  check: (_, trace, expected) =>
    differs("points", "tile credit", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "only credit distinct letters",
      law: "tile credit",
      history: { constructed: "split pair" },
      driver: async (word, observe) => {
        const { points } = await import("../src/scoring/points.ts");
        observe("points", points([...new Set(word)].join("")));
      },
    },
  ],
});

const board = fc.record({
  answers: fc.array(
    fc.string({
      unit: fc.constantFrom(...letters),
      minLength: 1,
      maxLength: 9,
    }),
    { maxLength: 16 }
  ),
  percent: fc.integer({ min: -100, max: 100 }),
});

type Board = typeof board extends fc.Arbitrary<infer T> ? T : never;

const share = ({ answers, percent }: Board) =>
  wordValue(answers.join("")) * percent;

// A hundred points per pair plus one: 1% and 99% land either side of
// whole-score boundaries even when the rounded target exceeds one.
const boundary = ({ answers }: Board, percent: number) => ({
  answers: [
    ...Array.from({ length: 1 + (answers.length % 7) }, () => [
      "QQQQQ",
      "ZZZZZ",
    ]).flat(),
    "A",
  ],
  percent,
});

oracleProperty({
  id: "scoring.target",
  owns: ["src/scoring/points.ts#target"],
  law: {
    statement:
      "For every answer list and integer percentage from -100 to 100, the target is the smallest integer score meeting the combined share, with zero always +0.",
    authority:
      "test/puzzle.property.test.ts and test/campaign.test.ts: target for QUIZ",
    limits: "Zero to sixteen answers of one to nine uppercase letters.",
  },
  histories: {
    ...budget,
    arbitrary: board,
    states: [
      "exact",
      "just under",
      "just over",
      "full",
      "empty",
      "negative fraction",
      "negative score",
    ],
    constructed: [
      {
        name: "pooled halves",
        enters: ["exact"],
        build: ({ answers }) => ({
          answers: [...answers.slice(0, 7), ...answers.slice(0, 7), "A", "A"],
          percent: 50,
        }),
      },
      {
        name: "one short",
        enters: ["just under"],
        build: (base) => boundary(base, 99),
      },
      {
        name: "one over",
        enters: ["just over"],
        build: (base) => boundary(base, 1),
      },
      {
        name: "whole board",
        enters: ["full"],
        build: (base) => ({ ...base, percent: 100 }),
      },
      {
        name: "empty board",
        enters: ["empty"],
        build: (base) => ({ ...base, answers: [] }),
      },
      {
        name: "round up to zero",
        enters: ["negative fraction"],
        build: ({ answers }) => ({ answers: [answers[0] ?? "A"], percent: -1 }),
      },
      {
        name: "below zero",
        enters: ["negative score"],
        build: ({ answers }) => ({
          answers: [...answers.slice(0, 15), "D"],
          percent: -100,
        }),
      },
    ],
  },
  reached: (plan) => {
    const remainder = share(plan) % 100;

    return [
      ...mark(remainder === 0, "exact"),
      ...mark(plan.answers.length === 0, "empty"),
      ...mark(share(plan) < 0 && share(plan) > -100, "negative fraction"),
      ...mark(share(plan) <= -100, "negative score"),
      ...mark(share(plan) > 100 && remainder === 99, "just under"),
      ...mark(share(plan) > 100 && remainder === 1, "just over"),
      ...mark(plan.percent === 100, "full"),
    ];
  },
  model: (plan) => Math.floor((share(plan) + 99) / 100),
  driver: async ({ answers, percent }, observe) => {
    try {
      const { target } = await import("../src/scoring/points.ts");
      observe("target", target(answers, percent));
    } catch (error) {
      observe("error", String(error));
    }
  },
  check: (_, trace, expected) =>
    differs("target", "combined share", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "round each word separately",
      law: "combined share",
      history: { constructed: "pooled halves" },
      driver: async ({ answers, percent }, observe) => {
        const { target } = await import("../src/scoring/points.ts");
        observe(
          "target",
          answers.reduce((total, word) => total + target([word], percent), 0)
        );
      },
    },
  ],
});
