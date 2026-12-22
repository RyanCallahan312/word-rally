import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { lobby, snapshot } from "@word-rally/core/game";
import { Code, Command, Receipt, Theme } from "@word-rally/core/protocol";
import type { ThemeData, ThemePoolData } from "@word-rally/core/protocol";
import { checkpoints } from "@word-rally/test-support/sync";
import { DateTime, Effect, Fiber } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";

import { Launch } from "../src/home/entry.ts";
import { Landing } from "../src/home/landing.ts";
import { Game } from "../src/room/app.ts";
import { Msg } from "../src/room/model.ts";
import { Send, Signal, Sent } from "../src/room/session.ts";
import { present, themeSubscription } from "../src/theme/surface.ts";

const props = {
  origin: "https://game.test",
  code: "ABCD",
  restore: true,
  tab: "test",
};

const code = Code.make("ABCD");
const board = snapshot(lobby("day"), 1, DateTime.fromEpochSeconds(0));
const choice = Msg.SetTheme({ theme: "37" });

it.effect(
  "the host sends one room command and waits for the room to select the new theme",
  () =>
    Effect.gen(function* settings() {
      const host = yield* Story.make(Game, props);
      host
        .loaded("room", Signal.Board({ code, board, player: null, time: 0 }))
        .send(Msg.Settings({ open: true }))
        .send(Msg.SetTheme({ theme: "classic" }))
        .expectExact()
        .send(choice)
        .expectExact(
          Send.make({
            action: Command.cases.SetTheme.make({
              id: "test.1",
              campaign: "day",
              theme: "37",
            }),
          })
        )
        .resolve(Send, Sent.Sent({ id: "test.1", ok: true }))
        .send(Msg.SetTheme({ theme: "01" }))
        .expectExact();
      assert.equal(host.model.settings, true);
      assert.equal(host.model.board?.theme ?? "classic", "classic");
      host.loaded(
        "room",
        Signal.Board({
          code,
          board: { ...board, revision: 2, theme: "37" },
          player: null,
          time: 0,
        })
      );
      assert.equal(host.model.board?.theme, "37");
      host.loaded("room", Signal.End({ reason: "Room closed" }));
      assert.equal(host.model.settings, false);
    })
);

it.effect(
  "changing just the pool sends a command once the selection differs",
  () =>
    Effect.gen(function* selection() {
      const host = yield* Story.make(Game, props);

      const current = {
        ...board,
        theme: "classic",
        themes: Theme.literals,
      } as const;

      host
        .loaded(
          "room",
          Signal.Board({ code, board: current, player: null, time: 0 })
        )
        .send(Msg.SetTheme({ theme: "classic", themes: [...Theme.literals] }))
        .expectExact()
        .send(Msg.SetTheme({ theme: "classic" }))
        .expectExact(
          Send.make({
            action: Command.cases.SetTheme.make({
              id: "test.1",
              campaign: "day",
              theme: "classic",
            }),
          })
        )
        .resolve(Send, Sent.Sent({ id: "test.1", ok: true }));
    })
);

it.effect("a guest cannot open settings or send a theme command", () =>
  Effect.gen(function* player() {
    const phone = yield* Story.make(Game, props);
    phone
      .loaded("room", Signal.Board({ code, board, player: "June", time: 0 }))
      .send(Msg.Settings({ open: true }))
      .send(choice)
      .send(Msg.SetTheme({ theme: "classic", themes: Theme.literals }))
      .expectExact();
    assert.equal(phone.model.settings, false);
    assert.equal(phone.model.sequence, 0);
  })
);

it.effect("a late renderer cannot take over a newer theme", () =>
  Effect.gen(function* selection() {
    const trace = yield* checkpoints;
    const loading = yield* trace.gate("renderer");
    const active = yield* trace.checkpoint("motion");

    const attach = (name: string) => {
      trace.record(name);

      return () => {
        trace.record(`end ${name}`);
      };
    };

    const surface = {
      attach,
      load: loading.enter.pipe(
        Effect.as((id: number) => attach(`canvas ${id}`))
      ),
      animate: () => {
        active.reachUnsafe(true);

        return () => {
          trace.record("end motion");
        };
      },
    };

    const first = yield* present("37", surface).pipe(Effect.forkChild);
    yield* loading.entered;
    yield* Fiber.interrupt(first);
    const second = yield* present("22", surface).pipe(Effect.forkChild);
    yield* active.awaitBounded();
    yield* loading.release;
    yield* Fiber.interrupt(second);
    assert.deepEqual(trace.snapshot().checkpointsSeen, [
      "37",
      "renderer:entered",
      "end 37",
      "22",
      "motion",
      "renderer:released",
      "end motion",
      "end 22",
    ]);
  })
);

