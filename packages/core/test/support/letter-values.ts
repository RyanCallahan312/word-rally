import assert from "node:assert/strict";

// English tile values in alphabetical order, independent of the scoring code.
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

const values = [
  1, 3, 3, 2, 1, 4, 2, 4, 1, 8, 5, 1, 3, 1, 1, 3, 10, 1, 1, 1, 1, 4, 4, 8, 4,
  10,
];

export const wordValue = (word: string) => {
  let total = 0;

  for (const letter of word) {
    const value = values[alphabet.indexOf(letter)];
    assert.ok(value !== undefined, letter);
    total += value;
  }

  return total;
};
