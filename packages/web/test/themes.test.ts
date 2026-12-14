import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { lobby, snapshot } from "@starter/core/game";
import { Code, Command, Theme } from "@starter/core/protocol";
import { DateTime, Deferred, Effect, Fiber, MutableList } from "effect";
import { Story } from "effect/ui/testing";

import { Game } from "../src/room/app.ts";
import { Msg } from "../src/room/model.ts";
import { Send, Signal, Sent } from "../src/room/session.ts";
import { scene } from "../src/theme/scene.ts";
import { choices } from "../src/theme/styles.ts";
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

it.effect("a guest cannot open settings or send a theme command", () =>
  Effect.gen(function* player() {
    const phone = yield* Story.make(Game, props);
    phone
      .loaded("room", Signal.Board({ code, board, player: "June", time: 0 }))
      .send(Msg.Settings({ open: true }))
      .send(choice)
      .expectExact();
    assert.equal(phone.model.settings, false);
    assert.equal(phone.model.sequence, 0);
  })
);

it.effect("a late renderer cannot take over a newer theme", () =>
  Effect.gen(function* selection() {
    const events = MutableList.make<string>();

    const record = (name: string) => {
      MutableList.append(events, name);

      return () => {
        MutableList.append(events, `end ${name}`);
      };
    };

    const loading = yield* Deferred.make<undefined>();
    const ready = yield* Deferred.make<undefined>();
    const active = yield* Deferred.make<undefined>();

    const surface = {
      attach: record,
      load: Deferred.succeed(loading, undefined).pipe(
        Effect.andThen(Deferred.await(ready)),
        Effect.as((id: number) => record(`canvas ${id}`))
      ),
      animate: () => {
        Deferred.doneUnsafe(active, Effect.undefined);

        return record("motion");
      },
    };

    const first = yield* present("37", surface).pipe(Effect.forkChild);
    yield* Deferred.await(loading);
    yield* Fiber.interrupt(first);
    const second = yield* present("22", surface).pipe(Effect.forkChild);
    yield* Deferred.await(active);
    yield* Deferred.succeed(ready, undefined);
    yield* Fiber.interrupt(second);
    assert.deepEqual(MutableList.toArray(events), [
      "37",
      "end 37",
      "22",
      "motion",
      "end motion",
      "end 22",
    ]);
  })
);

it("the picker keeps the original IDs and volume boundaries across retired themes", () => {
  assert.deepEqual(choices("01–20"), [
    "01",
    "02",
    "04",
    "05",
    "07",
    "14",
    "17",
    "18",
    "20",
  ]);
  assert.deepEqual(choices("21–40"), [
    "22",
    "26",
    "27",
    "32",
    "33",
    "37",
    "40",
  ]);
  assert.deepEqual(choices("41–60"), ["41", "49", "60"]);
  assert.deepEqual(choices("Anime"), ["61", "62", "63", "64", "65"]);
  assert.deepEqual(choices("All"), Theme.literals);
  assert.deepEqual(
    [
      "classic",
      ...choices("01–20"),
      ...choices("21–40"),
      ...choices("41–60"),
      ...choices("Anime"),
    ],
    Theme.literals
  );
});

it("the Story and 3D filters include the retained designs across all volumes", () => {
  assert.deepEqual(choices("Story"), ["41", "49", "60", ...choices("Anime")]);
  assert.deepEqual(choices("3D"), [
    "22",
    "26",
    "27",
    "37",
    "40",
    "41",
    "49",
    "60",
    "61",
    "62",
    "65",
  ]);
});

it("each generated theme has its own lifecycle key and classic needs no resources", () => {
  const [classic, ...themes] = Theme.literals;
  assert.equal(themeSubscription(undefined), false);
  assert.equal(themeSubscription(classic), false);

  const keys = new Set(
    themes.map((id) => {
      const subscription = themeSubscription(id);
      assert.ok(subscription);

      return subscription.key;
    })
  );

  assert.equal(keys.size, themes.length);
});

it("derives the same scene on first view and after each point milestone, including bonus points", () => {
  assert.deepEqual(scene({ score: 0, target: 0 }), {
    beat: 0,
    charge: 0,
    story: 0,
  });

  const steps = [0, 1, 9, 10, 18, 19, 28, 29, 60].map((score) =>
    scene({ score, target: 19 })
  );

  assert.deepEqual(
    steps.map((frame) => frame.beat),
    [0, 1, 1, 2, 2, 3, 3, 4, 4]
  );
  assert.deepEqual(steps[5], { beat: 3, charge: 1, story: 2 / 3 });
  assert.deepEqual(steps.at(-1), { beat: 4, charge: 1, story: 1 });
  assert.equal(scene({ score: 0, target: 30 }).beat, 0);
});
