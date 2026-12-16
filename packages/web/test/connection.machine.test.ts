import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { LocalMachine, Machine } from "@typeonce/effect-machine";
import { MachineTest } from "@typeonce/effect-machine/testing";
import { lobby, snapshot } from "@word-rally/core/game";
import { Code, Command, Receipt } from "@word-rally/core/protocol";
import { sleepWitness } from "@word-rally/test-support/sync";
import {
  Arbitrary,
  DateTime,
  Duration,
  Effect,
  Equal,
  Match,
  Predicate,
  Queue,
  Schema,
  Stream,
} from "effect";

import { Link, Signal, connection } from "../src/room/connection.ts";
import type { Control, Input } from "../src/room/connection.ts";

const fields = { id: "current", campaign: "day" };

const actions = [
  Command.cases.Leave.make(fields),
  Command.cases.StartCampaign.make(fields),
  Command.cases.NextLevel.make({ ...fields, round: "day.1" }),
  Command.cases.PlayAgain.make(fields),
  Command.cases.SetTheme.make({ ...fields, theme: "classic" }),
] as const;

const board = Signal.Board({
  board: snapshot(lobby("day"), 1, DateTime.makeUnsafe(0)),
  code: Code.make("ABCD"),
  player: null,
  time: 0,
});

const answer = (id: string, outcome: "Slow down" | "Left") =>
  Signal.Answer({
    receipt: Receipt.make({
      id,
      outcome,
      revision: 1,
      points: 0,
      finder: null,
    }),
  });

const commands = MachineTest.runtimeCommands(
  connection(Stream.never, () => Effect.never),
  {
    minCommands: 1,
    maxCommands: 3,
    includeStop: false,
    advanceArbitrary: Arbitrary.schema(
      Schema.Literals([1, 1000, 4999, 5000, 5001])
    ),
  }
);

