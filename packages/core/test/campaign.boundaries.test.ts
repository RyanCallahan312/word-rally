import assert from "node:assert/strict";

import { test } from "@effect/vitest";
import { DateTime, Option, Schema } from "effect";

import * as Game from "../src/game/campaign.ts";
import { Command } from "../src/protocol/wire.ts";
import { catalog } from "../src/puzzle/catalog.ts";

const request = { campaign: "day", version: 1 as const };
const start = Command.cases.StartCampaign.make({ ...request, id: "start" });
const leave = Command.cases.Leave.make({ ...request, id: "leave" });
const replay = Command.cases.PlayAgain.make({ ...request, id: "replay" });
const dealt = DateTime.makeUnsafe(0);
const open = DateTime.makeUnsafe(3000);
const end = DateTime.makeUnsafe(78_000);
const deck = catalog.slice(2, 5);

const lobby = () =>
  Game.lobby("day", [{ name: "Kai", online: true, points: 0, finds: 0 }]);

const countdown = () => Game.decide(lobby(), null, start, dealt, deck).state;

const nextLevel = (round: string) =>
  Command.cases.NextLevel.make({ ...request, id: `next-${round}`, round });

const guess = (word: string) =>
  Command.cases.SubmitGuess.make({
    ...request,
    id: word,
    round: "day.3",
    word,
  });

const playing = (...words: readonly string[]) => {
  let game = Game.advance(countdown(), open);

  for (const word of words) {
    game = Game.decide(game, "Kai", guess(word), open).state;
  }

  return game;
};

const passed = () =>
  Game.advance(playing("TEN", "PEN", "NET", "PLANT", "PLATE"), end);

test("round-trips every persisted phase, including a board with a discovery", () => {
  const stored = Schema.fromJsonString(Game.GameState);
  const encode = Schema.encodeSync(stored);
  const decode = Schema.decodeUnknownSync(stored);
  const round = playing("PLANT");

  for (const game of [
    lobby(),
    countdown(),
    round,
    passed(),
    Game.advance(round, end),
    Game.expire(round),
  ]) {
    assert.deepEqual(decode(encode(game)), game, game.phase);
  }
});

test("rejects damaged persisted state before resuming the game", () => {
  const read = Schema.decodeUnknownOption(Game.GameState);
  const game = playing("TEN");

  for (const invalid of [
    { ...lobby(), campaign: "" },
    { ...game, phase: "Unknown" },
    { ...game, score: 3.5 },
    { ...game, finds: [{ word: "TEN" }] },
    { ...game, deck: [{ ...deck[1], answers: [] }] },
  ]) {
    assert.ok(Option.isNone(read(invalid)));
  }
});

test("a host departure erases the board and prevents stale commands from reviving it", () => {
  const result = Game.decide(playing("PLANT"), null, leave, open);
  const { state } = result;
  assert.equal(result.outcome, "Left");
  assert.deepEqual(state, {
    campaign: "day",
    phase: "Expired",
    players: [],
    total: 0,
  });
  assert.equal(Game.deadline(state), undefined);
  assert.deepEqual(Game.advance(state, end), state);
  const board = Game.snapshot(state, 8, end);
  assert.equal(board.phase, "Expired");
  assert.deepEqual(board.slots, []);
  assert.deepEqual(board.tiles, []);

  for (const command of [start, replay, guess("PEN")]) {
    const rejected = Game.decide(state, null, command, end, deck, "night");
    assert.equal(rejected.outcome, "Round closed");
    assert.deepEqual(rejected.state, state);
    assert.equal(Game.receipt(command.id, 8, rejected).id, command.id);
  }
});

test("host controls require the right phase, deck and round identity", () => {
  assert.deepEqual(Game.lobby("day").players, []);
  const room = lobby();
  assert.equal(Game.decide(room, null, start, dealt).outcome, "Round closed");
  const round = playing("TEN");

  for (const command of [start, nextLevel("day.3"), replay]) {
    const rejected = Game.decide(round, null, command, open, deck, "night");
    assert.equal(rejected.outcome, "Round closed");
    assert.deepEqual(rejected.state, round);
  }

  const stale = Game.decide(passed(), null, nextLevel("day.2"), end);
  assert.equal(stale.outcome, "Round closed");
  assert.equal(stale.state.phase, "Results");
  const final = Game.advance(round, end);
  assert.equal(final.phase, "Final");
  assert.equal(Game.decide(final, null, replay, end).outcome, "Round closed");
});

test("a delayed host departure from the previous campaign cannot end the replay", () => {
  const final = Game.advance(playing("TEN"), end);
  const night = Game.decide(final, null, replay, end, [], "night").state;
  assert.equal(night.campaign, "night");
  const stale = Game.decide(night, null, leave, end);
  assert.deepEqual(stale.state, night);
  const receipt = Game.receipt(leave.id, 17, stale);
  assert.equal(receipt.outcome, "Round closed");
  assert.equal(receipt.id, "leave");
  assert.equal(receipt.revision, 17);
});

test("reveals the decoy count but rejects playable words outside the answer list", () => {
  const round = playing();
  const board = Game.snapshot(round, 2, open);
  assert.equal(board.decoys, 1);
  assert.ok(board.tiles.every((tile) => !tile.decoy));
  const miss = Game.decide(round, "Kai", guess("APE"), open);
  assert.equal(miss.outcome, "Outside puzzle");
  assert.deepEqual(miss.state, round);
});
