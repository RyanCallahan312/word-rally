import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Arbitrary, Schema } from "effect";

import { points, target } from "../src/scoring/points.ts";
import { wordValue } from "./support/letter-values.ts";

const words = Arbitrary.array(
  Arbitrary.schema(Schema.String.check(Schema.isPattern(/^[A-Z]{3,9}$/u))),
  { minLength: 6, maxLength: 16 }
);

it.prop(
  "credits every letter and sets the smallest integer score meeting the target share",
  {
    answers: words,
    percent: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  },
  ({ answers, percent }) => {
    assert.deepEqual(answers.map(points), answers.map(wordValue));
    const share = wordValue(answers.join("")) * percent;
    const goal = target(answers, percent);
    assert.ok(Number.isInteger(goal));
    assert.ok(goal * 100 >= share);
    assert.ok((goal - 1) * 100 < share);
  },
  { arbitrary: { seed: "letter-values", runs: 100 } }
);

it("scores only uppercase ASCII letters without losing credit for adjacent letters", () => {
  assert.equal(points("Q?A"), 11);
  assert.equal(points("@AZ["), 11);

  for (const word of ["", "?", "@", "[", "az"]) {
    assert.equal(points(word), 0, word);
  }
});

it("returns positive zero for an empty board or a share that rounds up to zero", () => {
  assert.equal(target([], 75), 0);
  assert.equal(target([], -1), 0);
  assert.equal(target(["A"], -1), 0);
  assert.equal(target(["A"], -0), 0);
  assert.equal(target(["A"], -101), -1);
});
