import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Code, Command, Snapshot } from "@word-rally/core/protocol";
import { Effect } from "effect";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { Game } from "../src/room/app.ts";
import { Send, Sent, Signal } from "../src/room/session.ts";

const props = {
  origin: "https://game.test",
  code: "",
  restore: true,
  tab: "phone",
};

const tiles = [
  { id: 0, face: "T", value: 1, decoy: false },
  { id: 1, face: "?", value: null, decoy: false },
  { id: 2, face: "A", value: 3, decoy: false },
  { id: 3, face: "X", value: 8, decoy: true },
];

const frame = (board: Partial<typeof Snapshot.Type> = {}) =>
  Signal.Board({
    code: Code.make("ABCD"),
    player: "June",
    time: 0,
    board: Snapshot.make({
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
      revision: 1,
      decoys: 1,
      players: [{ name: "June", points: 0, finds: 0, online: true }],
      tiles,
      slots: [],
      ...board,
    }),
  });

const button = (name: string | RegExp) => HtmlLocator.role("button", { name });

it.effect(
  "phone exposes guess semantics, accessible racks and validated actions",
  () =>
    Effect.gen(function* actions() {
      const phone = yield* HtmlScene.make(Game, props);
      const field = HtmlLocator.label("Your guess");
      const send = button("Send");
      const tileT = button("T · 1 point");
      const tileA = button("A · 3 points");
      const mystery = HtmlLocator.label("Mystery letter");
      const decoy = HtmlLocator.label("X · Decoy");
      const undo = Locator.inside(Locator.className("tools"), button("Undo"));
      const clear = Locator.inside(Locator.className("tools"), button("Clear"));

      const shuffle = Locator.inside(
        Locator.className("tools"),
        button("Shuffle")
      );

      const rackButtons = Locator.inside(
        Locator.className("rack"),
        HtmlLocator.role("button")
      );

      const rackNames = () =>
        phone
          .all(rackButtons)
          .map((node) => HtmlLocator.nameOf(phone.root, node));

      const action = Command.cases.SubmitGuess.make({
        campaign: "day",
        round: "day.2",
        id: "phone.1",
        word: "TEA",
      });

      phone
        .loaded("room", frame())
        .expect(
          Locator.and(Locator.className("phone"), Locator.className("card"))
        )
        .toExist()
        .expect(
          Locator.inside(
            Locator.className("stats"),
            Locator.text("Lv 2", { exact: true })
          )
        )
        .toExist()
        .expect(Locator.and(Locator.className("compose"), Locator.tag("form")))
        .toExist()
        .expect(
          Locator.and(
            Locator.className("feedback"),
            Locator.attr("role", "status")
          )
        )
        .toHaveText("3+ letters · 1 decoy")
        .expect(field)
        .toHaveAttributes({
          "aria-label": "Your guess",
          type: "text",
          placeholder: "Type or tap",
          autocapitalize: "characters",
          autocomplete: "off",
          autocorrect: "off",
          spellcheck: "false",
          enterkeyhint: "send",
        })
        .expect(Locator.and(tileT, Locator.className("tile")))
        .toExist()
        .expect(tileT)
        .toHaveText("T 1")
        .expect(tileT)
        .toBeDisabled(false)
        .expect(tileA)
        .toHaveText("A 3")
        .expect(mystery)
        .toHaveText("?")
        .expect(mystery)
        .toBeDisabled(false)
        .expect(Locator.and(decoy, Locator.className("decoy")))
        .toExist()
        .expect(decoy)
        .toHaveText("X Decoy")
        .expect(decoy)
        .toBeDisabled()
        .expect(Locator.and(send, Locator.className("primary")))
        .toHaveAttribute("type", "submit")
        .expect(send)
        .toBeDisabled()
        .click(tileT)
        .expect(field)
        .toHaveValue("T")
        .expect(tileT)
        .toBeDisabled()
        .click(undo)
        .expect(field)
        .toHaveValue("")
        .expect(tileT)
        .toBeDisabled(false)
        .type(field, "TE")
        .expect(field)
        .toHaveValue("TE")
        .expect(send)
        .toBeDisabled()
        .type(field, "TEA")
        .expect(field)
        .toHaveValue("TEA")
        .expect(send)
        .toBeDisabled(false)
        .click(clear)
        .expect(field)
        .toHaveValue("")
        .expect(send)
        .toBeDisabled()
        .type(field, "TEA")
        .expect(field)
        .toHaveValue("TEA");

      const before = rackNames();
      phone
        .click(shuffle)
        .expect(field)
        .toHaveValue("TEA")
        .expect(send)
        .toBeDisabled(false);
      const after = rackNames();

      assert.notDeepEqual(after, before);
      assert.deepEqual(after.toSorted(), before.toSorted());

      phone
        .click(send)
        .expectExact(Send.make({ action }), HtmlCommand.Focus)
        .resolve(Send, Sent.Sent({ id: action.id, ok: true }))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(field)
        .toHaveValue("")
        .expect(send)
        .toBeDisabled();
    })
);

