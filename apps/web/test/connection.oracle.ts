/**
 * openLink admits one control at a time and reports whether the seat can
 * survive a lost socket. This oracle owns src/room/connection.ts and
 * src/room/link.ts at each settled input, including the deadline itself.
 *
 * ```ts
 * link.sendControl(start) // → one write when Online, otherwise Offline
 * link.isOnline // → false until the first Board and during confirmation
 * link.changes // → retryable Offline after 12 s without a Board
 *              // → End and forget when the current Leave receives Left
 *              // → non-retryable Offline when the seat opens elsewhere
 * ref.join // → completes after server End or clean receive completion
 * ```
 *
 * Does a Board arriving 4,999 ms after Leave buy another five seconds?
 * The Board updates the display, not the pending id or its deadline.
 * README's Effect UI contract separates receiving a board from correlating
 * receipts; connection.machine.test.ts also requires cancellation of a
 * suspended write when its confirmation window closes.
 *
 * For every attempt, only Online admits a write, and confirmation blocks
 * further controls until a matching denial or ordinary reply releases it.
 * A Left for another id or for a non-Leave control cannot release that window.
 *
 * For every attempt, changes delivers Boards and ordinary replies after
 * admission, then reports the first terminal event with its seat disposition.
 * Under the socket deadline contract, a 12 s silent admission or a 5 s silent
 * control retries, except that an uncertain Leave ends locally and keeps
 * the seat. Displacement is positive evidence of loss, not silence: the
 * session needs the permanent failure to clear the grant. Server End and
 * confirmed Leave instead forget before delivering End.
 * A fatal receive must surface the original defect, not an Offline retry.
 * For every clean close or server End, connection's public join and lifecycle
 * stream finish inside the attempt. An Offline from the adapter alone cannot
 * prove this: its subscriber can fail while a non-final machine stays alive.
 *
 * A table indexes each prefix by phase, pending control and time remaining.
 * Histories interleave stale replies, stalled writes and split clock advances.
 * A single scoped subscriber records deliveries and forget in order; the
 * writer records starts and interruptions. The receive finalizer and subscriber
 * exit distinguish release from silence before scope cleanup. Neither reads
 * machine state.
 *
 * This is one attempt, not the session's storage or retry loop. Inputs settle
 * separately, so simultaneous events and slow consumers have no imposed order.
 * Distinct Board times and receipt revisions identify deliveries, not the
 * contents of the game.
 * Session forget is idempotent for one grant; we check when the grant is
 * first cleared, not the unspecified number of callback invocations.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { Observation } from "@tanstack/oracles";
import { LocalMachine } from "@typeonce/effect-machine";
import { lobby, snapshot } from "@word-rally/core/game";
import { Code, Command, Receipt } from "@word-rally/core/protocol";
import {
  Cause,
  DateTime,
  Effect,
  Exit,
  Match,
  Predicate,
  Queue,
  Result,
  Schema,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import * as fc from "fast-check";

import { Offline } from "#room/admission";
import type { Input } from "#room/connection";
import { Signal } from "#room/signal";

import { loadSubject } from "./load-subject.ts";

const machineModule = await loadSubject(import("#room/connection"));
const linkModule = await loadSubject(import("#room/link"));

// Two ids suffice to swap a stale and a current receipt. Keeping them
// explicit lets shrinking remove any intervening controls without rebinding.
const kinds = [
  "Leave",
  "StartCampaign",
  "NextLevel",
  "PlayAgain",
  "SetTheme",
] as const;

const writes = ["success", "fail", "hang"] as const;

const frames = [
  "Board",
  "End",
  "Offline",
  "Displaced",
  "Complete",
  "Defect",
] as const;

const Control = Schema.Struct({
  control: Schema.Literals(kinds),
  id: Schema.String,
  write: Schema.Literals(writes),
});

const Answer = Schema.Struct({ id: Schema.String, left: Schema.Boolean });
const objectStep = Schema.Union([Control, Answer]);

const StepSchema = Schema.Union([
  objectStep,
  Schema.Literals(frames),
  Schema.Int,
]);

type Step = typeof StepSchema.Type;

type History = Step[];

const id = fc.constantFrom("a", "b");

const control = fc.record({
  control: fc.constantFrom(...kinds),
  id,
  write: fc.constantFrom(...writes),
});

const arbitrary = fc.array<Step>(
  fc.oneof(
    control,
    fc.record({ id, left: fc.boolean() }),
    fc.constantFrom(...frames),
    fc.constant("Board"),
    fc.integer({ min: 0, max: 12_001 })
  ),
  { maxLength: 24 }
);

const phases = [
  "AwaitingBoard",
  "Online",
  "Confirming",
  "Disconnected",
  "Ended",
] as const;

type Phase = (typeof phases)[number];

const displaced = "Seat opened elsewhere";
const unavailable = "Could not reach the room";
const uncertain = "Leave could not be confirmed. Reload to try reconnecting.";

// Rows are the caller's admission and delivery rules. A missing transition
// leaves the window intact; neither terminal phase consumes further frames.
const table = {
  AwaitingBoard: {
    board: "Online",
    reply: "AwaitingBoard",
    control: "AwaitingBoard",
    loss: "Disconnected",
    end: "Ended",
  },
  Online: {
    board: "Online",
    reply: "Online",
    control: "Confirming",
    loss: "Disconnected",
    end: "Ended",
  },
  Confirming: {
    board: "Confirming",
    reply: "Online",
    control: "Confirming",
    loss: "Disconnected",
    end: "Ended",
  },
} as const;

// Reduce inputs to a table column and its observable effects. Only the
// pending id can turn a displayed reply into a release.
const incoming = (
  step: Exclude<Step, typeof Control.Type>,
  index: number,
  phase: keyof typeof table,
  pending: typeof Control.Type | undefined,
  remaining: number
) => {
  if (Schema.is(Schema.Int)(step)) {
    return phase !== "Online" && remaining <= 0 ? { loss: unavailable } : {};
  }

  if (Schema.is(Answer)(step)) {
    const matches = step.id === pending?.id;

    if (step.left) {
      return matches && pending?.control === "Leave" ? { end: "" } : {};
    }

    return phase === "AwaitingBoard"
      ? {}
      : {
          frame: `Answer:${step.id}:${index}`,
          next: matches ? table[phase].reply : phase,
        };
  }

  if (step === "Board") {
    return { frame: `Board:${index}`, next: table[phase].board };
  }

  if (step === "End") {
    return { end: "Room closed" };
  }

  if (step === "Defect") {
    return { next: table[phase].loss, frame: "original defect" };
  }

  if (step === "Displaced") {
    return { loss: displaced };
  }

  return { loss: step === "Complete" ? unavailable : "Network lost" };
};

// The session clears a displaced grant on permanent failure. Only ambiguous
// transport loss invokes README's unconfirmed Leave rule.
const disposition = (
  phase: keyof typeof table,
  pending: typeof Control.Type | undefined,
  loss: string | undefined,
  end: string | undefined
) => {
  if (end !== undefined) {
    return {
      phase: table[phase].end,
      delivery: ["forget", `End:${end}`, "completed"],
    };
  }

  if (loss === undefined) {
    return null;
  }

  if (loss !== displaced && pending?.control === "Leave") {
    return {
      phase: table[phase].end,
      delivery: [`End:${uncertain}`, "completed"],
    };
  }

  return {
    phase: table[phase].loss,
    delivery: [`Offline:${loss}:${String(loss !== displaced)}`],
  };
};

const model = (history: History) => {
  let phase: Phase = "AwaitingBoard";
  let pending: typeof Control.Type | undefined;
  let remaining = 12_000;

  const checkpoints = history.map((step, index) => {
    const before = phase;
    const previous = pending;
    const active = before !== "Ended" && before !== "Disconnected";
    const delivery: string[] = [];
    const writing: string[] = [];
    let admission = "none";
    let loss: string | undefined;
    let end: string | undefined;

    if (Schema.is(Control)(step)) {
      admission = "rejected";

      if (phase === "Online") {
        admission = "accepted";
        writing.push(`${step.control}:${step.id}`);
        pending = step;
        remaining = 5000;
        phase = table[phase].control;

        if (step.write === "fail") {
          loss = "Write failed";
        }
      }
    } else if (active) {
      if (Schema.is(Schema.Int)(step)) {
        remaining -= step;
      }

      const result = incoming(step, index, before, pending, remaining);
      ({ loss, end } = result);
      phase = result.next ?? before;

      if (result.frame !== undefined) {
        delivery.push(result.frame);
      }
    }

    const terminal = active
      ? disposition(before, pending, loss, end)
      : undefined;

    if (terminal) {
      ({ phase } = terminal);
      delivery.push(...terminal.delivery);
    }

    if (phase !== "Confirming") {
      if (previous?.write === "hang") {
        writing.push(`cancel:${previous.id}`);
      }

      pending = undefined;
    }

    return {
      before,
      phase,
      previous,
      gate: {
        released: phase === "Ended" || phase === "Disconnected",
        online: phase === "Online",
        admission,
        writing,
      },
      delivery,
    };
  });

  return { checkpoints };
};

const board = snapshot(lobby("day"), 1, DateTime.makeUnsafe(0));

// Drain runnable work, not time. The queue can still accept a late frame
// after the subscriber has gone away; such a frame must never reopen a link.
const run = Effect.fnUntraced(function* run(
  history: History,
  observe: (checkpoint: string, value: Observation["value"]) => void
) {
  const queue = yield* Queue.unbounded<Input, Offline | Cause.Done>();
  const writing: string[] = [];
  const delivery: string[] = [];
  const defect = new Error("Cannot timestamp the next board");
  let released = false;
  let forgotten = false;
  let mode: (typeof writes)[number] = "success";

  const opened = yield* Effect.exit(
    Effect.suspend(() =>
      linkModule().openLink(
        Stream.fromQueue(queue).pipe(
          Stream.ensuring(
            Effect.sync(() => {
              released = true;
            })
          )
        ),
        Effect.fnUntraced(function* write(action) {
          writing.push(`${action._tag}:${action.id}`);

          if (mode === "fail") {
            return yield* new Offline({
              reason: "Write failed",
              retryable: true,
            });
          }

          if (mode === "hang") {
            return yield* Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  writing.push(`cancel:${action.id}`);
                })
              )
            );
          }

          return yield* Effect.void;
        }),
        Effect.sync(() => {
          if (!forgotten) {
            delivery.push("forget");
            forgotten = true;
          }
        })
      )
    )
  );

  if (Exit.isFailure(opened)) {
    observe("adapter failure", Cause.pretty(opened.cause));

    return;
  }

  const link = opened.value;

  yield* Stream.suspend(() => link.changes).pipe(
    Stream.runForEach((signal) =>
      Effect.sync(() => {
        if (Signal.is("Board")(signal)) {
          delivery.push(`Board:${signal.time}`);
        } else if (Signal.is("Answer")(signal)) {
          delivery.push(
            `${
              (signal.receipt.outcome === "Left" ? "Left:" : "Answer:") +
              signal.receipt.id
            }:${signal.receipt.revision}`
          );
        } else {
          delivery.push(`End:${signal.reason}`);
        }
      })
    ),
    Effect.onExit((exit) =>
      Effect.sync(() => {
        if (Exit.isSuccess(exit)) {
          delivery.push("completed");

          return;
        }

        const failure = Exit.findDefect(exit);

        if (Result.isSuccess(failure)) {
          delivery.push(
            failure.success === defect ? "original defect" : "unexpected defect"
          );

          return;
        }

        const error = Cause.findError(exit.cause);

        if (Result.isSuccess(error)) {
          delivery.push(
            `Offline:${error.success.reason}:${String(error.success.retryable)}`
          );
        } else {
          delivery.push("interrupted");
        }
      })
    ),
    Effect.forkScoped
  );
  const { currentDispatcher } = yield* Effect.fiber;
  yield* TestClock.adjust(0);
  currentDispatcher.flush();

  for (const [index, step] of history.entries()) {
    let admission = "none";

    if (Schema.is(Schema.Int)(step)) {
      yield* TestClock.adjust(step);
    } else if (Schema.is(objectStep)(step)) {
      if ("control" in step) {
        mode = step.write;

        const fields = { id: step.id, campaign: "day" };

        const action = Match.value(step.control).pipe(
          Match.when("NextLevel", () =>
            Command.cases.NextLevel.make({ ...fields, round: "day.1" })
          ),
          Match.when("SetTheme", () =>
            Command.cases.SetTheme.make({ ...fields, theme: "classic" })
          ),
          Match.orElse((kind) => Command.cases[kind].make(fields))
        );

        admission = yield* Effect.suspend(() => link.sendControl(action)).pipe(
          Effect.matchCause({
            onSuccess: () => "accepted",
            onFailure: (cause) => {
              const error = Cause.findError(cause);

              if (Result.isFailure(error)) {
                return Cause.pretty(cause);
              }

              if (!Schema.is(Offline)(error.success)) {
                return "invalid control failure";
              }

              return error.success.retryable ? "retryable" : "rejected";
            },
          })
        );
      } else {
        yield* Queue.offer(
          queue,
          Signal.Answer({
            receipt: Receipt.make({
              id: step.id,
              outcome: step.left ? "Left" : "Slow down",
              revision: index,
              points: 0,
              finder: null,
            }),
          })
        );
      }
    } else if (step === "Board") {
      yield* Queue.offer(
        queue,
        Signal.Board({
          board,
          code: Code.make("ABCD"),
          player: null,
          time: index,
        })
      );
    } else if (step === "End") {
      yield* Queue.offer(queue, Signal.End({ reason: "Room closed" }));
    } else if (step === "Defect") {
      yield* Queue.failCause(queue, Cause.die(defect));
    } else if (step === "Complete") {
      yield* Queue.end(queue);
    } else {
      yield* Queue.fail(
        queue,
        new Offline({
          reason: step === "Displaced" ? displaced : "Network lost",
          retryable: step === "Offline",
        })
      );
    }

    yield* TestClock.adjust(0);
    currentDispatcher.flush();
    observe("gate", {
      released,
      online: Effect.isEffect(link.isOnline)
        ? yield* link.isOnline.pipe(
            Effect.matchCause({
              onSuccess: (online) => online,
              onFailure: (cause) => Cause.pretty(cause),
            })
          )
        : "missing gate",
      admission,
      writing: writing.splice(0),
    });
    observe("delivery", delivery.splice(0));
  }
});

// Each prefix fits the same arbitrary as the generated tail. The one-ms
// splits expose early deadlines as well as windows reset by intervening data.
const leave = { control: "Leave", id: "a", write: "success" } as const;
const start = { control: "StartCampaign", id: "b", write: "hang" } as const;
const left = { id: "a", left: true };
const stale = { id: "b", left: true };

const path = (name: string, enters: string[], ...prefix: History) => ({
  name,
  enters,
  build: (base: History): History => [...prefix, ...base].slice(0, 24),
});

const histories = {
  arbitrary,
  runs: 30,
  fixedSeeds: [12_005],
  states: [...phases, "released", "displaced Leave", "fatal receive"],
  measured: ["after terminal"],
  constructed: [
    ...kinds.map((kind) =>
      path(
        `admit ${kind}`,
        ["Confirming"],
        "Board",
        { ...start, control: kind },
        stale,
        5000
      )
    ),
    path(
      "silent admission",
      ["AwaitingBoard", "Disconnected"],
      leave,
      left,
      11_999,
      1,
      "Board"
    ),
    path(
      "late admission",
      ["Online"],
      11_999,
      "Board",
      12_000,
      "Board",
      { ...left, left: false },
      left
    ),
    path(
      "release",
      ["Confirming", "released"],
      "Board",
      start,
      leave,
      stale,
      "Board",
      { ...left, left: false },
      { ...stale, left: false },
      5000,
      leave
    ),
    path(
      "confirmed Leave",
      ["Ended"],
      "Board",
      leave,
      stale,
      "Board",
      left,
      leave
    ),
    path(
      "denied Leave",
      ["released"],
      "Board",
      { ...leave, write: "hang" },
      { ...left, left: false },
      5000,
      left,
      start
    ),
    path("uncertain Leave", ["Ended"], "Board", leave, 4999, "Board", stale, 1),
    path("ordinary timeout", ["Disconnected"], "Board", start, stale, 4999, 1),
    path("failed Leave", ["Ended"], "Board", { ...leave, write: "fail" }),
    path("failed start", ["Disconnected"], "Board", {
      ...start,
      write: "fail",
    }),
    path("server expiry", ["Ended"], "Board", start, "End"),
    path("clean close", ["Disconnected"], "Board", "Complete"),
    path("network loss", ["Disconnected"], "Board", start, "Offline"),
    path("permanent loss", ["Disconnected"], "Board", "Displaced"),
    path("fatal receive", ["fatal receive"], "Board", "Defect", leave, "Board"),
    path("displaced Leave", ["displaced Leave"], "Board", leave, "Displaced"),
  ],
};

const driver = async (
  history: History,
  observe: (checkpoint: string, value: Observation["value"]) => void
) => {
  const exit = await Effect.runPromiseExit(
    run(history, observe).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  );

  if (Exit.isFailure(exit)) {
    // A broken adapter is evidence; an invalid observation is a harness error.
    for (const reason of exit.cause.reasons) {
      if (
        Cause.isDieReason(reason) &&
        Predicate.isError(reason.defect) &&
        reason.defect.name === "OracleDataError"
      ) {
        throw reason.defect;
      }
    }

    observe("adapter failure", Cause.pretty(exit.cause));
  }
};

const reached = (
  history: History,
  _trace: readonly Observation[],
  expected: ReturnType<typeof model>
) => {
  const entered = new Set<string>(["AwaitingBoard"]);

  for (const [
    index,
    { phase, before, previous },
  ] of expected.checkpoints.entries()) {
    const step = history[index];
    entered.add(phase);

    if (step === "Defect" && before === "Online") {
      entered.add("fatal receive");
    }

    if (
      before === "Confirming" &&
      step === "Displaced" &&
      previous?.control === "Leave"
    ) {
      entered.add("displaced Leave");
    }

    if (before === "Confirming" && phase === "Online") {
      entered.add("released");
    }

    if (before === "Ended" || before === "Disconnected") {
      entered.add("after terminal");
    }
  }

  return entered;
};

// Compare each settled prefix separately so a later close cannot hide an
// early release or a forgotten seat. The other law judges the other channel.
const check =
  (channel: "gate" | "delivery") =>
  (
    _: History,
    trace: readonly Observation[],
    expected: ReturnType<typeof model>
  ) => {
    const failure = trace.find((item) => item.checkpoint === "adapter failure");

    if (failure) {
      return differs("openLink", channel, failure.value, "opened") ?? pass;
    }

    const actual = trace.filter((item) => item.checkpoint === channel);

    for (const [index, point] of expected.checkpoints.entries()) {
      const mismatch = differs(
        `${channel} ${index}`,
        channel,
        actual[index]?.value,
        point[channel]
      );

      if (mismatch) {
        return mismatch;
      }
    }

    return (
      differs("length", channel, actual.length, expected.checkpoints.length) ??
      pass
    );
  };

oracleProperty({
  id: "connection control window",
  owns: ["src/room/connection.ts", "src/room/link.ts"],
  law: {
    statement:
      "For every attempt only Online admits one write; pending confirmation blocks admission until a matching reply releases it and cancels any stalled write. Terminal attempts release the receiver.",
    authority:
      "README Effect UI and connection.machine.test.ts: only Online accepts controls and a denial cancels its timer and outstanding write.",
    limits: "Serial inputs, two ids, one attempt of up to 24 inputs.",
  },
  histories,
  model,
  driver,
  reached,
  check: check("gate"),
  calibrations: [
    {
      name: "second control admitted",
      law: "gate",
      history: { constructed: "release" },
      corrupt: (trace) =>
        trace.map((item, i) =>
          i === 4
            ? {
                checkpoint: "gate",
                value: {
                  released: false,
                  online: false,
                  admission: "accepted",
                  writing: ["Leave:a"],
                },
              }
            : item
        ),
    },
  ],
});

oracleProperty({
  id: "connection delivery and seat",
  owns: ["src/room/connection.ts", "src/room/link.ts"],
  law: {
    statement:
      "For every attempt changes forwards admitted frames and preserves the first terminal reason and seat disposition, including permanent displacement during Leave. End completes the subscriber and fatal receive preserves the original defect.",
    authority:
      "README Effect UI (seat ownership and unconfirmed Leave) and the adopted socket attempt contract: deadlines, permanent displacement, fatal receive, clean close and server End.",
    limits:
      "One prompt subscriber; distinct frame markers, not game content; no concurrent ties, retry loop, storage implementation or exact callback count.",
  },
  histories,
  model,
  driver,
  reached,
  check: check("delivery"),
  calibrations: [
    {
      name: "lost original defect",
      law: "delivery",
      history: { constructed: "fatal receive" },
      corrupt: (trace) =>
        trace.map((item, i) =>
          i === 3
            ? { checkpoint: "delivery", value: ["unexpected defect"] }
            : item
        ),
    },
    {
      name: "confirmed Leave retains grant",
      law: "delivery",
      history: { constructed: "confirmed Leave" },
      corrupt: (trace) =>
        trace.map((item, i) =>
          i === 9
            ? { checkpoint: "delivery", value: ["End:", "completed"] }
            : item
        ),
    },
  ],
});

// A failed adapter stream can mask a machine still waiting for another
// event. Join and a draining lifecycle subscriber distinguish that from a
// terminal machine. No timeout or scope teardown gets to finish either one.
const closure = fc.record({
  boards: fc.integer({ min: 0, max: 5 }),
  terminal: fc.constantFrom("End", "Complete"),
});

const ClosurePlan = Schema.Struct({
  boards: Schema.Int,
  terminal: Schema.Literals(["End", "Complete"]),
});

type Closure = typeof ClosurePlan.Type;

const lifecycle = Effect.fnUntraced(function* lifecycle(
  plan: Closure,
  observe: (checkpoint: string, value: Observation["value"]) => void
) {
  const queue = yield* Queue.unbounded<Input, Offline | Cause.Done>();

  const started = yield* Effect.exit(
    Effect.suspend(() =>
      LocalMachine.start(
        machineModule().connection(Stream.fromQueue(queue), () => Effect.void)
      )
    )
  );

  if (Exit.isFailure(started)) {
    observe("start", Cause.pretty(started.cause));

    return;
  }

  const ref = started.value;
  const { currentDispatcher } = yield* Effect.fiber;
  const joined = yield* Effect.forkScoped(ref.join);
  const subscriber = yield* Effect.forkScoped(Stream.runDrain(ref.changes));

  const checkpoint = Effect.fnUntraced(function* checkpoint(label: string) {
    yield* TestClock.adjust(0);
    currentDispatcher.flush();
    observe(
      label,
      [joined.pollUnsafe(), subscriber.pollUnsafe()].map((exit) => {
        if (exit === undefined) {
          return "pending";
        }

        return Exit.isSuccess(exit) ? "done" : Cause.pretty(exit.cause);
      })
    );
  });

  yield* checkpoint("open");

  for (let index = 0; index < plan.boards; index += 1) {
    yield* Queue.offer(
      queue,
      Signal.Board({
        board,
        code: Code.make("ABCD"),
        player: null,
        time: index,
      })
    );
    yield* checkpoint(`Board ${index}`);
  }

  yield* plan.terminal === "End"
    ? Queue.offer(queue, Signal.End({ reason: "Room closed" }))
    : Queue.end(queue);

  yield* checkpoint("terminal");
});

oracleProperty({
  id: "connection machine finality",
  owns: ["src/room/connection.ts"],
  law: {
    statement:
      "For every server End or clean receive completion, the attempt finishes both join and lifecycle subscription before its scope closes.",
    authority:
      "README Effect UI: each socket runs a scoped statechart. The adopted attempt lifecycle contract requires join and lifecycle completion on server End and clean close.",
    limits:
      "Zero to five Boards, one terminal input, no competing controls; observes completion rather than internal status.",
  },
  histories: {
    arbitrary: closure,
    runs: 25,
    fixedSeeds: [12_005],
    states: ["End", "Complete"],
    measured: ["before first Board"],
    constructed: [
      {
        name: "expiry",
        enters: ["End"],
        build: (base) => ({ ...base, terminal: "End" as const }),
      },
      {
        name: "closed socket",
        enters: ["Complete"],
        build: (base) => ({ ...base, terminal: "Complete" as const }),
      },
    ],
  },
  reached: (plan) =>
    plan.boards === 0 ? [plan.terminal, "before first Board"] : [plan.terminal],
  model: (plan) => [
    { checkpoint: "open", value: ["pending", "pending"] },
    ...Array.from({ length: plan.boards }, (_, index) => ({
      checkpoint: `Board ${index}`,
      value: ["pending", "pending"],
    })),
    { checkpoint: "terminal", value: ["done", "done"] },
  ],
  driver: async (plan, observe) => {
    await Effect.runPromise(
      lifecycle(plan, observe).pipe(
        Effect.scoped,
        Effect.provide(TestClock.layer())
      )
    );
  },
  check: (_, trace, expected) =>
    differs("lifecycle", "finality", trace, expected) ?? pass,
  calibrations: [
    {
      name: "orphaned subscriber",
      law: "finality",
      history: { constructed: "closed socket" },
      corrupt: (trace) =>
        trace.map((item) =>
          item.checkpoint === "terminal"
            ? { checkpoint: item.checkpoint, value: ["done", "pending"] }
            : item
        ),
    },
  ],
});
