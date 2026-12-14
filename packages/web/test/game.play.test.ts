import { it } from "@effect/vitest";
import { Code, Snapshot } from "@word-rally/core/protocol";
import { Effect, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Query } from "effect/ui";
import { HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";

import { Game } from "../src/room/app.ts";
import { Frames, Send, Sent, Signal } from "../src/room/session.ts";

const frame = Signal.Board({
  code: Code.make("ABCD"),
  player: null,
  time: 0,
  board: Snapshot.make({
    version: 1,
    campaign: "day",
    round: "day.1",
    level: 1,
    phase: "Countdown",
    score: 0,
    total: 0,
    target: 0,
    start: 3000,
    end: 93_000,
    now: 0,
    revision: 1,
    decoys: 0,
    players: [],
    tiles: [],
    slots: [],
  }),
});

const runtime = Layer.mergeAll(
  TestHost.layer(),
  Query.layer(),
  Frames.toLayer(() => Stream.make(frame)),
  Send.toLayer(({ action }) =>
    Effect.succeed(Sent.Sent({ id: action.id, ok: true }))
  )
);

it.effect(
  "shows the shared countdown from the stream with a scoped clock",
  () =>
    Effect.gen(function* play() {
      const p = yield* HtmlPlay.make(Game, {
        origin: "https://example.test",
        restore: false,
        code: "",
        tab: "ui",
      });

      yield* p.click("Host a game →");
      yield* p.expect(Locator.tag("strong")).toHaveText("3");
      yield* TestClock.adjust("1 second");
      yield* p.expect(Locator.tag("strong")).toHaveText("2");
    }).pipe(Effect.provide(runtime))
);