it.effect(
  "mystery picker selects or dismisses letters through its accessible controls",
  () =>
    Effect.gen(function* picker() {
      const phone = yield* HtmlScene.make(Game, props);
      const field = HtmlLocator.label("Your guess");
      const mystery = HtmlLocator.label("Mystery letter");
      const title = HtmlLocator.role("heading", { name: "Try a letter" });
      const cancel = button("Cancel");
      const letters = button(/^[A-Z]$/u);

      phone
        .loaded("room", frame())
        .type(field, "T")
        .expect(field)
        .toHaveValue("T")
        .click(mystery)
        .expect(
          Locator.and(Locator.className("picker"), Locator.className("card"))
        )
        .toExist()
        .expect(title)
        .toExist()
        .expect(Locator.inside(Locator.className("alphabet"), letters))
        .toHaveCount(26)
        .expect(Locator.and(cancel, Locator.className("link")))
        .toExist()
        .click(cancel)
        .expect(title)
        .toBeAbsent()
        .expect(field)
        .toHaveValue("T")
        .keydown(field, "Escape")
        .expectIgnored()
        .click(mystery)
        .expect(title)
        .toExist()
        .keydown(field, "Escape")
        .expect(title)
        .toBeAbsent()
        .expect(field)
        .toHaveValue("T")
        .click(mystery)
        .click(button("E"))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(title)
        .toBeAbsent()
        .expect(field)
        .toHaveValue("TE");
    })
);

it.effect("personal panel shows only this player's finds and points", () =>
  Effect.gen(function* personal() {
    const phone = yield* HtmlScene.make(Game, props);
    const panel = Locator.className("personal");

    const yours = frame({
      score: 10,
      players: [
        { name: "Kai", points: 3, finds: 1, online: true },
        { name: "June", points: 7, finds: 2, online: true },
      ],
      slots: [
        { length: 3, word: "TEA", finder: "June", points: 3 },
        { length: 3, word: "ATE", finder: "Kai", points: 3 },
        { length: 3, word: "EAT", finder: "June", points: 4 },
        { length: 3, word: null, finder: null, points: 0 },
      ],
    });

    const others = frame({
      revision: 2,
      score: 3,
      players: [{ name: "Kai", points: 3, finds: 1, online: true }],
      slots: [{ length: 3, word: "ATE", finder: "Kai", points: 3 }],
    });

    phone
      .loaded("room", yours)
      .expect(Locator.and(Locator.tag("main"), Locator.className("controller")))
      .toExist()
      .expect(
        Locator.inside(panel, Locator.text("June · 7 pts", { exact: true }))
      )
      .toExist()
      .expect(Locator.inside(panel, Locator.text("TEA · EAT", { exact: true })))
      .toExist()
      .expect(Locator.inside(panel, Locator.text("ATE", { exact: true })))
      .toBeAbsent()
      .expect(
        Locator.inside(
          panel,
          Locator.text("Your finds will appear here.", { exact: true })
        )
      )
      .toBeAbsent()
      .loaded("room", others)
      .expect(
        Locator.inside(panel, Locator.text("June · 0 pts", { exact: true }))
      )
      .toExist()
      .expect(
        Locator.inside(
          panel,
          Locator.text("Your finds will appear here.", { exact: true })
        )
      )
      .toExist()
      .expect(Locator.inside(panel, Locator.text("ATE", { exact: true })))
      .toBeAbsent();
  })
);

it.effect("phone presents lobby, countdown, results and expired states", () =>
  Effect.gen(function* phases() {
    const phone = yield* HtmlScene.make(Game, props);
    const heading = Locator.tag("h2");
    const field = HtmlLocator.label("Your guess");

    phone
      .loaded(
        "room",
        frame({
          phase: "Lobby",
          players: [
            { name: "June", points: 0, finds: 0, online: true },
            { name: "Kai", points: 0, finds: 0, online: false },
          ],
        })
      )
      .expect(
        Locator.and(Locator.className("card"), Locator.className("ready"))
      )
      .toExist()
      .expect(heading)
      .toHaveText("You're in, June!")
      .expect(
        Locator.text(
          "Look up at the shared screen. The host starts the round.",
          { exact: true }
        )
      )
      .toExist()
      .expect(Locator.text("Ready", { exact: true }))
      .toExist()
      .expect(Locator.text("Offline", { exact: true }))
      .toExist()
      .loaded(
        "room",
        frame({
          revision: 2,
          phase: "Countdown",
          start: 3000,
          end: 93_000,
        })
      )
      .expect(heading)
      .toHaveText("Level 2 · Get ready")
      .expect(Locator.tag("strong"))
      .toHaveText("3")
      .loaded(
        "room",
        frame({
          revision: 3,
          phase: "Results",
          score: 11,
          total: 12,
          target: 10,
          slots: [
            { length: 3, word: "TEA", finder: "June", points: 3 },
            { length: 3, word: null, finder: null, points: 0 },
          ],
        })
      )
      .expect(
        Locator.inside(
          Locator.className("card"),
          Locator.text("Waiting for the host…", { exact: true })
        )
      )
      .toExist()
      .expect(heading)
      .toHaveText("Level secured!")
      .expect(Locator.text("Team · 11 / 10 pts this round", { exact: true }))
      .toExist()
      .expect(field)
      .toBeAbsent()
      .loaded("room", frame({ revision: 4, phase: "Expired" }))
      .expect(heading)
      .toHaveText("Room closed")
      .expect(Locator.className("personal"))
      .toBeAbsent()
      .expect(field)
      .toBeAbsent();
  })
);
