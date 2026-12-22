import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Effect, Option, Result, Schema, SchemaIssue, Struct } from "effect";
import { TestSchema } from "effect/testing";

import {
  Difficulty,
  Piece,
  Puzzle,
  RoundPuzzle,
  difficulty,
  levels,
  make,
  project,
  reveal,
} from "../src/puzzle/rack.ts";

const isSchemaFailure = Schema.is(
  Schema.Struct({ cause: Schema.declare(SchemaIssue.isIssue) })
);

it.effect(
  "generates physical pieces and rejects a missing visibility flag",
  () =>
    Effect.gen(function* pieceCodec() {
      const piece = new TestSchema.Asserts(Piece);
      piece.arbitrary().verifyGeneration({ seed: 537, runs: 50 });
      yield* piece
        .decoding()
        .failEffect(
          { face: "A", decoy: false },
          'Missing key\n  at ["hidden"]'
        );
    })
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
    {
      minSize: 5,
      maxSize: 6,
      minDecoys: 0,
      maxDecoys: 0,
      hidden: 0,
      seconds: 90,
      percent: 35,
    },
    {
      minSize: 6,
      maxSize: 7,
      minDecoys: 0,
      maxDecoys: 0,
      hidden: 1,
      seconds: 90,
      percent: 40,
    },
    {
      minSize: 7,
      maxSize: 8,
      minDecoys: 1,
      maxDecoys: 1,
      hidden: 1,
      seconds: 75,
      percent: 45,
    },
    {
      minSize: 8,
      maxSize: 9,
      minDecoys: 1,
      maxDecoys: 1,
      hidden: 2,
      seconds: 75,
      percent: 50,
    },
    {
      minSize: 9,
      maxSize: 9,
      minDecoys: 0,
      maxDecoys: 2,
      hidden: 2,
      seconds: 60,
      percent: 55,
    },
  ]);

  const five = make(
    1,
    "SPORT",
    "",
    [],
    "POST SORT PORT STOP SPOT TOPS PROS SPORT"
  );

  assert.ok(Schema.is(Puzzle)(five));

  const nine = make(
    5,
    "BEAUTIFUL",
    "",
    [0, 4],
    "LIFE FILE LEFT BLUE ABLE LATE FLAT FUEL BEAUTIFUL"
  );

  assert.ok(Schema.is(Puzzle)(nine));

  const levelFourMax = make(
    4,
    "PAINTERSQ",
    "Q",
    [0, 3],
    "PAIN RAIN PART TRAP TRIP PAIR PAINT TRAIN PAINTERS"
  );

  assert.ok(Schema.is(Puzzle)(levelFourMax));

  const levelFiveOneDecoy = make(
    5,
    "PAINTERSQ",
    "Q",
    [0, 3],
    "PAIN RAIN PART TRAP TRIP PAIR PAINT TRAIN PAINTERS"
  );

  assert.ok(Schema.is(Puzzle)(levelFiveOneDecoy));

  for (const invalidRule of [
    {
      minSize: 7,
      maxSize: 6,
      minDecoys: 0,
      maxDecoys: 0,
      hidden: 0,
      seconds: 90,
      percent: 35,
    },
    {
      minSize: 6,
      maxSize: 7,
      minDecoys: 2,
      maxDecoys: 1,
      hidden: 0,
      seconds: 90,
      percent: 35,
    },
    {
      minSize: 5,
      maxSize: 6,
      minDecoys: 0,
      maxDecoys: 2,
      hidden: 4,
      seconds: 90,
      percent: 35,
    },
    {
      minSize: 5,
      maxSize: 6,
      minDecoys: 0,
      maxDecoys: 0,
      hidden: 0,
      seconds: 0,
      percent: 35,
    },
    {
      minSize: 5,
      maxSize: 6,
      minDecoys: 0,
      maxDecoys: 0,
      hidden: 0,
      seconds: 90,
      percent: 101,
    },
  ]) {
    assert.ok(!Schema.is(Difficulty)(invalidRule));
  }

  for (const [level, rack, decoys, hidden, words] of [
    [1, "STOP", "", [], "OPT POT SOT TOP POS SOP STOP"],
    [1, "STREAMS", "", [], "ART ARM MAT RAM RAT STREAM STREAMS"],
    [1, "SPORTX", "X", [], "POST SORT PORT STOP SPOT SPORT"],
    [2, "SPORT", "", [0], "POST SORT PORT STOP SPOT SPORT"],
    [3, "SPORTX", "X", [0], "POST SORT PORT STOP SPOT SPORT"],
    [3, "TPALXENZ", "XZ", [2], "ANT NET PEN TEN LEAP PLANET"],
    [4, "KITCHEN", "", [0, 3], "HIT ICE NET HEN KIN KITCHEN"],
    [4, "KITCHENZX", "ZX", [0, 3], "HIT ICE NET HEN KIN KITCHEN"],
    [5, "KITCHENZ", "Z", [0, 3], "HIT ICE NET HEN KIN KITCHEN"],
    [5, "STREAMQXZ", "QXZ", [0, 2], "ART ARM MAT RAM RAT STREAM"],
  ] as const) {
    assert.throws(
      () => make(level, rack, decoys, hidden, words),
      isSchemaFailure
    );
  }

  assert.ok(Option.isSome(difficulty(1)));
  assert.ok(Option.isNone(difficulty(6)));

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
    "STREAM".split("")
  );
  assert.equal(puzzle.level, 1);
  assert.equal(puzzle.percent, 35);
  assert.equal(puzzle.seconds, 90);
});

it("accepts six through sixteen distinct uppercase board answers plus disjoint playable Scrabble extras", () => {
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
  assert.ok(Schema.is(Puzzle)({ ...rack, extras: ["MARE", "ERA"] }));

  const withExtras = make(
    3,
    "TPALXEN",
    "X",
    [2],
    "ANT NET PEN TEN LEAP PLANET",
    "APE EAT PAT PLATE"
  );

  assert.deepEqual(withExtras.extras, ["APE", "EAT", "PAT", "PLATE"]);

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

  for (const extras of [
    ["AT"],
    ["ape"],
    ["ANT"],
    ["AXE"],
    ["EEL"],
    ["APE", "APE"],
  ]) {
    assert.ok(
      !Schema.is(RoundPuzzle)({ ...withExtras, extras }),
      extras.join(" ")
    );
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

it("exposes hidden faces and decoy flags together at the two-thirds reveal and round close", () => {
  const { tiles } = make(3, "TPALXEN", "X", [2], "ANT NET PEN TEN LEAP PLANET");
  const playing = project(tiles, false);
  const revealed = project(reveal(tiles), false, true);
  const finished = project(tiles, true);
  assert.deepEqual(playing[2], { id: 2, face: "?", value: null, decoy: false });
  assert.deepEqual(playing[4], { id: 4, face: "X", value: 8, decoy: false });
  assert.deepEqual(revealed[2], { id: 2, face: "A", value: 1, decoy: false });
  assert.deepEqual(revealed[4], { id: 4, face: "X", value: 8, decoy: true });
  assert.deepEqual(finished[2], { id: 2, face: "A", value: 1, decoy: false });
  assert.deepEqual(finished[4], { id: 4, face: "X", value: 8, decoy: true });
  assert.deepEqual(reveal(tiles, []), tiles);
  assert.deepEqual(project(tiles, false), playing);
});