const button = (name: string) => HtmlLocator.role("button", { name });

it.effect(
  "toggles previews in catalog order and keeps at least one selected",
  () =>
    Effect.gen(function* picker() {
      let sequence = 0;
      const host = yield* HtmlScene.make(Game, props);
      host
        .loaded("room", Signal.Board({ code, board, player: null, time: 0 }))
        .click(button("Settings"))
        .click(button("Classic"))
        .expectExact();

      const choose = (
        name: string,
        theme: ThemeData,
        themes?: ThemePoolData
      ) => {
        sequence += 1;
        const id = `test.${sequence}`;
        const selection = themes ? { theme, themes } : { theme };

        host
          .click(button(name))
          .expectExact(
            Send.make({
              action: Command.cases.SetTheme.make({
                id,
                campaign: "day",
                ...selection,
              }),
            })
          )
          .resolve(Send, Sent.Sent({ id, ok: true }))
          .loaded(
            "room",
            Signal.Board({
              code,
              board: {
                ...board,
                ...selection,
                revision: sequence + 1,
              },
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
                revision: sequence + 1,
              }),
            })
          );
      };

      choose("Jolly Kraken", "40", ["classic", "40"]);
      choose("Synthwave", "02", ["classic", "02", "40"]);
      choose("Classic", "02", ["02", "40"]);
      choose("Synthwave", "40");
      host.click(button("Jolly Kraken")).expectExact();
      choose("Select all", "40", Theme.literals);
      host.expect(button("Select all")).toBeAbsent();
      choose("Clear", "40");
      host.expect(button("Clear")).toBeAbsent();
      host.click(button("Done"));
      host.expect(button("Done")).toBeAbsent();
    })
);

it("each generated theme has its own lifecycle key and classic needs no resources", () => {
  const [classic, ...themes] = Theme.literals;
  assert.equal(themeSubscription(undefined), false);
  assert.equal(themeSubscription(classic), false);

  const keys = new Set(
    themes.map((id) => {
      const subscription = themeSubscription(id);
      assert.ok(subscription !== false);

      return subscription.key;
    })
  );

  assert.equal(keys.size, themes.length);
});

it.effect(
  "records user preload intent without downgrading host intent or leaking across rooms",
  () =>
    Effect.gen(function* intent() {
      const home = yield* Story.make(Game, {
        ...props,
        code: "",
        restore: false,
      });

      assert.equal(home.model.warmEntry, null);

      home.send(Msg.WarmEntry({ intent: "join" })).expectExact();
      assert.equal(home.model.warmEntry, "join");

      home.send(Msg.WarmEntry({ intent: "host" })).expectExact();
      assert.equal(home.model.warmEntry, "host");

      home.send(Msg.WarmEntry({ intent: "join" })).expectExact();
      assert.equal(home.model.warmEntry, "host");

      const host = yield* Story.make(Game, props);
      assert.equal(host.model.warmEntry, "join");
      host
        .loaded("room", Signal.Board({ code, board, player: null, time: 0 }))
        .send(Msg.WarmSettings())
        .send(Msg.WarmTheme({ theme: "classic" }))
        .send(Msg.WarmTheme({ theme: "64" }))
        .send(Msg.WarmTheme({ theme: "37" }))
        .send(Msg.WarmTheme({ theme: "64" }))
        .expectExact();

      assert.equal(host.model.warmSettings, true);
      assert.deepEqual(host.model.warmedThemes, ["64", "37"]);

      host.loaded("room", Signal.End({ reason: "Room closed" }));
      assert.equal(host.model.warmSettings, false);
      assert.deepEqual(host.model.warmedThemes, []);
    })
);

it.effect("ignores settings preload intent for guests", () =>
  Effect.gen(function* guest() {
    const phone = yield* Story.make(Game, props);
    phone
      .loaded("room", Signal.Board({ code, board, player: "June", time: 0 }))
      .send(Msg.WarmSettings())
      .expectExact();
    assert.equal(phone.model.warmSettings, false);
  })
);

it.effect(
  "Landing validates room entry, records preload intent, and emits Launch",
  () =>
    Effect.gen(function* landing() {
      const s = yield* HtmlScene.make(Landing, { code: "" });
      s.click(button("Host a game →"))
        .emitted(Launch.Host())
        .expect(Locator.text("Connecting…"))
        .toExist();

      const joiner = yield* HtmlScene.make(Landing, { code: "ABCD" });
      joiner
        .expect(Locator.tag("h2"))
        .toHaveText("Room ABCD")
        .type(HtmlLocator.label("Nickname"), "June")
        .click(button("Join game"))
        .emitted(Launch.Join({ code, name: "June" }))
        .expect(Locator.text("Connecting…"))
        .toExist();
    })
);
