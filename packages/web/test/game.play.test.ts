import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Code, Snapshot } from "@word-rally/core/protocol";
import { Effect, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import { HtmlLocator, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost, TestQuery } from "effect/ui/testing";

import { Frames, Send, Sent, Signal } from "../src/room/session.ts";
import { mountGame } from "./room.ts";

const button = (name: string) => HtmlLocator.role("button", { name });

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
  TestHtmlHost.layer(),
  TestQuery.layer(),
  Frames.toLayer(() => Stream.make(frame)),
  Send.toLayer(({ action }) =>
    Effect.succeed(Sent.Sent({ id: action.id, ok: true }))
  )
).pipe(Layer.provideMerge(TestHost.layer()));

it.layer(runtime, { buildPerTest: true })((suite) => {
  suite.effect(
    "shows the shared countdown from the stream with a scoped clock",
    () =>
      Effect.gen(function* play() {
        const p = yield* mountGame({
          origin: "https://example.test",
          restore: false,
          code: "",
          tab: "ui",
        });

        yield* p.click("Host a game →");
        yield* p.expect(Locator.tag("strong")).toHaveText("3");
        yield* TestClock.adjust("1 second");
        yield* p.expect(Locator.tag("strong")).toHaveText("2");
        assert.deepEqual(
          (yield* TestQuery.fetches).map((fetch) => fetch.query),
          ["web/Frames"]
        );
      })
  );

  suite.effect(
    "settings focuses its first control and returns focus to the opener",
    () =>
      Effect.gen(function* settings() {
        const host = yield* TestHtmlHost.TestHtmlHost;

        const p = yield* mountGame({
          origin: "https://example.test",
          restore: false,
          code: "",
          tab: "host",
        });

        yield* p.click("Host a game →");
        yield* p.click(button("Settings"));
        assert.equal(host.activeElement(), p.root.get(button("Select all")));
        yield* p.click(button("Grand Prix"));
        assert.equal(host.activeElement(), p.root.get(button("Grand Prix")));
        yield* p.expect(button("Done")).toBeDisabled(false);
        yield* p.click(button("Done"));
        yield* p.expect(Locator.tag("dialog")).toBeAbsent();
        assert.equal(host.activeElement(), p.root.get(button("Settings")));
      })
  );
});
