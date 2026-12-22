import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Machine } from "@typeonce/effect-machine";
import { MachineTest } from "@typeonce/effect-machine/testing";
import { Code, Command, Receipt, Snapshot } from "@word-rally/core/protocol";
import { Arbitrary, Effect, Result, Schema, Struct } from "effect";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Story } from "effect/ui/testing";

import { word } from "../src/player/draft.ts";
import { Game } from "../src/room/app.ts";
import { Msg } from "../src/room/model.ts";
import { Send, Sent, Signal } from "../src/room/session.ts";

const Step = Schema.TaggedUnion({
  Type: { value: Schema.Literals(["EA", "TEA", "EAT", "RAT"]) },
  Undo: {},
  Submit: {},
  Receipt: { newest: Schema.Boolean },
  Offline: {},
  Board: { stale: Schema.Boolean },
});

const props = {
  origin: "https://game.test",
  code: "ABCD",
  restore: true,
  tab: "phone",
};

const frame = (
  revision: number,
  level = 1,
  phase: typeof Snapshot.Type.phase = "Playing"
) =>
  Signal.Board({
    code: Code.make("ABCD"),
    player: "June",
    time: 0,
    board: Snapshot.make({
      campaign: "day",
      round: `day.${level}`,
      level,
      phase,
      revision,
      now: 0,
      start: 0,
      end: 90_000,
      target: 20,
      score: 0,
      total: 0,
      decoys: 0,
      players: [{ name: "June", points: 0, finds: 0, online: true }],
      tiles: Array.from("STREAM", (face, id) => ({
        face,
        id,
        value: 1,
        decoy: false,
      })),
      slots: [],
    }),
  });

const scored = (id: string, revision: number) =>
  Signal.Answer({
    receipt: Receipt.make({
      id,
      revision,
      outcome: "Scored",
      finder: "June",
      points: 3,
    }),
  });

const Delivery = Schema.TaggedUnion({
  Scored: {},
  Disconnected: {},
  Closed: {},
  FirstBoard: {},
  ResultsBoard: {},
  NextBoard: {},
});

const Phone = Machine.state({
  states: {
    First: { states: { Pending: {}, Credited: {}, Offline: {}, Resumed: {} } },
    Results: { states: { Online: {}, Offline: {} } },
    Next: { states: { Online: {}, Offline: {} } },
    Closed: { type: "final" },
  },
});

const handoff = Machine.make({
  id: "PhoneRoundHandoff",
  root: Phone,
  events: Machine.eventsFromSchemas(Delivery),
}).handle({
  initial: { target: "First" },
  on: { NextBoard: { target: "Next" }, Closed: { target: "Closed" } },
  states: {
    First: {
      initial: { target: "First.Pending" },
      on: {
        ResultsBoard: { target: "Results" },
        Disconnected: { target: "First.Offline" },
      },
      states: {
        Pending: { on: { Scored: { target: "First.Credited" } } },
        Offline: { on: { FirstBoard: { target: "First.Resumed" } } },
        Credited: {},
        Resumed: {},
      },
    },
    Results: {
      initial: { target: "Results.Online" },
      states: {
        Online: { on: { Disconnected: { target: "Results.Offline" } } },
        Offline: { on: { ResultsBoard: { target: "Results.Online" } } },
      },
    },
    Next: {
      initial: { target: "Next.Online" },
      states: {
        Online: { on: { Disconnected: { target: "Next.Offline" } } },
        Offline: {},
      },
    },
    Closed: {},
  },
});

