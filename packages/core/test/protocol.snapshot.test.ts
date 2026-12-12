import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { DateTime, Schema } from "effect";
import { expect } from "vitest";

import { decide, lobby, receipt, snapshot } from "../src/game/campaign.ts";
import { Command, messageJson } from "../src/protocol/wire.ts";
import type { MessageData } from "../src/protocol/wire.ts";
import { make } from "../src/puzzle/rack.ts";

// Inspect the exact public JSON, including any extra fields, before decoding.
const capture = (message: MessageData) => {
  const json = Schema.encodeSync(messageJson)(message);
  assert.deepEqual(Schema.decodeSync(messageJson)(json), message);

  return Schema.decodeSync(Schema.fromJsonString(Schema.Json))(json);
};

it("publishes a redacted countdown and credits only the first scorer on the wire", () => {
  const players = ["Kay", "Ren"].map((name) => ({
    name,
    online: true,
    points: 0,
    finds: 0,
  }));

  const fields = { version: 1 as const, campaign: "day" };
  const start = Command.cases.StartCampaign.make({ ...fields, id: "h1" });

  const game = decide(
    lobby("day", players),
    null,
    start,
    DateTime.fromEpochSeconds(10),
    [make(2, "ORANGES", "", [0], "AGE EAR GAS RAN SON ORANGES")]
  );

  expect(capture(snapshot(game.state, 4, DateTime.fromEpochSeconds(11))))
    .toMatchInlineSnapshot(`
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

  const first = decide(game.state, "Kay", guess("k1"), instant);
  const tie = decide(first.state, "Ren", guess("r1"), instant);
  expect([capture(receipt("k1", 5, first)), capture(receipt("r1", 5, tie))])
    .toMatchInlineSnapshot(`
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
});
