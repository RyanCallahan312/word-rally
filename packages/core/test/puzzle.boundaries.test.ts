import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Result, Schema, SchemaIssue, Struct } from "effect";

import {
  Piece,
  Puzzle,
  RoundPuzzle,
  levels,
  make,
  project,
  reveal,
} from "../src/puzzle/rack.ts";

const isSchemaFailure = Schema.is(
  Schema.Struct({ cause: Schema.declare(SchemaIssue.isIssue) })
);

it("requires a physical tile's face and both visibility flags on restore", () => {
  const tile = { face: "A", hidden: true, decoy: false };
  assert.ok(Schema.is(Piece)(tile));

  for (const field of ["face", "hidden", "decoy"] as const) {
    assert.ok(!Schema.is(Piece)(Struct.omit(tile, [field])), field);
  }

  for (const invalid of [{ face: "?" }, { hidden: 1 }, { decoy: "false" }]) {
    assert.ok(!Schema.is(Piece)({ ...tile, ...invalid }));
  }
});

it("fixes the five level settings independently of the catalog builder", () => {
  assert.deepEqual(levels, [
    { size: 6, decoys: 0, hidden: 0, seconds: 90, percent: 35 },
    { size: 7, decoys: 0, hidden: 1, seconds: 90, percent: 40 },
    { size: 7, decoys: 1, hidden: 1, seconds: 75, percent: 45 },
    { size: 8, decoys: 1, hidden: 2, seconds: 75, percent: 50 },
    { size: 9, decoys: 2, hidden: 2, seconds: 60, percent: 55 },
  ]);

  for (const level of [0, 6]) {
    assert.ok(!Schema.is(Puzzle.fields.level)(level));
    assert.throws(
      () => make(level, "STREAM", "", [], "ART ARM MAT RAM RAT STREAM"),
      isSchemaFailure
    );
  }
});

it("normalizes irregular spacing and case, keeping equal-length answers in input order", () => {
  const puzzle = make(
    1,
    "STREAM",
    "",
    [],
    "  steam  art\tmat \nstar  arm Stream "
  );

  assert.deepEqual(puzzle.answers, [
    "ART",
    "MAT",
    "ARM",
    "STAR",
    "STEAM",
    "STREAM",
  ]);
  assert.deepEqual(
    puzzle.tiles.map(({ face }) => face),
    [..."STREAM"]
  );
  assert.equal(puzzle.level, 1);
  assert.equal(puzzle.percent, 35);
  assert.equal(puzzle.seconds, 90);
});

it("accepts six through sixteen distinct uppercase answers and accounts for every physical tile", () => {
  const rack = make(
    1,
    "STREAM",
    "",
    [],
    "ART ARM MAT RAM RAT SEA SET STAR TEAM STEAM STREAM MEAT TAME EAST SEAT MAST"
  );

  const six = ["ART", "ARM", "MAT", "RAM", "RAT", "STREAM"];
  assert.ok(Schema.is(Puzzle)(rack));
  assert.ok(Schema.is(Puzzle)({ ...rack, answers: six }));

  // Why: A wrong-size rack can otherwise spend every playable tile.
  const extra = { face: "N", decoy: false, hidden: false };
  assert.ok(
    !Schema.is(RoundPuzzle)({
      ...rack,
      tiles: [...rack.tiles, extra],
      answers: [...six, "ANT"],
    })
  );

  const answer = Schema.is(RoundPuzzle.fields.answers.value);
  assert.ok(answer("ABCDEFGHI"));
  assert.ok(!answer("ABCDEFGHIJ"));
  assert.ok(!answer(" ABC"));
  assert.ok(!answer("ABC "));

  for (const answers of [
    six.slice(1),
    [...rack.answers, "MARE"],
    [...six, "ARM"],
    [...six, "arm"],
    [...six, "AM"],
    [...six, "EARS!"],
    [...six, "EEL"],
    ["ART", "ARM", "MAT", "RAM", "RAT", "MAR"],
  ]) {
    assert.ok(!Schema.is(RoundPuzzle)({ ...rack, answers }), answers.join(" "));
  }

  // Why: Finding one E never spends both copies, even if every distinct face occurs.
  assert.throws(
    () => make(1, "STEAME", "", [], "SEA SET STEAM TEAM EAST TAME"),
    isSchemaFailure
  );
});

it("allows a revealed saved board while rejecting altered difficulty and unusable or hidden decoys", () => {
  const fresh = make(3, "TPALXEN", "X", [2], "ANT NET PEN TEN LEAP PLANET");
  const { tiles } = fresh;
  const saved = { ...fresh, tiles: reveal(tiles) };
  assert.ok(Schema.is(RoundPuzzle)(saved));

  for (const key of ["seconds", "percent"] as const) {
    assert.ok(!Schema.is(RoundPuzzle)(Struct.omit(saved, [key])), key);
  }

  assert.ok(!Schema.is(Puzzle)(saved));

  const invalid = [
    { level: 0 },
    { level: 6 },
    { percent: 46 },
    { seconds: 76 },
    { tiles: tiles.map((tile) => ({ ...tile, hidden: tile.face === "X" })) },
    {
      tiles: tiles.map((tile) => ({
        ...tile,
        hidden: tile.hidden || tile.face === "N",
      })),
    },
    { tiles: tiles.map((tile) => ({ ...tile, decoy: false })) },
    {
      tiles: tiles.map((tile) => ({ ...tile, decoy: false })),
      answers: [...fresh.answers, "AXE"],
    },
    { tiles: tiles.map((tile) => ({ ...tile, decoy: tile.face === "N" })) },
    {
      tiles: tiles.map((tile) => (tile.decoy ? { ...tile, face: "N" } : tile)),
    },
    { answers: [...fresh.answers, "AXE"] },
    { answers: [...fresh.answers, "EEL"] },
  ];

  for (const change of invalid) {
    assert.ok(!Schema.is(RoundPuzzle)({ ...fresh, ...change }));
  }

  for (const [board, message] of [
    [saved, /hidden tiles/u],
    [{ ...fresh, seconds: 74 }, /level rules/u],
    [{ ...fresh, answers: [...fresh.answers, "AXE"] }, /no decoys/u],
  ] as const) {
    const result = Schema.decodeResult(Puzzle)(board);
    assert.ok(Result.isFailure(result));
    assert.match(result.failure.message, message);
  }
});

it("allows any letter outside the solution alphabet as a decoy", () => {
  for (const face of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
    if (!"PLANET".includes(face)) {
      const puzzle = make(
        3,
        `TPAL${face}EN`,
        face,
        [2],
        "ANT NET PEN TEN LEAP PLANET"
      );

      assert.deepEqual(puzzle.tiles[4], { face, hidden: false, decoy: true });
    }
  }
});

it("only exposes hidden faces and decoy flags together when a board closes", () => {
  const { tiles } = make(3, "TPALXEN", "X", [2], "ANT NET PEN TEN LEAP PLANET");
  const playing = project(tiles, false);
  const finished = project(tiles, true);
  assert.deepEqual(playing[2], { id: 2, face: "?", value: null, decoy: false });
  assert.deepEqual(playing[4], { id: 4, face: "X", value: 8, decoy: false });
  assert.deepEqual(finished[2], { id: 2, face: "A", value: 1, decoy: false });
  assert.deepEqual(finished[4], { id: 4, face: "X", value: 8, decoy: true });
  assert.deepEqual(reveal(tiles, []), tiles);
  assert.deepEqual(project(tiles, false), playing);
});
