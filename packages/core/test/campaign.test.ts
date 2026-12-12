import assert from "node:assert/strict";

import { test } from "@effect/vitest";
import { DateTime, Schema } from "effect";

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

const deal = (level = 3) =>
  Game.decide(initial, null, start, at(0), catalog.slice(level - 1, 5)).state;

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

test("scores the worked round, including a tie and an exact target", () => {
  let game = deal();
  assert.deepEqual(view(game).tiles, []);
  assert.equal(submit(game, "TEN", 2999).outcome, "Round closed");

  for (const word of ["TEN", "PEN", "NET"]) {
    game = submit(game, word).state;
  }

  assert.equal(view(game).score, 11);
  assert.equal(view(game).target, 25);
  assert.deepEqual(view(game).tiles[2], {
    face: "?",
    value: null,
    id: 2,
    decoy: false,
  });
  assert.ok(!Schema.encodeSync(messageJson)(view(game)).includes("PLANET"));
  const win = submit(game, "plant");
  assert.equal(win.points, 7);
  assert.equal(view(win.state).tiles[2]?.face, "A");
  const tie = submit(win.state, "PLANT", 3000, "Jay");
  assert.equal(tie.outcome, "Already found");
  assert.equal(tie.finder, "June");
  assert.equal(view(tie.state).score, 18);
  const pass = submit(tie.state, "PLATE").state;
  assert.equal(pass.phase, "Playing");
  assert.equal(view(pass).score, 25);
  assert.equal(submit(pass, "ANT", 78_000).outcome, "Round closed");
  const done = Game.advance(pass, at(78_000));
  assert.equal(done.phase, "Results");
  assert.equal(view(done).slots.filter((slot) => !slot.finder).length, 5);
  assert.equal(view(done).tiles[4]?.decoy, true);
  assert.deepEqual(Game.advance(done, at(90_000)), done);
});

test("reconciles a missed wake, loss, replay and stale alarm", () => {
  const game = deal();
  const playing = Game.advance(game, at(40_499));
  assert.equal(Game.deadline(playing), 40_500);
  assert.equal(view(playing).tiles[2]?.face, "?");
  assert.equal(view(Game.advance(playing, at(40_500))).tiles[2]?.face, "A");
  const loss = Game.advance(game, at(78_000));
  assert.equal(loss.phase, "Final");

  const replay = Game.decide(
    loss,
    null,
    Command.cases.PlayAgain.make(request),
    at(79_000),
    [],
    "night"
  ).state;

  assert.equal(replay.phase, "Lobby");
  assert.equal(replay.campaign, "night");
  assert.deepEqual(Game.advance(replay, at(80_000)), replay);
  assert.equal(submit(replay, "TEN").outcome, "Round closed");
  assert.equal(Game.decide(initial, "Jay", start, at(0)).outcome, "Wrong role");
  assert.equal(
    Game.decide(Game.lobby("day"), null, start, at(0)).outcome,
    "Wait for players"
  );
});

test("requires exact tile multiplicity and rejects broken catalogs", () => {
  const puzzle = make(
    2,
    "LETTERS",
    "",
    [2],
    "LET SET SEE TREE STEEL LETTER LETTERS"
  );

  assert.equal(reveal(puzzle.tiles, "LET")[2]?.hidden, true);
  assert.equal(reveal(puzzle.tiles, "LETTER")[2]?.hidden, false);
  assert.equal(matchTiles(puzzle.tiles, "TTT"), undefined);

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

test("finishes all five perfect boards early with cumulative credit", () => {
  let game = deal(1);
  let instant = 3000;

  for (const puzzle of catalog.slice(0, 5)) {
    for (const word of puzzle.answers) {
      game = submit(game, word, instant, "Jay", puzzle.level).state;
    }

    assert.equal(game.total, game.players[1]?.points);
    assert.equal(game.phase, puzzle.level === 5 ? "Final" : "Results");

    if (puzzle.level < 5) {
      const next = Command.cases.NextLevel.make({
        ...request,
        round: view(game).round,
      });

      game = Game.decide(game, null, next, at(instant)).state;
      assert.equal(view(game).score, 0);
      assert.equal(
        Game.decide(game, null, next, at(instant)).outcome,
        "Round closed"
      );
      instant += 3000;
    }
  }
});

test("provides ten distinct validated racks per level", () => {
  assert.equal(catalog.length, 50);

  for (let level = 1; level <= 5; level += 1) {
    const racks = catalog
      .filter((p) => p.level === level)
      .map((p) =>
        p.tiles
          .map((t) => t.face)
          .toSorted()
          .join("")
      );

    assert.equal(racks.length, 10);
    assert.equal(new Set(racks).size, 10);
  }
});
