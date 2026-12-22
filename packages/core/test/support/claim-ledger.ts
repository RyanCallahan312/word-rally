// First finds are the only stored facts. Both the generated campaign oracle
// and the real-catalog model derive scores and public boards from this log.
import { Schema } from "effect";

import type { OutcomeData } from "../../src/protocol/wire.ts";
import type { PuzzleData } from "../../src/puzzle/rack.ts";
import { wordValue } from "./letter-values.ts";

const ClaimSchema = Schema.Struct({
  level: Schema.Int,
  word: Schema.String,
  finder: Schema.String,
});

export type Claim = typeof ClaimSchema.Type;

export const sum = (claims: readonly Claim[]) =>
  wordValue(claims.map((c) => c.word).join(""));

export const standing = (
  claims: readonly Claim[],
  name: string,
  online: boolean
) => {
  const personal = claims.filter((c) => c.finder === name);

  return { name, online, finds: personal.length, points: sum(personal) };
};

export const goal = ({ answers, percent }: PuzzleData) =>
  Math.ceil((wordValue(answers.join("")) * percent) / 100);

export const credit = (
  outcome: OutcomeData,
  finder: string | null = null,
  points = 0
) => ({ outcome, finder, points });

// A repeated word on another level is a fresh claim. Extras win credit
// without occupying any of the board's original answer slots.
export const firstClaim = (
  claims: readonly Claim[],
  puzzle: PuzzleData,
  finder: string,
  input: string
) => {
  const word = input.trim().toUpperCase();
  const { level, answers, extras } = puzzle;

  if (!(answers.includes(word) || (extras?.includes(word) ?? false))) {
    return { claims, reply: credit("Outside puzzle") };
  }

  const earlier = claims.find((c) => c.level === level && c.word === word);

  if (earlier) {
    return { claims, reply: credit("Already found", earlier.finder) };
  }

  return {
    claims: [...claims, { level, word, finder }],
    reply: credit("Scored", finder, wordValue(word)),
  };
};

export const expectedSlots = (
  main: readonly string[],
  claims: readonly Claim[],
  finished: boolean
) => {
  const extras = claims.flatMap(({ word }) =>
    main.includes(word) ? [] : [word]
  );

  return [...main, ...extras].map((word) => {
    const finder = claims.find((c) => c.word === word)?.finder ?? null;
    const visible = finished || finder !== null;

    return {
      finder,
      length: word.length,
      word: visible ? word : null,
      points: visible ? wordValue(word) : 0,
    };
  });
};

// A hidden copy is needed only if a single find demands more than
// all visible copies plus the earlier hidden copies of that face.
export const expectedTiles = (
  { tiles }: PuzzleData,
  claims: readonly Claim[],
  exposed: boolean
) =>
  tiles.map(({ face, hidden, decoy }, id) => {
    const rank = tiles.filter(
      (t, i) => t.face === face && (!t.hidden || i < id)
    ).length;

    const known =
      exposed ||
      !hidden ||
      claims.some((c) => c.word.split(face).length > rank + 1);

    return {
      id,
      face: known ? face : "?",
      value: known ? wordValue(face) : null,
      decoy: decoy && exposed,
    };
  });
