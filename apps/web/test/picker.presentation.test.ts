import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { lobby, snapshot } from "@word-rally/core/game";
import { Code, Command, Receipt, Theme } from "@word-rally/core/protocol";
import type { ThemeData, ThemePoolData } from "@word-rally/core/protocol";
import { DateTime, Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { Game } from "../src/room/app.ts";
import { Send, Sent, Signal } from "../src/room/session.ts";

const props = {
  origin: "https://game.test",
  code: "ABCD",
  restore: true,
  tab: "test",
};

const code = Code.make("ABCD");
const board = snapshot(lobby("day"), 1, DateTime.fromEpochSeconds(0));

const allThemes = Theme.literals;

const button = (name: string) => HtmlLocator.role("button", { name });
const dialog = HtmlLocator.role("dialog", { name: "Room theme" });
const summary = Locator.inside(dialog, Locator.attr("aria-live", "polite"));

const boardFor = (theme: ThemeData, pool?: ThemePoolData, revision = 1) => {
  const next = { ...board, revision, theme };

  return pool ? { ...next, themes: pool } : next;
};

const open = Effect.fnUntraced(function* open(
  theme: ThemeData,
  pool?: ThemePoolData
) {
  const host = yield* HtmlScene.make(Game, props);
  host
    .loaded(
      "room",
      Signal.Board({
        code,
        board: boardFor(theme, pool),
        player: null,
        time: 0,
      })
    )
    .click(button("Settings"));

  return host;
});

const themeCommand = (id: string, theme: ThemeData, pool?: ThemePoolData) =>
  Send.make({
    action: Command.cases.SetTheme.make(
      pool
        ? { id, campaign: "day", theme, themes: pool }
        : { id, campaign: "day", theme }
    ),
  });

const settleTheme = (
  host: HtmlScene.Steps<typeof Game>,
  choice: {
    readonly id: string;
    readonly revision: number;
    readonly theme: ThemeData;
    readonly themes?: ThemePoolData;
  }
) => {
  const { id, revision, theme, themes: pool } = choice;

  host
    .resolve(Send, Sent.Sent({ id, ok: true }))
    .loaded(
      "room",
      Signal.Board({
        code,
        board: boardFor(theme, pool, revision),
        player: null,
        time: 0,
      })
    )
    .loaded(
      "room",
      Signal.Answer({
        receipt: Receipt.make({
          id,
          outcome: "OK",
          points: 0,
          finder: null,
          revision,
        }),
      })
    );
};

it.effect(
  "settings opens a labelled modal with decorative artwork hidden from assistive technology",
  () =>
    Effect.gen(function* presentation() {
      const host = yield* open("40", ["01", "02", "40"]);
      assert.equal(HtmlLocator.dialogState(host.get(dialog)), "modal");
      host.expect(dialog).toHaveAttributes({
        id: "room-settings",
        "aria-labelledby": "settings-title",
      });
      host
        .expect(
          Locator.inside(
            dialog,
            HtmlLocator.role("heading", { name: "Room theme", level: 2 })
          )
        )
        .toHaveAttribute("id", "settings-title");
      host
        .expect(Locator.inside(dialog, Locator.className("theme-grid")))
        .toExist();
      host
        .expect(
          Locator.inside(
            dialog,
            Locator.and(
              Locator.className("sample"),
              Locator.attr("aria-hidden", "true")
            )
          )
        )
        .toHaveCount(allThemes.length);
      const active = button("Jolly Kraken");
      host.expect(active).toHaveAccessibleName("Jolly Kraken");
      host.expect(active).toHaveAttribute("aria-description", "3D, Now");
      host
        .expect(Locator.inside(active, Locator.className("depth-badge")))
        .toHaveAttribute("data-badge", "3D");
      host
        .expect(Locator.inside(active, Locator.className("now-badge")))
        .toHaveAttribute("data-badge", "Now");

      for (const control of [
        active,
        button("Select all"),
        button("Clear"),
        button("Done"),
      ]) {
        host.expect(control).toHaveAttribute("type", "button");
      }
    })
);

it.effect(
  "the picker adds themes, blocks busy controls, and supports select all and clear",
  () =>
    Effect.gen(function* actions() {
      const host = yield* open("classic");

      host.click(button("Classic")).expectExact();
      host
        .expect(summary)
        .toHaveText("Classic · Pick more to shuffle each round");
      host
        .click(button("Grand Prix"))
        .expectExact(themeCommand("test.1", "01", ["classic", "01"]));
      host.expect(button("Grand Prix")).toHaveAttributes({
        "aria-disabled": "true",
        "data-disabled": "",
        disabled: false,
      });
      host.expect(button("Select all")).toHaveAttributes({
        "aria-disabled": "true",
        "data-disabled": "",
        disabled: false,
      });
      host
        .expect(button("Done"))
        .toHaveAttributes({ "aria-disabled": false, disabled: false });
      host.click(button("Synthwave")).expectIgnored();
      host.expectExact(themeCommand("test.1", "01", ["classic", "01"]));
      settleTheme(host, {
        id: "test.1",
        revision: 2,
        theme: "01",
        themes: ["classic", "01"],
      });

      host
        .expect(button("Grand Prix"))
        .toHaveAttributes({ "aria-pressed": "true", "data-active": "true" });
      host
        .expect(button("Classic"))
        .toHaveAttributes({ "aria-pressed": "true", "data-active": "false" });
      host.expect(button("Clear")).toExist();
      host
        .click(button("Select all"))
        .expectExact(themeCommand("test.2", "01", allThemes));
      settleTheme(host, {
        id: "test.2",
        revision: 3,
        theme: "01",
        themes: allThemes,
      });

      host.expect(button("Select all")).toBeAbsent();
      host
        .expect(
          Locator.and(
            HtmlLocator.role("button"),
            Locator.attr("aria-pressed", "true")
          )
        )
        .toHaveCount(allThemes.length);
      host.click(button("Clear")).expectExact(themeCommand("test.3", "01"));
      settleTheme(host, { id: "test.3", revision: 4, theme: "01" });

      host.expect(button("Clear")).toBeAbsent();
      host
        .expect(summary)
        .toHaveText("Grand Prix · Pick more to shuffle each round");
      host.click(button("Done"));
      host.expect(dialog).toBeAbsent();
    })
);

it.effect(
  "partial picker removal preserves or falls back the active theme and cancel closes settings",
  () =>
    Effect.gen(function* partial() {
      const host = yield* open("40", ["01", "02", "40"]);

      host
        .click(button("Synthwave"))
        .expectExact(themeCommand("test.1", "40", ["01", "40"]));
      settleTheme(host, {
        id: "test.1",
        revision: 2,
        theme: "40",
        themes: ["01", "40"],
      });

      host
        .expect(summary)
        .toHaveText("2 themes · Shuffles each round · Now: Jolly Kraken");
      host
        .expect(button("Jolly Kraken"))
        .toHaveAttributes({ "aria-pressed": "true", "data-active": "true" });
      host
        .expect(button("Grand Prix"))
        .toHaveAttributes({ "aria-pressed": "true", "data-active": "false" });
      host
        .expect(button("Synthwave"))
        .toHaveAttributes({ "aria-pressed": "false", "data-active": "false" });
      host
        .click(button("Jolly Kraken"))
        .expectExact(themeCommand("test.2", "01"));
      settleTheme(host, { id: "test.2", revision: 3, theme: "01" });

      host
        .expect(summary)
        .toHaveText("Grand Prix · Pick more to shuffle each round");
      host.fire(Locator.tag("dialog"), "cancel");
      host.expect(dialog).toBeAbsent();
    })
);