it.effect.prop(
  "connection plans agree with live controls across frames, deadlines and shutdown",
  [
    commands.arbitrary,
    commands.arbitrary,
    commands.arbitrary,
    commands.arbitrary,
  ],
  ([beforeBoard, onlineCommands, confirming, terminal]) =>
    Effect.gen(function* controls() {
      const frames = yield* Queue.bounded<Input>(4);
      const writes = yield* Queue.unbounded<typeof Control.Type>();
      const interrupted = yield* Queue.unbounded<string>();
      const witness = yield* sleepWitness();

      const machine = connection(Stream.fromQueue(frames), (control) =>
        Queue.offer(writes, control).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Queue.offer(interrupted, control.id))
        )
      );

      const ref = yield* LocalMachine.start(machine).pipe(witness.provide);
      const probe = yield* MachineTest.probe(machine, ref);
      const laws = MachineTest.runtimeInvariants(machine);

      const verify = Effect.fnUntraced(function* checkCommands(
        ...sequence: MachineTest.RuntimeCommand<
          Machine.Machine.InputEvent<typeof machine>
        >[]
      ) {
        const transcript = yield* MachineTest.verifyCausalCommands(
          probe,
          sequence,
          {
            invariants: [
              laws.command(
                "only online controls start confirmation",
                ({ result, previous, snapshot: current }) =>
                  Match.value(result).pipe(
                    Match.tag(
                      "SendProcessed",
                      ({ step }) =>
                        previous?.snapshot.status !== "stopped" &&
                        step.handled ===
                          Link.matches(step.before, "Socket.Online") &&
                        (!step.handled ||
                          Link.matches(step.after, "Socket.Confirming"))
                    ),
                    Match.tag(
                      "SendRejected",
                      () => current.status === "stopped"
                    ),
                    Match.orElse(() => true)
                  )
              ),
              laws.snapshot(
                "a live socket retains its board or latest answer",
                ({ snapshot: current }) =>
                  current.status !== "failed" &&
                  Link.matches(current.state, "Socket.AwaitingBoard") ===
                    (current.state.value.frame === null)
              ),
            ],
          }
        );

        yield* MachineTest.assertPlannerRuntimeAgreement(machine, transcript);

        return transcript.final;
      });

      const [controlSchema] = Machine.inputEventSchemas(machine);
      assert.ok(controlSchema);

      const send = MachineTest.sendCommand(
        yield* controlSchema.makeEffect({ action: actions[0] })
      );

      yield* witness.awaitArmed("12 seconds");

      const waiting = yield* verify(
        ...beforeBoard.slice(0, 2),
        send,
        MachineTest.advanceCommand("1 second")
      );

      assert.ok(Link.matches(waiting.state, "Socket.AwaitingBoard"));
      assert.equal(yield* Queue.size(writes), 0);

      yield* Queue.offer(frames, board);
      yield* Machine.waitFor(ref, ({ state }) =>
        Link.matches(state, "Socket.Online")
      );

      for (const action of actions) {
        const submit = MachineTest.sendCommand(
          yield* controlSchema.makeEffect({ action })
        );

        yield* verify(MachineTest.checkpointCommand("board"), submit);
        yield* witness.awaitArmed("5 seconds");
        assert.deepEqual(yield* Queue.take(writes), action);

        const stale = answer("previous", "Slow down");
        yield* Queue.offer(frames, stale);
        yield* Machine.waitFor(ref, ({ state }) =>
          Equal.equals(state.value.frame, stale)
        );

        const pending = yield* verify(
          send,
          ...confirming.filter(
            (command) => !Predicate.isTagged(command, "Advance")
          ),
          MachineTest.advanceCommand("1 second")
        );

        assert.ok(Link.matches(pending.state, "Socket.Confirming"));
        assert.deepEqual(pending.state.value.frame, stale);
        assert.equal(yield* Queue.size(writes), 0);

        const denied = answer(action.id, "Slow down");
        yield* Queue.offer(frames, denied);
        assert.equal(yield* Queue.take(interrupted), action.id);

        const online = yield* verify(
          MachineTest.checkpointCommand("denied"),
          MachineTest.advanceCommand("15 seconds")
        );

        assert.ok(Link.matches(online.state, "Socket.Online"));
        assert.deepEqual(online.state.value.frame, denied);
      }

      // One generated command may win the window; otherwise the fallback opens it.
      yield* verify(...onlineCommands.slice(0, 1), send);
      yield* witness.awaitArmed("5 seconds");
      const accepted = yield* Queue.take(writes);
      let elapsed = 0;

      for (const command of confirming) {
        if (Predicate.isTagged(command, "Advance")) {
          elapsed += Duration.toMillis(
            Duration.fromInputUnsafe(command.duration)
          );
        }

        const result = yield* verify(command);

        if (elapsed >= 5000) {
          assert.equal(result.status, "done");
          assert.ok(
            Link.matches(
              result.state,
              Command.guards.Leave(accepted) ? "Ended" : "Disconnected"
            )
          );
          break;
        }

        assert.equal(result.status, "active");
        assert.ok(Link.matches(result.state, "Socket.Confirming"));
      }

      const expired = elapsed >= 5000;

      if (!expired) {
        yield* verify(MachineTest.stopCommand());
      }

      // Causal verification only classifies StoppedError as rejection after
      // explicit stop. A naturally completed attempt rejects at the ref too.
      for (const command of [
        ...terminal,
        MachineTest.advanceCommand("5 seconds"),
        send,
      ]) {
        if (expired && Predicate.isTagged(command, "Send")) {
          const error = yield* Effect.flip(probe.sendAndAwait(command.event));
          assert.ok(Predicate.isTagged(error, "StoppedError"));
        } else {
          const final = yield* verify(command);
          assert.equal(final.status, expired ? "done" : "stopped");
        }
      }

      assert.equal(yield* Queue.take(interrupted), accepted.id);
      assert.equal(yield* Queue.size(writes), 0);
    }),
  { arbitrary: { seed: "connection-controls", runs: 12 } }
);
