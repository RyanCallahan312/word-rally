import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { lobby, snapshot } from "@word-rally/core/game";
import { Code, Receipt, Snapshot } from "@word-rally/core/protocol";
import { DateTime, Effect } from "effect";
import { HtmlCommand } from "effect/ui/html";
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
      tiles: (revision === 1 ? "T?AMSRE" : "TEAMSRE")
        .split("")
        .map((face, id) => ({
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
      .resolve(HtmlCommand.Focus, { found: true })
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
    s.loaded("room", board(2), { waiting: true }).loaded("room", board(3));
    assert.equal(word(s.model.draft), "EA");
  })
);

it.effect(
  "a revealed tile closes its picker and rejects a late alphabet tap",
  () =>
    Effect.gen(function* reveal() {
      const s = yield* Story.make(Game, { ...props, restore: true });

      s.loaded("room", board())
        .send(Msg.Tap({ id: 0, face: "T" }))
        .send(Msg.Shuffle())
        .send(Msg.Tap({ id: 1, face: "?" }))
        .loaded("room", board());

      const { order, picker } = s.model.draft;
      assert.equal(picker, 1);

      s.loaded("room", board(2));
      assert.equal(s.model.draft.picker, null);
      assert.deepEqual(s.model.draft.order, order);
      s.send(Msg.Tap({ id: 1, face: "Z" }));
      assert.equal(word(s.model.draft), "T");
      s.send(Msg.Tap({ id: 1, face: "E" }));
      assert.equal(word(s.model.draft), "TE");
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

it.effect(
  "the host sees lobby readiness before scores and needs at least one online player",
  () =>
    Effect.gen(function* roster() {
      const host = yield* HtmlScene.make(Game, { ...props, restore: true });
      const start = HtmlLocator.role("button", { name: "Start game →" });
      const current = board();

      const ready = { name: "June", online: true, points: 0, finds: 0 };
      const away = { name: "Pat", online: false, points: 0, finds: 0 };
      const now = DateTime.fromEpochSeconds(0);

      const display = (next: typeof Snapshot.Type) =>
        Signal.Board({
          player: null,
          time: 0,
          code: current.code,
          board: next,
        });

      host
        .loaded("room", display(snapshot(lobby("day"), 1, now)))
        .expect(Locator.text("Waiting for players"))
        .toExist()
        .expect(start)
        .toBeDisabled()
        .loaded("room", display(snapshot(lobby("day", [away]), 2, now)))
        .expect(Locator.text("Your team · 1/8"))
        .toExist()
        .expect(Locator.text("Waiting for players"))
        .toExist()
        .expect(start)
        .toBeDisabled()
        .loaded("room", display(snapshot(lobby("day", [ready, away]), 3, now)))
        .expect(Locator.text("Ready"))
        .toExist()
        .expect(Locator.text("Offline"))
        .toExist()
        .expect(Locator.text("Waiting for players"))
        .toBeAbsent()
        .expect(start)
        .toBeDisabled(false)
        .loaded(
          "room",
          display(
            Snapshot.make({
              ...current.board,
              phase: "Results",
              revision: 4,
              target: 8,
              score: 8,
              total: 8,
              players: [{ ...ready, points: 8, finds: 2 }, away],
            })
          )
        )
        .expect(Locator.text("Ready"))
        .toBeAbsent()
        .expect(Locator.text("Offline"))
        .toBeAbsent()
        .expect(Locator.text("2 found · 8 pts"))
        .toExist();
    })
);

it.effect(
  "the host keeps 16 cards and summarizes the latest bonus finds first",
  () =>
    Effect.gen(function* hostBonus() {
      const host = yield* HtmlScene.make(Game, { ...props, restore: true });
      const base = board(2);

      const slots =
        "ART EAR EAT ERA MAT MET RAT SAT SEA SET TAR TEA ARM RAM STAR TEAM STEAM MEAT TEAMS"
          .split(" ")
          .map((answer) => ({
            word: answer,
            length: answer.length,
            finder: "June",
            points: answer.length,
          }));

      host
        .loaded(
          "room",
          Signal.Board({
            code: base.code,
            player: null,
            time: 0,
            board: Snapshot.make({ ...base.board, slots }),
          })
        )
        .expect(Locator.className("slot"))
        .toHaveCount(16)
        .expect(Locator.className("bonus"))
        .toHaveText("+3 bonus · TEAMS +5 · MEAT +4");
    })
);

it.effect(
  "the phone can finish picking a hidden letter after an unrelated board update",
  () =>
    Effect.gen(function* pick() {
      const phone = yield* HtmlScene.make(Game, { ...props, restore: true });
      const current = board();

      const changed = Signal.Board({
        code: current.code,
        player: current.player,
        time: 1000,
        board: Snapshot.make({
          ...current.board,
          revision: 2,
          now: 1000,
          score: 3,
        }),
      });

      const picker = Locator.text("Try a letter");
      phone
        .loaded("room", current)
        .click(HtmlLocator.label("Mystery letter"))
        .expect(picker)
        .toExist()
        .loaded("room", changed)
        .expect(picker)
        .toExist()
        .click(HtmlLocator.role("button", { name: "E" }))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(picker)
        .toBeAbsent()
        .expect(HtmlLocator.label("Your guess"))
        .toHaveValue("E");
    })
);

it.effect(
  "displays the minimum word length from board slots and lets feedback override it",
  () =>
    Effect.gen(function* hint() {
      const phone = yield* HtmlScene.make(Game, { ...props, restore: true });
      const base = board();

      const fourLetterBoard = Signal.Board({
        code: base.code,
        player: base.player,
        time: 0,
        board: Snapshot.make({
          ...base.board,
          decoys: 1,
          slots: [
            { word: null, length: 4, finder: null, points: 0 },
            { word: null, length: 5, finder: null, points: 0 },
            { word: null, length: 6, finder: null, points: 0 },
          ],
        }),
      });

      const threeLetterBoard = Signal.Board({
        code: base.code,
        player: base.player,
        time: 1000,
        board: Snapshot.make({
          ...base.board,
          revision: 2,
          decoys: 0,
          slots: [
            { word: null, length: 3, finder: null, points: 0 },
            { word: null, length: 4, finder: null, points: 0 },
          ],
        }),
      });

      const status = HtmlLocator.role("status");

      phone
        .loaded("room", fourLetterBoard)
        .expect(status)
        .toHaveText("4+ letters · 1 decoy")
        .loaded("room", threeLetterBoard)
        .expect(status)
        .toHaveText("3+ letters · 0 decoys")
        .loaded("room", board(3))
        .expect(status)
        .toHaveText("3+ letters · 0 decoys")
        .loaded("room", board(3), { waiting: true })
        .expect(status)
        .toHaveText("Reconnecting…");
    })
);

it.effect(
  "highlights revealed decoys on the phone rack at the two-thirds reveal and ignores them when typing",
  () =>
    Effect.gen(function* phoneDecoy() {
      const phone = yield* HtmlScene.make(Game, { ...props, restore: true });
      const base = board();

      const hiddenDecoyBoard = Signal.Board({
        code: base.code,
        player: base.player,
        time: 0,
        board: Snapshot.make({
          ...base.board,
          revision: 1,
          decoys: 1,
          tiles: [
            { id: 0, face: "P", value: 3, decoy: false },
            { id: 1, face: "A", value: 1, decoy: false },
            { id: 2, face: "N", value: 1, decoy: false },
            { id: 3, face: "X", value: 8, decoy: false },
          ],
        }),
      });

      const revealedDecoyBoard = Signal.Board({
        code: base.code,
        player: base.player,
        time: 60_000,
        board: Snapshot.make({
          ...base.board,
          revision: 2,
          decoys: 1,
          tiles: [
            { id: 0, face: "P", value: 3, decoy: false },
            { id: 1, face: "A", value: 1, decoy: false },
            { id: 2, face: "N", value: 1, decoy: false },
            { id: 3, face: "X", value: 8, decoy: true },
          ],
        }),
      });

      const revealedTile = HtmlLocator.role("button", { name: "X · Decoy" });

      phone
        .loaded("room", hiddenDecoyBoard)
        .expect(HtmlLocator.role("button", { name: "X · 8 points" }))
        .toBeDisabled(false)
        .loaded("room", revealedDecoyBoard)
        .expect(revealedTile)
        .toBeDisabled()
        .expect(revealedTile)
        .toHaveText("X Decoy")
        .type(HtmlLocator.label("Your guess"), "PAX")
        .expect(HtmlLocator.label("Your guess"))
        .toHaveValue("PA");
    })
);
