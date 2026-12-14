import { Iterable, Number as Num, Option, Record, pipe } from "effect";

const groups = [
  [1, "AEILNORSTU"],
  [2, "DG"],
  [3, "BCMP"],
  [4, "FHVWY"],
  [5, "K"],
  [8, "JX"],
  [10, "QZ"],
] as const;

const values = pipe(
  groups,
  Iterable.flatMap(([value, letters]) =>
    pipe(
      letters,
      Iterable.map((letter) => [letter, value] as const)
    )
  ),
  Record.fromEntries
);

const letterValue = (letter: string) =>
  Option.getOrElse(Record.get(values, letter), () => 0);

export const points = (word: string) =>
  pipe(word, Iterable.map(letterValue), Num.sumAll);

export const target = (words: readonly string[], percent: number) =>
  Math.ceil((pipe(words, Iterable.map(points), Num.sumAll) * percent) / 100);