const checkPhone = (trace: MachineTest.Trace<typeof handoff>) => {
  const phone = Story.start(Game, props);
  const opening = frame(1);
  const resultsBoard = frame(2, 1, "Results");
  const nextBoard = frame(3, 2);

  phone
    .loaded("room", opening)
    .send(Msg.Typed({ value: "EAT" }))
    .send(Msg.SubmitGuess())
    .expectExact(Send, HtmlCommand.Focus)
    .resolve(Send, Sent.Sent({ id: "phone.1", ok: true }))
    .resolve(HtmlCommand.Focus, { found: true })
    .send(Msg.Typed({ value: "RAT" }));

  for (const { event } of trace.steps) {
    assert.ok(!MachineTest.isWorkOutcome(event));

    Delivery.match(event, {
      FirstBoard: () => phone.loaded("room", opening),
      ResultsBoard: () => phone.loaded("room", resultsBoard),
      NextBoard: () => phone.loaded("room", nextBoard),
      Disconnected: () =>
        phone.loaded("room", Signal.Connecting(), { waiting: true }),
      Closed: () => phone.loaded("room", Signal.End({ reason: "Room closed" })),
      Scored: () => phone.loaded("room", scored("phone.1", 1)),
    });
  }

  if (Phone.matches(trace.final, "Closed")) {
    assert.equal(phone.model.board, null);
    assert.equal(phone.model.entry, null);
    assert.equal(phone.model.online, false);
    assert.equal(phone.model.feedback, "Room closed");
    assert.deepEqual(phone.model.pending, []);
    assert.equal(word(phone.model.draft), "");
    phone.send(Msg.SubmitGuess()).send(Msg.Leave()).expectExact();

    return;
  }

  const first = Phone.matches(trace.final, "First");
  const results = Phone.matches(trace.final, "Results");
  const credited = Phone.matches(trace.final, "First.Credited");
  const later = results ? resultsBoard : nextBoard;
  const feedback = credited ? "EAT  +3 pts" : "";

  const offline =
    Phone.matches(trace.final, "First.Offline") ||
    Phone.matches(trace.final, "Results.Offline") ||
    Phone.matches(trace.final, "Next.Offline");

  const { model } = phone;

  assert.equal(model.online, !offline);
  assert.deepEqual(model.board, first ? opening.board : later.board);
  assert.equal(word(model.draft), first ? "RAT" : "");
  assert.deepEqual(
    model.pending,
    Phone.matches(trace.final, "First.Pending")
      ? [{ id: "phone.1", word: "EAT" }]
      : []
  );
  assert.equal(model.feedback, offline ? "Reconnecting…" : feedback);

  if (!first) {
    phone.send(Msg.Typed({ value: "TEA" }));
  }

  phone.send(Msg.SubmitGuess());

  if (offline || results) {
    phone.expectExact();

    return;
  }

  const action = Command.cases.SubmitGuess.make({
    campaign: "day",
    round: first ? "day.1" : "day.2",
    id: "phone.2",
    word: first ? "RAT" : "TEA",
  });

  phone.expectExact(Send.make({ action }), HtmlCommand.Focus);
};

const phoneAgrees = MachineTest.invariants(handoff).trace(
  "only the current round can own a draft, pending guess or submission",
  ({ trace }) =>
    Result.try(() => {
      checkPhone(trace);
    }).pipe(Result.match({ onSuccess: () => true, onFailure: String }))
);

it.effect(
  "checks every phone handoff against late receipts and board deliveries",
  () =>
    Effect.gen(function* checkHandoff() {
      const report = yield* MachineTest.check(handoff, {
        invariants: [phoneAgrees],
      });

      assert.deepEqual(
        report.findings,
        [],
        MachineTest.formatCheckReport(report)
      );
      assert.equal(report.exploration, "exhaustive");
      assert.equal(report.stats.states, 9);
      const active = report.stats.states - 1;

      assert.equal(
        report.stats.plannedTransitions,
        active * Struct.keys(Delivery.cases).length
      );
    })
);

it.effect("ignores actions until a board supplies the campaign and round", () =>
  Effect.gen(function* connecting() {
    const phone = yield* Story.make(Game, props);

    phone
      .keepPending("room")
      .send(Msg.StartCampaign())
      .send(Msg.NextLevel())
      .send(Msg.PlayAgain())
      .send(Msg.SubmitGuess())
      .send(Msg.Leave())
      .expectExact();
    assert.equal(phone.model.sequence, 0);

    phone
      .loaded("room", frame(1))
      .send(Msg.Typed({ value: "TEA" }))
      .send(Msg.SubmitGuess())
      .expectExact(Send, HtmlCommand.Focus)
      .resolve(Send, Sent.Sent({ id: "phone.1", ok: false }))
      .resolve(HtmlCommand.Focus, { found: true });
    assert.equal(phone.model.sequence, 1);
    assert.deepEqual(phone.model.pending, []);
    assert.equal(phone.model.feedback, "Connection lost. Try again.");
  })
);

