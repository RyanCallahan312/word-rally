import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Arbitrary, Option, Schema } from "effect";

import { matchTiles, project, reveal } from "../src/puzzle/rack.ts";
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

it("gives placeholders no points without losing credit for adjacent letters", () => {
  assert.equal(points("Q?A"), 11);
  assert.equal(points("?"), 0);
});

// A small alphabet forces repeated letters and competition for hidden copies.
const face = Schema.Literals(["A", "D", "Z"]);

const tile = Schema.Struct({
  face,
  hidden: Schema.Boolean,
  decoy: Schema.Literal(false),
});

it.prop(
  "matches each occurrence once, spending visible copies before hidden ones in rack order",
  {
    tiles: Arbitrary.array(Arbitrary.schema(tile), {
      minLength: 6,
      maxLength: 9,
    }),
    letters: Arbitrary.array(Arbitrary.schema(face), {
      minLength: 3,
      maxLength: 9,
    }),
  },
  ({ tiles, letters }) => {
    const word = letters.join("");
    const actual = matchTiles(tiles, word);
    const chosen = new Set<number>();

    for (const letter of new Set(letters)) {
      const demand = letters.filter((item) => item === letter).length;

      const copies = [...tiles.entries()]
        .filter(([, piece]) => piece.face === letter)
        .toSorted(([, a], [, b]) => Number(a.hidden) - Number(b.hidden));

      if (demand > copies.length) {
        assert.ok(Option.isNone(actual));

        return;
      }

      for (const [index] of copies.slice(0, demand)) {
        chosen.add(index);
      }
    }

    assert.ok(Option.isSome(actual));
    assert.deepEqual(new Set(actual.value), chosen);
    assert.deepEqual(
      actual.value.map((id) => tiles[id]?.face),
      letters
    );

    const shown = project(reveal(tiles, actual.value), false);
    assert.deepEqual(
      shown,
      tiles.map(({ hidden, face: letter }, id) => {
        const visible = !hidden || chosen.has(id);

        return {
          id,
          face: visible ? letter : "?",
          value: visible ? wordValue(letter) : null,
          decoy: false,
        };
      })
    );
  },
  { arbitrary: { seed: "repeated-tiles", runs: 300 } }
);
