const groups = [
  [1, "AEILNORSTU"],
  [2, "DG"],
  [3, "BCMP"],
  [4, "FHVWY"],
  [5, "K"],
  [8, "JX"],
  [10, "QZ"],
] as const;

const scores = new Uint8Array(26);

for (const [value, letters] of groups) {
  for (let i = 0; i < letters.length; i += 1) {
    const code = (letters.codePointAt(i) ?? 0) - 65;

    if (code >= 0 && code < 26) {
      scores[code] = value;
    }
  }
}

export const points = (word: string) => {
  let sum = 0;

  for (let i = 0; i < word.length; i += 1) {
    const code = (word.codePointAt(i) ?? 0) - 65;

    if (code >= 0 && code < 26) {
      sum += scores[code] ?? 0;
    }
  }

  return sum;
};

export const target = (words: readonly string[], percent: number) => {
  let sum = 0;

  for (const word of words) {
    sum += points(word);
  }

  return Math.ceil((sum * percent) / 100);
};