it.effect("a reconnected host can advance from the same board revision", () =>
  Effect.gen(function* advance() {
    const host = yield* Story.make(Game, { ...props, tab: "display" });
    const { board, code, time } = frame(1);

    const results = Signal.Board({
      board: Snapshot.make({ ...board, phase: "Results" }),
      code,
      time,
      player: null,
    });

    const action = Command.cases.NextLevel.make({
      version: 1,
      id: "display.1",
      campaign: "day",
      round: "day.1",
    });

    host
      .loaded("room", results)
      .loaded("room", results, { waiting: true })
      .send(Msg.NextLevel())
      .expectExact()
      .loaded("room", results)
      .send(Msg.NextLevel())
      .expectExact(Send.make({ action }))
      .resolve(Send, Sent.Sent({ id: action.id, ok: true }));
    assert.equal(host.model.sequence, 1);
  })
);

it.effect(
  "a failed send from a previous round cannot overwrite a new draft's feedback",
  () =>
    Effect.gen(function* lateFailure() {
      const phone = yield* Story.make(Game, props);

      phone
        .loaded("room", frame(1))
        .send(Msg.Typed({ value: "EAT" }))
        .send(Msg.SubmitGuess())
        .resolve(HtmlCommand.Focus, { found: true })
        .keepPending(Send)
        .loaded("room", frame(1), { waiting: true })
        .loaded("room", frame(3, 2))
        .send(Msg.Typed({ value: "RAT" }))
        .resolve(Send, Sent.Sent({ id: "phone.1", ok: false }));

      assert.equal(phone.model.feedback, "");
      assert.equal(word(phone.model.draft), "RAT");
      assert.equal(phone.model.online, true);

      phone
        .send(Msg.Leave())
        .resolve(Send, Sent.Sent({ id: "phone.2", ok: false }));
      assert.equal(phone.model.feedback, "Connection lost. Try again.");
    })
);

const controlReceipt = (id: string, outcome: typeof Receipt.Type.outcome) =>
  Signal.Answer({
    receipt: Receipt.make({
      id,
      revision: 1,
      outcome,
      finder: null,
      points: 0,
    }),
  });

it.effect("Leave locks gameplay until its own receipt arrives", () =>
  Effect.gen(function* leave() {
    const phone = yield* Story.make(Game, props);

    phone
      .loaded("room", frame(1))
      .send(Msg.Typed({ value: "EAT" }))
      .send(Msg.Leave())
      .expectExact(Send)
      .resolve(Send, Sent.Sent({ id: "phone.1", ok: true }))
      .loaded("room", frame(2))
      .loaded("room", controlReceipt("other", "Slow down"))
      .send(Msg.SubmitGuess())
      .send(Msg.Leave())
      .expectExact();

    assert.equal(phone.model.sequence, 1);
    assert.equal(word(phone.model.draft), "EAT");
    assert.equal(phone.model.feedback, "");
    phone.loaded("room", controlReceipt("phone.1", "Slow down"));
    assert.equal(phone.model.feedback, "Slow down");

    phone.send(Msg.SubmitGuess()).expectExact(Send, HtmlCommand.Focus);
    assert.deepEqual(phone.model.pending, [{ id: "phone.2", word: "EAT" }]);
    phone
      .resolve(
        Send,
        Sent.Sent({ id: "phone.2", ok: false, reason: "Round closed" })
      )
      .resolve(HtmlCommand.Focus, { found: true });
    assert.deepEqual(phone.model.pending, []);
    assert.equal(phone.model.feedback, "Round closed");
  })
);

it.effect("a failed control write cannot replace a terminal room message", () =>
  Effect.gen(function* closed() {
    const phone = yield* Story.make(Game, props);

    phone
      .loaded("room", frame(1))
      .send(Msg.Leave())
      .keepPending(Send)
      .loaded("room", Signal.End({ reason: "Room closed" }))
      .resolve(Send, Sent.Sent({ id: "phone.1", ok: false }));

    assert.equal(phone.model.feedback, "Room closed");
  })
);

