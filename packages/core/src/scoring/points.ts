const groups = [
  [1, "AEILNORSTU"],
  [2, "DG"],
  [3, "BCMP"],
  [4, "FHVWY"],
  [5, "K"],
  [8, "JX"],
  [10, "QZ"],
] as const;

const values = Object.fromEntries(
  groups.flatMap(([value, letters]) =>
    [...letters].map((letter) => [letter, value] as const)
  )
);

export const points = (word: string) =>
  [...word].reduce((total, letter) => total + (values[letter] ?? 0), 0);

export const target = (words: readonly string[], percent: number) =>
  Math.ceil(
    (words.reduce((sum, word) => sum + points(word), 0) * percent) / 100
  );
