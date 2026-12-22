import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import {
  Command,
  Receipt,
  Snapshot,
  commandJson,
} from "@word-rally/core/protocol";
import { Arbitrary, Effect, Exit, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { HtmlLocator, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost, TestQuery } from "effect/ui/testing";

import { Entry } from "../src/room/admission.ts";
import { Frames } from "../src/room/session.ts";
import {
  Room,
  code,
  grant,
  guess,
  join,
  player,
  runtime,
  send,
} from "./room.ts";

const Action = Schema.TaggedUnion({
  Type: { value: Schema.Literals(["", "TA", "TEA", "ATE"]) },
  TapTile: { face: Schema.Literals(["A", "T", "X"]) },
  OpenPicker: {},
  PickMystery: { face: Schema.Literals(["E", "O"]) },
  Submit: {},
  Leave: {},
  SetTheme: { theme: Schema.Literals(["classic", "01"]) },
  ServerBoard: { next: Schema.Boolean },
  ServerReceipt: { deny: Schema.Boolean },
  SocketDrop: {},
  SocketClose4001: {},
  AdvanceClock: { millis: Schema.Literals([200, 499, 500, 1000, 5000]) },
});

const entry = Entry.cases.Join.make({ code, name: player, index: 1 });
const live = Locator.attr("aria-live", "polite");
const picker = Locator.text("Try a letter");
const decoy = HtmlLocator.label("X · Decoy");
const mystery = HtmlLocator.label("Mystery letter");
const roundDuration = 5000;
const maxSteps = 16;

const play = Effect.fnUntraced(function* play() {
  const test = yield* Room;
  const html = yield* TestHtmlHost.TestHtmlHost;
  const phone = yield* join;
  const { root } = phone;
  let peer = test.firstSocket;
  let revision = 0;
  let level = 1;
  let elapsed = 0;
  let found = false;
  let theme: "classic" | "01" = "classic";
  let draft = "";
  let picking = false;
  let retry = 0;
  let reconnects = 0;
  let closed = false;
  let leaving = false;
  let confirmation = 0;
  let sequence = 1;
  const pending: string[] = [];

  const board = () => {
    revision += 1;
    const rack = found ? "TEAX" : "T?AX";

    peer.receive(
      Snapshot.make({
        campaign: "day",
        round: `day.${level}`,
        level,
        revision,
        phase: "Playing",
        score: found ? 3 : 0,
        total: 6,
        target: 6,
        now: elapsed,
        start: 0,
        end: roundDuration,
        decoys: 1,
        theme,
        players: [{ name: player, points: 0, finds: 0, online: true }],
        tiles: Array.from(rack, (face, id) => ({
          id,
          face,
          value: face === "?" ? null : 1,
          decoy: face === "X",
        })),
        slots: [
          {
            length: 3,
            word: found ? "TEA" : null,
            finder: found ? "Kai" : null,
            points: found ? 3 : 0,
          },
          { length: 3, word: null, finder: null, points: 0 },
        ],
      })
    );
  };

  const check = Effect.gen(function* check() {
    yield* TestHost.settle;
    const active = html.activeElement();

    if (active) {
      assert.ok(Locator.elements(root.container).includes(active));
      assert.ok(!Object.hasOwn(active.attrs, "disabled"));
    }

    const fetches = yield* TestQuery.fetches;
    assert.equal(fetches.length, 1 + reconnects);
    assert.equal(fetches[0]?.trigger, "watch");
    assert.ok(
      fetches
        .slice(1)
        .every((fetch) => fetch.trigger === "reconnect" && !fetch.restart)
    );
    const cache = yield* TestQuery.entry(Frames, entry);

    if (closed) {
      assert.equal(cache, undefined);
      assert.equal(root.query(guess), undefined);
      assert.equal(root.query(picker), undefined);
      assert.deepEqual(peer.releases, [1000]);

      return;
    }

    assert.equal(cache?.watchers, 1);
    assert.equal(cache.fetch, "none");
    assert.equal(cache.view.waiting, retry > 0);
    assert.equal(root.model()?.online, retry === 0);
    assert.equal(HtmlLocator.value(root.get(guess)), draft);
    assert.equal(Boolean(root.query(picker)), picking);
    assert.equal(Boolean(root.query(mystery)), !found);
    assert.ok(root.query(Locator.attr("data-theme", theme)));
    assert.deepEqual(
      root.model()?.pending.map(({ id }) => id),
      pending
    );
    assert.equal(
      root.model()?.draft.picked.every(({ id }) => id !== 3),
      true
    );
    const announcement = Locator.textOf(root.get(live));

    if (found) {
      assert.equal(announcement, "Kai found TEA for 3 points. Revealed E");
    } else {
      assert.equal(announcement, "Playing");
    }

    yield* phone.expect(decoy).toBeDisabled();
    yield* phone
      .expect(send)
      .toBeDisabled(
        leaving || retry > 0 || elapsed >= roundDuration || draft.length < 3
      );
  });

  const disconnect = Effect.fnUntraced(function* disconnect(status: number) {
    if (retry > 0) {
      return;
    }

    yield* test.sleeps.clear;
    peer.disconnect(status);
    yield* TestHost.settle;
    pending.length = 0;

    if (leaving || status === 4001) {
      closed = true;
    } else {
      yield* test.sleeps.awaitArmed("500 millis");
      reconnects += 1;
      retry = 500;
    }
  });

  const step = (action: typeof Action.Type) =>
    Action.match(action, {
      Type: ({ value }) =>
        Effect.gen(function* type() {
          yield* phone.type(guess, value);
          draft = value;
          picking = false;
        }),
      TapTile: ({ face }) =>
        Effect.gen(function* tap() {
          if (face === "X") {
            const error = Exit.findDefect(
              yield* Effect.exit(phone.click(decoy))
            );

            assert.ok(Result.isSuccess(error));
            assert.match(String(error.success), /is disabled/u);
          } else if (!draft.includes(face)) {
            yield* phone.click(HtmlLocator.label(`${face} · 1 point`));
            draft += face;
            picking = false;
          }
        }),
      OpenPicker: () =>
        Effect.gen(function* open() {
          if (!found && !draft.includes("E") && !draft.includes("O")) {
            yield* phone.click(mystery);
            picking = true;
          }
        }),
      PickMystery: ({ face }) =>
        Effect.gen(function* pick() {
          if (picking) {
            yield* phone.click(HtmlLocator.role("button", { name: face }));
            assert.equal(html.activeElement(), root.get(guess));
            draft += face;
            picking = false;
          }
        }),
      Submit: () =>
        Effect.gen(function* submit() {
          if (
            !leaving &&
            retry === 0 &&
            elapsed < roundDuration &&
            draft.length >= 3
          ) {
            yield* phone.click(send);
            sequence += 1;
            const id = `phone.${sequence}`;

            const sent = yield* Schema.decodeUnknownEffect(commandJson)(
              peer.writes.at(-1)
            );

            assert.ok(Command.guards.SubmitGuess(sent));
            assert.equal(sent.id, id);
            assert.equal(sent.word, draft);
            pending.push(id);
            draft = "";
            picking = false;
            assert.equal(html.activeElement(), root.get(guess));
          }
        }),
      Leave: () =>
        Effect.gen(function* leave() {
          if (!leaving && retry === 0) {
            yield* phone.click("Leave");
            sequence += 1;
            leaving = true;
            confirmation = 5000;
            yield* test.sleeps.awaitArmed("5 seconds");
          }
        }),
      // The phone sees a host's theme choice on the next board.
      SetTheme: (choice) =>
        Effect.sync(() => {
          if (retry === 0) {
            ({ theme } = choice);
            board();
          }
        }),
      ServerBoard: ({ next }) =>
        Effect.sync(() => {
          if (retry === 0) {
            if (next) {
              level += 1;
              elapsed = 0;
              draft = "";
              pending.length = 0;
            }

            found = !next;
            picking = false;
            board();
          }
        }),
      ServerReceipt: ({ deny }) =>
        Effect.gen(function* receive() {
          if (retry === 0) {
            peer.receive(
              Receipt.make({
                id: leaving
                  ? `phone.${sequence}`
                  : (pending.shift() ?? "stale"),
                outcome: leaving && !deny ? "Left" : "Slow down",
                revision,
                finder: null,
                points: 0,
              })
            );
            closed = leaving && !deny;

            if (leaving && deny) {
              leaving = false;
              confirmation = 0;
              yield* phone
                .expect(HtmlLocator.role("status"))
                .toHaveText("Slow down");
            }
          }
        }),
      SocketDrop: () => disconnect(1006),
      SocketClose4001: () => disconnect(4001),
      AdvanceClock: ({ millis }) =>
        Effect.gen(function* advance() {
          elapsed += millis;
          yield* TestClock.adjust(millis);

          if (leaving) {
            confirmation -= millis;
            closed = confirmation <= 0;

            if (closed) {
              yield* phone
                .expect(HtmlLocator.role("alert"))
                .toHaveText(
                  "Leave could not be confirmed. Reload to try reconnecting."
                );
            }
          }

          if (retry > 0) {
            retry = Math.max(0, retry - millis);

            if (retry === 0) {
              yield* TestHost.settle;
              const replacement = test.sockets.at(-1);
              assert.ok(replacement && replacement !== peer);
              peer = replacement;
              board();
            }
          }
        }),
    });

  board();
  yield* check;

  return { step, check, closed: () => closed };
});

it.layer(
  runtime(
    ...Array.from({ length: maxSteps + 2 }, (_, index) =>
      grant(`ticket-${index}`)
    )
  ),
  { buildPerTest: true }
)((suite) => {
  suite.effect(
    "denied Leave preserves play, the round expires and unanswered Leave times out",
    () =>
      Effect.gen(function* deadlines() {
        const phone = yield* play();
        const { cases } = Action;

        for (const action of [
          cases.ServerBoard.make({ next: false }),
          cases.Type.make({ value: "ATE" }),
          cases.Leave.make({}),
          cases.ServerReceipt.make({ deny: true }),
          cases.AdvanceClock.make({ millis: 5000 }),
          cases.ServerBoard.make({ next: true }),
          cases.Type.make({ value: "ATE" }),
          cases.Leave.make({}),
          cases.AdvanceClock.make({ millis: 5000 }),
        ]) {
          yield* phone.step(action);
          yield* phone.check;
        }

        assert.ok(phone.closed());
      })
  );

  suite.effect.prop(
    "mounted phone keeps a legal draft, focus, live announcements and a single room watch",
    [
      Arbitrary.array(Arbitrary.schema(Action), {
        minLength: 6,
        maxLength: maxSteps,
      }),
      Schema.Boolean,
    ],
    ([actions, next]) =>
      Effect.gen(function* history() {
        const phone = yield* play();
        const { cases } = Action;

        const prefix = [
          cases.OpenPicker.make({}),
          cases.PickMystery.make({ face: "O" }),
          cases.TapTile.make({ face: "X" }),
          cases.Type.make({ value: "" }),
          cases.OpenPicker.make({}),
          cases.ServerBoard.make({ next }),
          cases.Type.make({ value: "TEA" }),
          cases.Submit.make({}),
          cases.ServerReceipt.make({ deny: false }),
          cases.SocketDrop.make({}),
          cases.AdvanceClock.make({ millis: 500 }),
        ];

        for (const action of [...prefix, ...actions]) {
          yield* phone.step(action);
          yield* phone.check;

          if (phone.closed()) {
            break;
          }
        }
      }),
    { timeout: 30_000, arbitrary: { seed: "mounted-room", runs: 24 } }
  );
});