it.effect(
  "host controls display only their current denial and reopen on retry",
  () =>
    Effect.gen(function* hostControls() {
      const display = yield* HtmlScene.make(Game, { ...props, tab: "host" });
      const next = HtmlLocator.role("button", { name: "Next level →" });
      const leave = HtmlLocator.role("button", { name: "Leave" });
      const status = HtmlLocator.role("status");
      const { board, code, time } = frame(1, 1, "Results");
      const results = Signal.Board({ board, code, time, player: null });

      display
        .loaded("room", results)
        .click(next)
        .resolve(Send, Sent.Sent({ id: "host.1", ok: true }))
        .expect(next)
        .toBeDisabled()
        .expect(leave)
        .toBeDisabled()
        .loaded("room", controlReceipt("host.1", "Slow down"))
        .expect(status)
        .toHaveText("Slow down")
        .expect(next)
        .toBeDisabled(false)
        .click(next)
        .resolve(Send, Sent.Sent({ id: "host.2", ok: true }))
        .loaded("room", controlReceipt("host.1", "Slow down"))
        .expect(status)
        .toBeAbsent()
        .expect(next)
        .toBeDisabled()
        .loaded("room", results, { waiting: true })
        .loaded("room", results)
        .expect(next)
        .toBeDisabled(false)
        .click(next)
        .resolve(Send, Sent.Sent({ id: "host.3", ok: true }))
        .loaded("room", controlReceipt("host.3", "OK"))
        .expect(leave)
        .toBeDisabled(false)
        .expect(status)
        .toBeAbsent();
    })
);

it.prop(
  "phone input and outstanding guesses follow edits, receipts and reconnects",
  {
    steps: Arbitrary.array(Arbitrary.schema(Step), {
      minLength: 1,
      maxLength: 20,
    }),
  },
  ({ steps }) => {
    const phone = Story.start(Game, props);

    const pending = new Map<string, string>();
    let input = "";
    let online = true;
    let revision = 1;
    let sequence = 0;
    let feedback = "";
    phone.loaded("room", frame(revision));

    const submit = () => {
      phone.send(Msg.SubmitGuess());

      if (online && input.length >= 3) {
        sequence += 1;
        const id = `phone.${sequence}`;
        pending.set(id, input);
        input = "";
        phone
          .expectExact(Send, HtmlCommand.Focus)
          .resolve(Send, Sent.Sent({ id, ok: true }))
          .resolve(HtmlCommand.Focus, { found: true });
      }
    };

    const apply = (step: typeof Step.Type) => {
      Step.match(step, {
        Type: ({ value }) => {
          input = value;
          phone.send(Msg.Typed({ value }));
        },
        Undo: () => {
          input = input.slice(0, -1);
          phone.send(Msg.Undo());
        },
        Submit: submit,
        Receipt: ({ newest }) => {
          const id = [...pending.keys()].at(newest ? -1 : 0) ?? "phone.1";
          const submitted = pending.get(id);

          if (submitted !== undefined) {
            pending.delete(id);
            feedback = `${submitted}  +3 pts`;
          }

          phone.loaded("room", scored(id, revision));
        },
        Offline: () => {
          pending.clear();
          online = false;
          feedback = "Reconnecting…";
          phone.loaded("room", frame(revision), { waiting: true });
        },
        Board: ({ stale }) => {
          if (!stale) {
            if (!online) {
              feedback = "";
            }

            online = true;
            revision += 1;
          }

          phone.loaded("room", frame(stale ? revision - 1 : revision));
        },
      });
      assert.equal(word(phone.model.draft), input);
      assert.equal(phone.model.feedback, feedback);
      assert.equal(phone.model.online, online);
      assert.equal(phone.model.board?.revision, revision);
      assert.deepEqual(
        phone.model.pending,
        [...pending].map(([id, value]) => ({ id, word: value }))
      );
      assert.equal(phone.pending.length, 0);
    };

    // Start with two in flight so short sequences can deliver receipts out of order.
    for (const value of ["EAT", "RAT"] as const) {
      apply(Step.cases.Type.make({ value }));
      apply(Step.cases.Submit.make({}));
    }

    for (const step of steps) {
      apply(step);
    }
  },
  { arbitrary: { seed: "phone-commands", runs: 32 } }
);
