import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Tile } from "@word-rally/core/protocol";
import { Arbitrary, Schema } from "effect";

import {
  Draft,
  fresh,
  shuffle,
  tap,
  typeWord,
  word,
} from "../src/player/draft.ts";

const rack = (faces: readonly string[]) =>
  faces.map((face, id) =>
    Tile.make({ id, face, value: face === "?" ? null : 1, decoy: false })
  );

const faces = Arbitrary.array(
  Arbitrary.schema(Schema.Literals(["A", "E", "T", "?"])),
  {
    minLength: 6,
    maxLength: 9,
  }
);

it.prop(
  "typing spends exact tiles before mysteries and never spends a tile twice",
  {
    letters: faces,
    keys: Arbitrary.array(
      Arbitrary.schema(Schema.Literals(["a", "E", "T", "z", "-", "?", "3"])),
      { maxLength: 24 }
    ),
  },
  ({ letters, keys }) => {
    const tiles = rack(letters);
    const typed = typeWord(tiles, fresh(tiles), keys.join(""));
    const remaining: string[] = [...letters];
    const accepted: string[] = [];

    for (const key of keys) {
      const face = key.toUpperCase();

      if (!["A", "E", "T", "Z"].includes(face)) {
        continue;
      }

      const index = remaining.indexOf(remaining.includes(face) ? face : "?");

      if (index !== -1) {
        remaining.splice(index, 1);
        accepted.push(face);
      }
    }

    assert.ok(Schema.is(Draft)(typed));
    assert.equal(word(typed), accepted.join(""));
    assert.equal(new Set(typed.picked.map((t) => t.id)).size, accepted.length);

    for (const { id, face } of typed.picked) {
      assert.ok(letters[id] === face || letters[id] === "?");
    }

    assert.deepEqual(
      typed.order,
      tiles.map((t) => t.id)
    );
    assert.equal(typed.picker, null);
  },
  { arbitrary: { seed: "controller-typing", runs: 160 } }
);

it("keeps tapped copies through edits without reusing a tile consumed by an earlier edit", () => {
  const tiles = rack("?TEATE".split(""));
  const initial = fresh(tiles);
  const chosen = tap(tap(initial, 5, "E"), 1, "T");
  assert.deepEqual(tap(chosen, 5, "E"), chosen);
  const editing = tap(chosen, 0, "?");
  assert.equal(editing.picker, 0);
  assert.equal(word(editing), "ET");
  const extended = typeWord(tiles, editing, "etE!");
  assert.equal(extended.picker, null);
  assert.deepEqual(
    extended.picked.map((tile) => tile.id),
    [5, 1, 2]
  );
  const changed = typeWord(tiles, extended, "ttt");
  assert.deepEqual(
    changed.picked.map((tile) => tile.id),
    [1, 4, 0]
  );
  assert.equal(word(changed), "TTT");
  assert.equal(word(chosen), "ET");
});

it("preserves a guessed letter on reveal until the player edits that position", () => {
  const tiles = rack("?TEATS".split(""));
  const guess = tap(tap(fresh(tiles), 0, "?"), 0, "A");
  const revealed = rack("RTEATS".split(""));
  const typed = typeWord(revealed, guess, "aat");

  assert.equal(word(typed), "AAT");
  assert.deepEqual(typed.picked, [
    { id: 0, face: "A" },
    { id: 3, face: "A" },
    { id: 1, face: "T" },
  ]);
  assert.equal(word(typeWord(revealed, typed, "rat")), "RAT");
});

it.prop(
  "shuffling changes the order while preserving the selection, picker and full tile inventory",
  { letters: faces },
  ({ letters }) => {
    const draft = tap(
      tap(fresh(rack(["A", "?", ...letters.slice(2)])), 0, "A"),
      1,
      "?"
    );

    const shuffled = shuffle(draft);
    assert.deepEqual(
      shuffled.order.toSorted((a, b) => a - b),
      draft.order
    );
    assert.notDeepEqual(shuffled.order, draft.order);
    assert.deepEqual(shuffled.picked, draft.picked);
    assert.equal(shuffled.picker, 1);
  },
  { arbitrary: { seed: "controller-shuffle", runs: 40 } }
);

it("shuffles alternate positions before moving the first tile to the end", () => {
  const initial = fresh(rack("STREAM".split("")));
  const shuffled = shuffle(initial);
  assert.deepEqual(shuffled.order, [1, 3, 5, 2, 4, 0]);
  assert.deepEqual(shuffle(shuffled).order, [3, 2, 0, 5, 4, 1]);
});

it("leaves an empty selection alone before the first board arrives", () => {
  assert.deepEqual(shuffle(fresh()), { order: [], picked: [], picker: null });
});

it("requires a single letter and a numeric tile ID in every saved pick", () => {
  const selection = tap(fresh(rack("AEETST".split(""))), 0, "A");
  const valid = Schema.is(Draft);
  assert.ok(valid(selection));
  assert.ok(!valid({}));

  for (const pick of [
    { id: 0, face: "AB" },
    { id: 0, face: "1A" },
    { face: "A" },
  ]) {
    assert.ok(!valid({ ...selection, picked: [pick] }));
  }
});
