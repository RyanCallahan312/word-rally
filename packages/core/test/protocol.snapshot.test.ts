import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { DateTime, Effect, Option, Schema, Struct } from "effect";
import { TestSchema } from "effect/testing";
import { expect } from "vitest";

import { decide, lobby, receipt, snapshot } from "../src/game/campaign.ts";
import {
  Command,
  Snapshot,
  commandJson,
  messageJson,
} from "../src/protocol/wire.ts";
import type { MessageData } from "../src/protocol/wire.ts";
import { make } from "../src/puzzle/rack.ts";

const deck = [make(2, "ORANGES", "", [0], "AGE EAR GAS RAN SON ORANGES")];

it.effect("round-trips generated v1 commands through their JSON codec", () =>
  new TestSchema.Asserts(commandJson).verifyRoundTripEffect({
    seed: 741,
    runs: 50,
  })
);

it.effect(
  "round-trips generated v1 snapshots and receipts through the message codec",
  () =>
    new TestSchema.Asserts(messageJson).verifyRoundTripEffect({
      seed: 742,
      runs: 50,
    })
);

// Inspect the exact public JSON, including any extra fields, before decoding.
const capture = Effect.fnUntraced(function* capture(message: MessageData) {
  const json = yield* Schema.encodeEffect(messageJson)(message);
  assert.deepEqual(yield* Schema.decodeEffect(messageJson)(json), message);

  return yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(json);
});

it("defaults versions for local constructors but requires an exact version on the wire", () => {
  const command = Command.cases.StartCampaign.make({
    id: "start",
    campaign: "day",
  });

  const encoded = Schema.encodeSync(commandJson)(command);
  const decode = Schema.decodeUnknownOption(Command);

  assert.equal(command.version, 1);
  assert.deepEqual(Schema.decodeSync(commandJson)(encoded), command);
  assert.ok(Option.isNone(decode(Struct.omit(command, ["version"]))));
  assert.ok(Option.isNone(decode({ ...command, version: 2 })));
});

it.effect(
  "the longest campaign ID leaves room for the level suffix on the wire",
  () =>
    Effect.gen(function* roundIdentifier() {
      const campaign = "a".repeat(80);
      const start = Command.cases.StartCampaign.make({ id: "start", campaign });

      const game = yield* decide(
        lobby(campaign, [{ name: "Kay", online: true, finds: 0, points: 0 }]),
        null,
        start,
        DateTime.fromEpochSeconds(0),
        deck
      );

      const board = snapshot(game.state, 1, DateTime.fromEpochSeconds(1));
      const { round } = board;
      assert.equal(round, `${campaign}.2`);
      expect(yield* capture(board)).toMatchObject({ campaign, round });
      const oversized = `${round}x`;
      assert.ok(!Schema.is(Snapshot)({ ...board, round: oversized }));
      assert.ok(!Schema.is(Command)({ ...start, campaign: `${campaign}x` }));

      const guess = Command.cases.SubmitGuess.make({
        campaign,
        round,
        word: "son",
        id: "guess",
      });

      const next = Command.cases.NextLevel.make({
        campaign,
        round,
        id: "next",
      });

      for (const command of [guess, next]) {
        const json = yield* Schema.encodeEffect(commandJson)(command);
        assert.deepEqual(
          yield* Schema.decodeEffect(commandJson)(json),
          command
        );
        assert.ok(!Schema.is(Command)({ ...command, round: oversized }));
      }

      const credit = yield* decide(
        game.state,
        "Kay",
        guess,
        DateTime.fromEpochSeconds(3)
      );

      assert.equal(credit.outcome, "Scored");
    })
);

it.effect(
  "publishes a redacted countdown and credits only the first scorer on the wire",
  () =>
    Effect.gen(function* firstFinder() {
      const players = ["Kay", "Ren"].map((name) => ({
        name,
        online: true,
        points: 0,
        finds: 0,
      }));

      const fields = { version: 1 as const, campaign: "day" };
      const start = Command.cases.StartCampaign.make({ ...fields, id: "h1" });

      const game = yield* decide(
        lobby("day", players),
        null,
        start,
        DateTime.fromEpochSeconds(10),
        deck
      );

      const board = snapshot(game.state, 4, DateTime.fromEpochSeconds(11));
      expect(yield* capture(board)).toMatchInlineSnapshot(`
        {
          "_tag": "RoomSnapshot",
          "campaign": "day",
          "decoys": 0,
          "end": 103000,
          "level": 2,
          "now": 11000,
          "phase": "Countdown",
          "players": [
            {
              "finds": 0,
              "name": "Kay",
              "online": true,
              "points": 0,
            },
            {
              "finds": 0,
              "name": "Ren",
              "online": true,
              "points": 0,
            },
          ],
          "revision": 4,
          "round": "day.2",
          "score": 0,
          "slots": [],
          "start": 13000,
          "target": 0,
          "tiles": [],
          "total": 0,
          "version": 1,
        }
      `);

      const instant = DateTime.fromEpochSeconds(13);

      const guess = (id: string) =>
        Command.cases.SubmitGuess.make({
          ...fields,
          id,
          round: "day.2",
          word: "son",
        });

      const first = yield* decide(game.state, "Kay", guess("k1"), instant);
      const tie = yield* decide(first.state, "Ren", guess("r1"), instant);
      expect([
        yield* capture(receipt("k1", 5, first)),
        yield* capture(receipt("r1", 5, tie)),
      ]).toMatchInlineSnapshot(`
        [
          {
            "_tag": "CommandResult",
            "finder": "Kay",
            "id": "k1",
            "outcome": "Scored",
            "points": 3,
            "revision": 5,
            "version": 1,
          },
          {
            "_tag": "CommandResult",
            "finder": "Kay",
            "id": "r1",
            "outcome": "Already found",
            "points": 0,
            "revision": 5,
            "version": 1,
          },
        ]
      `);
    })
);
