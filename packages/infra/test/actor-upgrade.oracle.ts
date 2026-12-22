/**
 * An upgraded socket has five seconds to claim a seat. We check the response,
 * attachment, receipts and close calls of src/rooms/actor.ts#actor.
 *
 * ```ts
 * actor.fetch // → upgrade /socket, close unadmitted peers after five seconds
 * actor.webSocketMessage(peer, lateTicket) // → no attachment after timeout
 * ```
 *
 * What if delivery stalls after admission commits? The seat is already
 * claimed, even if the first board never reaches the peer. Missing and
 * expired rooms refuse the upgrade before allocating a socket pair.
 *
 * For every upgrade, admission or close cancels its five-second deadline.
 * A timed-out socket closes once and cannot be admitted by a late ticket.
 * A command pipelined behind admission receives its receipt. Interrupting the
 * first board delivery cannot undo the attachment or rearm the deadline.
 * A virtual clock varies the first frame on either side of that deadline.
 * The driver compares callbacks at 4999 and 5000 ms, including interruption
 * on either side of commit. Simultaneous completion can have either winner;
 * no real transport or fragmented frames are involved.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { Observation } from "@tanstack/oracles";
import {
  Admit,
  Command,
  Message,
  admitJson,
  commandJson,
  messageJson,
} from "@word-rally/core/protocol";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Predicate, Deferred, Fiber, Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { TestClock } from "effect/testing";

import { loadModule } from "./support/load-module.ts";

const loadUpgrade = await loadModule(import("./support/upgrade.ts"));
const loadActor = await loadModule(import("../src/rooms/actor.ts"));

type Observe = (checkpoint: string, value: Observation["value"]) => void;

// Defects and codec failures are observations too: the comparison names the
// first missing operation, even when a corrupted row prevents the next call.
const runObserved = async <E>(
  observe: Observe,
  task: Effect.Effect<void, E, RuntimeContext>
) => {
  try {
    await Effect.runPromise(task.pipe(Effect.provide(RuntimeContext.phantom)));
  } catch (error) {
    observe("failed operation", String(error));
  }
};

// The handshake has one terminal decision. A ticket sent after timeout is
// still valid for a different socket, but cannot resurrect the closed one.
const handshakes = [
  "idle",
  "late",
  "admit",
  "malformed",
  "disconnect",
  "error",
  "command",
  "overlap",
  "rejected ticket",
  "pipeline",
  "queued malformed",
  "queued after rejection",
  "interrupted delivery",
  "interrupted transaction",
] as const;

const refusedUpgrades = Effect.gen(function* refusedUpgrades() {
  const { actor } = yield* loadActor;
  const { upgradeFixture } = yield* loadUpgrade;
  const refusals = [];

  const missing = yield* upgradeFixture(actor, { create: false });
  const expired = yield* upgradeFixture(actor);
  yield* TestClock.adjust(60_000);

  for (const unavailable of [missing, expired]) {
    const response = yield* unavailable.fetch();
    refusals.push({
      status: response.status,
      body: yield* Effect.tryPromise({
        try: async () => await HttpServerResponse.toWeb(response).json(),
        catch: String,
      }),
      cache: response.headers["cache-control"],
      pairs: unavailable.pairs(),
    });
  }

  return refusals;
});

const handshakeLaw = "one admission deadline";

const isDeadline = Schema.is(
  Schema.Struct({
    done: Schema.Literal(true),
    blocked: Schema.Boolean,
    attached: Schema.Boolean,
    cancelled: Schema.Boolean,
    frames: Schema.Int,
    receipts: Schema.Array(Schema.Unknown),
    closes: Schema.Array(Schema.Array(Schema.Unknown)),
  })
);

oracleProperty({
  id: "room-upgrade",
  owns: [
    "src/rooms/actor.ts#actor",
    "src/rooms/actor.ts#settle",
    "src/rooms/actor.ts#orElse",
    "src/rooms/actor.ts#webSocketClose",
  ],
  law: {
    statement:
      "For every upgraded socket, committed admission retires the five-second deadline even on interruption and preserves queued frames; close also retires it; an idle socket closes once with 4003 and cannot claim a ticket later.",
    authority:
      "test/actor.upgrade.test.ts: five-second deadline, cancellation and no attachment on a closed socket.",
    limits:
      "One actor, one upgrade; ordered callbacks at 4999 and 5000 ms. No transport stack, frame fragmentation or choice of winner for simultaneous completion.",
  },
  histories: { enumerated: handshakes, states: handshakes },
  reached: (handshake, trace) => {
    const value = trace[0]?.value;

    if (!isDeadline(value)) {
      return [];
    }

    const [code, reason] = value.closes[0] ?? [];
    const timedOut = reason === "Admission timeout";
    const denied = reason === "Admission denied";
    const accepted = value.attached && value.cancelled;
    const receipt = accepted && value.receipts.length > 0;

    const detached = value.cancelled && !value.attached;

    const reached = {
      idle: timedOut,
      late: timedOut && !value.attached,
      admit: accepted && value.frames > 0,
      malformed: reason === "Invalid ticket",
      error: detached && value.closes.length === 0,
      disconnect: detached && code === 1000,
      command: receipt,
      overlap: value.blocked && (value.attached || timedOut),
      "rejected ticket": denied,
      pipeline: value.blocked && receipt,
      "queued malformed": value.blocked && code === 1008,
      "queued after rejection": value.blocked && denied,
      "interrupted delivery": value.blocked && accepted && value.frames === 0,
      "interrupted transaction": value.blocked && timedOut,
    };

    return reached[handshake] ? [handshake] : [];
  },
  model: (handshake) => {
    const attached = [
      "admit",
      "command",
      "overlap",
      "pipeline",
      "queued malformed",
      "interrupted delivery",
    ].includes(handshake);

    const waiting = ["idle", "late", "interrupted transaction"].includes(
      handshake
    );

    const denied = {
      malformed: [[4003, "Invalid ticket"]],
      command: [[1000, "Disconnected"]],
      disconnect: [[1000, "Disconnected"]],
      "rejected ticket": [[4003, "Admission denied"]],
      "queued after rejection": [[4003, "Admission denied"]],
      "queued malformed": [[1008, "Invalid command"]],
    };

    const rejected =
      handshake === "command" ||
      handshake === "disconnect" ||
      handshake === "malformed" ||
      handshake === "rejected ticket" ||
      handshake === "queued after rejection" ||
      handshake === "queued malformed"
        ? denied[handshake]
        : [];

    const result = {
      refusals:
        handshake === "idle"
          ? Array.from({ length: 2 }, () => ({
              status: 404,
              body: "Unknown room",
              cache: "no-store",
              pairs: 0,
            }))
          : [],
      statuses: [404, 404, 404, 404, 101],
      blocked: [
        "overlap",
        "pipeline",
        "queued malformed",
        "queued after rejection",
        "interrupted delivery",
        "interrupted transaction",
      ].includes(handshake),
      early: rejected,
      cancelled: !waiting && handshake !== "overlap",
      closes: waiting ? [[4003, "Admission timeout"]] : rejected,
      done: true,
      attached,
      claimed: attached,
      receipts:
        handshake === "command" || handshake === "pipeline"
          ? [["after-admit", "OK", 2]]
          : [],
      // A host theme change sends both its private receipt and the updated board.
      frames:
        Number(attached && handshake !== "interrupted delivery") +
        2 * Number(handshake === "command" || handshake === "pipeline"),
    };

    // A transaction straddling 5s may commit or lose to timeout, never both.
    return handshake === "overlap"
      ? [
          result,
          {
            ...result,
            closes: [[4003, "Admission timeout"]],
            attached: false,
            claimed: false,
            frames: 0,
          },
        ]
      : [result];
  },
  driver: async (handshake, observe) => {
    await runObserved(
      observe,
      Effect.gen(function* upgrade() {
        const { actor } = yield* loadActor;
        const { upgradeFixture } = yield* loadUpgrade;
        const refusals = handshake === "idle" ? yield* refusedUpgrades : [];

        const room = yield* upgradeFixture(actor);

        const statuses = [
          (yield* room.fetch("/other")).status,
          (yield* room.fetch("/socket", "websocket", "POST")).status,
          (yield* room.fetch("/socket", "")).status,
          (yield* room.fetch("/socket", "h2c")).status,
          (yield* room.fetch()).status,
        ];

        yield* TestClock.adjust(4999);

        if (["admit", "command"].includes(handshake)) {
          yield* room.send();
        }

        const themeFrame = Effect.gen(function* themeFrame() {
          const { campaign } = room.room().game;

          const command = Command.cases.SetTheme.make({
            campaign,
            id: "after-admit",
            theme: "01",
          });

          return yield* Schema.encodeEffect(commandJson)(command);
        });

        if (handshake === "command") {
          yield* room.send(yield* themeFrame);
          yield* room.close();
        }

        const badTicket = yield* Schema.encodeEffect(admitJson)(
          Admit.make({ ticket: "missing" })
        );

        const entered = yield* Deferred.make<true>();
        const release = yield* Deferred.make<true>();
        let first;

        if (
          [
            "overlap",
            "pipeline",
            "queued malformed",
            "queued after rejection",
            "interrupted delivery",
            "interrupted transaction",
          ].includes(handshake)
        ) {
          const pause =
            handshake === "interrupted delivery"
              ? room.pauseDelivery
              : room.pause;

          pause(
            Deferred.succeed(entered, true).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.asVoid
            )
          );
          const refused = handshake === "queued after rejection";

          const admission = yield* Effect.forkChild(
            room.send(refused ? badTicket : undefined)
          );

          yield* Effect.raceFirst(
            Deferred.await(entered),
            Fiber.join(admission)
          );

          if (handshake === "overlap") {
            first = admission;
          } else if (
            refused ||
            handshake === "pipeline" ||
            handshake === "queued malformed"
          ) {
            const frame = handshake === "pipeline" ? yield* themeFrame : "{";

            const queued = yield* Effect.forkChild(
              room.send(refused ? undefined : frame),
              {
                startImmediately: true,
              }
            );

            yield* Deferred.succeed(release, true);
            yield* Fiber.joinAll([admission, queued]);
          } else {
            yield* Fiber.interrupt(admission);
          }
        }

        if (handshake === "rejected ticket") {
          yield* room.send(badTicket);
          yield* room.send();
        }

        if (handshake === "malformed") {
          yield* room.send("{");
        }

        if (["error", "disconnect"].includes(handshake)) {
          yield* room.close(handshake === "error" ? "error" : "close");
        }

        yield* TestClock.adjust(0);
        const early = [...room.closes];
        const cancelled = yield* Deferred.isDone(room.finished);
        yield* TestClock.adjust(1);

        if (first) {
          yield* Deferred.succeed(release, true);
          yield* Fiber.join(first);
          yield* TestClock.adjust(0);
        }

        if (handshake === "late") {
          yield* room.send();
        }

        observe("deadline", {
          refusals,
          statuses,
          blocked: yield* Deferred.isDone(entered),
          early,
          cancelled,
          closes: room.closes,
          done: yield* Deferred.isDone(room.finished),
          attached: room.attached(),
          claimed: room.room().seats[0]?.claimed,
          frames: room.frames.length,
          receipts: room.frames.flatMap((raw) => {
            const message = Schema.decodeUnknownSync(messageJson)(raw);

            return Message.guards.CommandResult(message)
              ? [[message.id, message.outcome, message.revision]]
              : [];
          }),
        });
      }).pipe(Effect.provide(TestClock.layer()))
    );
  },
  check: (_, trace, allowed) => {
    const observed = trace[0]?.value;

    if (
      allowed.some(
        (value) => !differs("deadline", handshakeLaw, observed, value)
      )
    ) {
      return pass;
    }

    return differs("deadline", handshakeLaw, observed, allowed[0]) ?? pass;
  },
  calibrations: [
    {
      name: "ignore a missed deadline",
      history: { enumerated: 0 },
      law: handshakeLaw,
      corrupt: (trace) =>
        trace.map(({ checkpoint, value }) => ({
          checkpoint,
          value: Predicate.isObject(value) ? { ...value, closes: [] } : value,
        })),
    },
  ],
});
