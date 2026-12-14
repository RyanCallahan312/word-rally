import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { DateTime, Effect, Option, Schema, Struct } from "effect";

import * as Game from "../src/game/campaign.ts";
import { Command, messageJson } from "../src/protocol/wire.ts";
import { catalog } from "../src/puzzle/catalog.ts";
import { make, matchTiles, reveal } from "../src/puzzle/rack.ts";
import { target } from "../src/scoring/points.ts";

const at = (ms: number) => DateTime.makeUnsafe(ms);

const initial = Game.lobby(
  "day",
  ["June", "Jay"].map((name) => ({ name, online: true, points: 0, finds: 0 }))
);

const request = { version: 1 as const, campaign: "day", id: "host" };
const start = Command.cases.StartCampaign.make(request);

const workedDeck = [
  make(
    1,
    "STREAM",
    "",
    [],
    "ART ARM MAT RAM RAT SEA SET STAR TEAM STEAM STREAM"
  ),
  make(
    2,
    "ORANGES",
    "",
    [0],
    "AGE EAR GAS RAG RAN SON ROSE GEAR RANGE ORANGE ORANGES"
  ),
  make(
    3,
    "TPALXEN",
    "X",
    [2],
    "ANT NET PEN TEN LEAP PANE PLANE PLANT PLATE PLANET"
  ),
  make(
    4,
    "KITCHENZ",
    "Z",
    [0, 3],
    "HIT ICE NET HEN KIN TEN TIN INK HINT NECK THIN KITCHEN"
  ),
  make(
    5,
    "PICTUREXZ",
    "XZ",
    [2, 4],
    "CUT CUP PIE PET TIE PIT TIP CURE RICE TRIP PRICE PICTURE"
  ),
];

const deal = (level = 3) =>
  Game.decide(initial, null, start, at(0), workedDeck.slice(level - 1, 5)).pipe(
    Effect.map(Struct.get("state"))
  );

const submit = (
  game: Game.State,
  word: string,
  instant = 3000,
  player = "June",
  level = 3
) =>
  Game.decide(
    game,
    player,
    Command.cases.SubmitGuess.make({ ...request, round: `day.${level}`, word }),
    at(instant)
  );

const view = (game: Game.State) => Game.snapshot(game, 1, at(3000));

it.effect("scores the worked round, including a tie and an exact target", () =>
  Effect.gen(function* score() {
    let game = yield* deal();
    assert.deepEqual(view(game).tiles, []);
    assert.equal((yield* submit(game, "TEN", 2999)).outcome, "Round closed");

    for (const word of ["TEN", "PEN", "NET"]) {
      game = (yield* submit(game, word)).state;
    }

    assert.equal(view(game).score, 11);
    assert.equal(view(game).target, 25);
    assert.deepEqual(view(game).tiles[2], {
      face: "?",
      value: null,
      id: 2,
      decoy: false,
    });
    const json = yield* Schema.encodeEffect(messageJson)(view(game));
    assert.ok(!json.includes("PLANET"));
    const win = yield* submit(game, "plant");
    assert.equal(win.points, 7);
    assert.equal(view(win.state).tiles[2]?.face, "A");
    assert.equal(Game.deadline(win.state), 78_000);
    const tie = yield* submit(win.state, "PLANT", 3000, "Jay");
    assert.equal(tie.outcome, "Already found");
    assert.equal(tie.finder, "June");
    assert.equal(view(tie.state).score, 18);
    const pass = (yield* submit(tie.state, "PLATE")).state;
    assert.equal(pass.phase, "Playing");
    assert.equal(view(pass).score, 25);
    assert.equal((yield* submit(pass, "ANT", 78_000)).outcome, "Round closed");
    const done = yield* Game.advance(pass, at(78_000));
    assert.equal(done.phase, "Results");
    assert.equal(view(done).slots.filter((slot) => !slot.finder).length, 5);
    assert.equal(view(done).tiles[4]?.decoy, true);
    assert.deepEqual(yield* Game.advance(done, at(90_000)), done);
  })
);

