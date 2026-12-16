const groups = [
  [1, "AEILNORSTU"],
  [2, "DG"],
  [3, "BCMP"],
  [4, "FHVWY"],
  [5, "K"],
  [8, "JX"],
  [10, "QZ"],
] as const;

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const scores = new Uint8Array(alphabet.length);

for (const [value, letters] of groups) {
  for (const letter of letters) {
    scores[alphabet.indexOf(letter)] = value;
  }
}

export const points = (word: string) => {
  let sum = 0;

  for (const letter of word) {
    sum += scores[alphabet.indexOf(letter)] ?? 0;
  }

  return sum;
};

export const target = (words: readonly string[], percent: number) => {
  let sum = 0;

  for (const word of words) {
    sum += points(word);
  }

  // Why: Adding positive zero normalizes a rounded -0 without changing negative scores.
  return Math.ceil((sum * percent) / 100) + 0;
};
