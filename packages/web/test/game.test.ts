import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Code, Receipt, Snapshot } from "@starter/core/protocol";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";

import { word } from "../src/player/draft.ts";
import { Game } from "../src/room/app.ts";
import { Msg } from "../src/room/model.ts";
import { Signal } from "../src/room/session.ts";

const props = {
  origin: "http://localhost",
  code: "",
  restore: false,
  tab: "tab",
};

const board = (revision = 1) =>
  Signal.Board({
    code: Code.make("ABCD"),
    time: 0,
    player: "June",
    board: Snapshot.make({
      version: 1,
      campaign: "day",
      round: "day.2",
      level: 2,
      phase: "Playing",
      score: 0,
      total: 0,
      target: 25,
      start: 0,
      end: 90_000,
      now: 0,
      revision,
      decoys: 0,
      players: [{ name: "June", points: 0, finds: 0, online: true }],
      tiles: [...(revision === 1 ? "T?AMSRE" : "TEAMSRE")].map((face, id) => ({
        face,
        id,
        value: id === 1 && revision === 1 ? null : 1,
        decoy: false,
      })),
      slots: [],
    }),
  });

it.effect("a shuffled draft survives a reveal and the previous receipt", () =>
  Effect.gen(function* story() {
    const s = yield* Story.make(Game, props);
    s.send(Msg.Code({ value: "abcd" }))
      .send(Msg.Join())
      .send(Msg.Name({ value: "June" }))
      .send(Msg.Join())
      .loaded("room", board());
    s.given({ ...s.model, pending: [{ id: "last", word: "TEAM" }] });
    s.send(Msg.Tap({ id: 1, face: "?" }))
      .send(Msg.Tap({ id: 1, face: "E" }))
      .send(Msg.Shuffle());
    const { order } = s.model.draft;
    s.loaded("room", board(2)).send(Msg.Typed({ value: "EAT" }));
    s.loaded(
      "room",
      Signal.Answer({
        receipt: Receipt.make({
          version: 1,
          id: "last",
          outcome: "Scored",
          revision: 1,
          points: 6,
          finder: "June",
        }),
      })
    );
    assert.equal(word(s.model.draft), "EAT");
    assert.equal(s.model.feedback, "TEAM  +6 pts");
    assert.deepEqual(s.model.draft.order, order);
    s.send(Msg.Undo());
    assert.deepEqual(
      s.model.draft.picked.map((tile) => tile.id),
      [1, 2]
    );
    s.loaded("room", Signal.Retry({ attempt: 1 })).loaded("room", board(3));
    assert.equal(word(s.model.draft), "EA");
  })
);

it.effect("a pasted room code leads to the nickname form", () =>
  Effect.gen(function* scene() {
    const s = yield* HtmlScene.make(Game, props);
    s.type(HtmlLocator.label("Room code"), "abcd").click(
      HtmlLocator.role("button", { name: "Join by code" })
    );
    s.expect(Locator.tag("h2")).toHaveText("Room ABCD");
    s.expect(HtmlLocator.label("Nickname")).toExist();
  })
);