it.effect("reconciles a missed wake, loss, replay and stale alarm", () =>
  Effect.gen(function* reconcile() {
    const game = yield* deal();
    const playing = yield* Game.advance(game, at(40_499));
    assert.equal(Game.deadline(playing), 40_500);
    assert.equal(view(playing).tiles[2]?.face, "?");
    assert.equal(
      view(yield* Game.advance(playing, at(40_500))).tiles[2]?.face,
      "A"
    );
    const loss = yield* Game.advance(game, at(78_000));
    assert.equal(loss.phase, "Final");

    const { state: replay } = yield* Game.decide(
      loss,
      null,
      Command.cases.PlayAgain.make(request),
      at(79_000),
      [],
      "night"
    );

    assert.equal(replay.phase, "Lobby");
    assert.equal(replay.campaign, "night");
    assert.deepEqual(yield* Game.advance(replay, at(80_000)), replay);
    assert.equal((yield* submit(replay, "TEN")).outcome, "Round closed");
    assert.equal(
      (yield* Game.decide(initial, "Jay", start, at(0))).outcome,
      "Wrong role"
    );
    assert.equal(
      (yield* Game.decide(Game.lobby("day"), null, start, at(0))).outcome,
      "Wait for players"
    );
  })
);

it("requires exact tile multiplicity and rejects broken catalogs", () => {
  const puzzle = make(
    2,
    "LETTERS",
    "",
    [2],
    "LET SET SEE TREE STEEL LETTER LETTERS"
  );

  const short = matchTiles(puzzle.tiles, "LET");
  const long = matchTiles(puzzle.tiles, "LETTER");
  assert.ok(Option.isSome(short) && Option.isSome(long));
  assert.equal(reveal(puzzle.tiles, short.value)[2]?.hidden, true);
  assert.equal(reveal(puzzle.tiles, long.value)[2]?.hidden, false);
  assert.ok(Option.isNone(matchTiles(puzzle.tiles, "TTT")));

  for (const words of [
    "ANT NET PEN TEN LEAP pane PANE PLANE PLANT PLATE PLANET",
    "ANT NET PEN TEN LEAP PANE EEL",
    "ANT NET PEN TEN LEAP PANE AXE",
    "ANT NET PEN",
  ]) {
    assert.throws(() => make(3, "TPALXEN", "X", [2], words));
  }

  assert.equal(target(["QUIZ"], 35), 8);
});

it.effect("finishes all five perfect boards early with cumulative credit", () =>
  Effect.gen(function* complete() {
    let game = yield* deal(1);
    let instant = 3000;

    for (const puzzle of workedDeck) {
      for (const word of puzzle.answers) {
        game = (yield* submit(game, word, instant, "Jay", puzzle.level)).state;
      }

      assert.equal(game.total, game.players[1]?.points);
      assert.equal(game.phase, puzzle.level === 5 ? "Final" : "Results");

      if (puzzle.level < 5) {
        const next = Command.cases.NextLevel.make({
          ...request,
          round: view(game).round,
        });

        game = (yield* Game.decide(game, null, next, at(instant))).state;
        assert.equal(view(game).score, 0);
        assert.equal(
          (yield* Game.decide(game, null, next, at(instant))).outcome,
          "Round closed"
        );
        instant += 3000;
      }
    }
  })
);

it("provides fifty distinct validated racks per level with 4+ letter answers across 5-9 letter words", () => {
  assert.equal(catalog.length, 250);
  assert.deepEqual(
    catalog.slice(0, 5).map((p) => p.level),
    [1, 2, 3, 4, 5]
  );
  assert.equal(catalog[0]?.tiles.length, 6);

  const playableLengths = new Map<number, number>();
  const globalPlayable = new Set<string>();

  for (let level = 1; level <= 5; level += 1) {
    const levelPuzzles = catalog.filter((p) => p.level === level);
    assert.equal(levelPuzzles.length, 50);

    const playableRacks = levelPuzzles.map((p) =>
      p.tiles
        .filter((t) => !t.decoy)
        .map((t) => t.face)
        .toSorted()
        .join("")
    );

    assert.equal(new Set(playableRacks).size, 50);

    for (const bag of playableRacks) {
      assert.ok(!globalPlayable.has(bag), `Duplicate playable bag ${bag}`);
      globalPlayable.add(bag);
    }

    for (const puzzle of levelPuzzles) {
      assert.ok(puzzle.answers.length >= 8 && puzzle.answers.length <= 16);
      assert.ok(puzzle.answers.every((word) => word.length >= 4));

      const playable = puzzle.tiles.filter((tile) => !tile.decoy).length;
      playableLengths.set(playable, (playableLengths.get(playable) ?? 0) + 1);
    }
  }

  for (const length of [5, 6, 7, 8, 9]) {
    assert.ok(
      (playableLengths.get(length) ?? 0) > 0,
      `length ${String(length)}`
    );
  }

  const core =
    (playableLengths.get(6) ?? 0) +
    (playableLengths.get(7) ?? 0) +
    (playableLengths.get(8) ?? 0);

  const edges = (playableLengths.get(5) ?? 0) + (playableLengths.get(9) ?? 0);

  assert.ok(core > edges * 5);
});
