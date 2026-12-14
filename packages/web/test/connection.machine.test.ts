import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { LocalMachine, Machine } from "@typeonce/effect-machine";
import { MachineTest } from "@typeonce/effect-machine/testing";
import { lobby, snapshot } from "@word-rally/core/game";
import { Code, Command, Receipt } from "@word-rally/core/protocol";
import {
  DateTime,
  Deferred,
  Effect,
  Option,
  Queue,
  Ref,
  Schema,
  Stream,
  Struct,
} from "effect";
import { TestClock } from "effect/testing";

import { unavailable } from "../src/room/admission.ts";
import { Events, Link, Signal, connection } from "../src/room/connection.ts";
import type { Input } from "../src/room/connection.ts";

const action = Command.cases.Leave.make({ id: "exit", campaign: "day" });
const leave = Events.Control({ action });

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

it.effect(
  "only Online accepts Leave and a denial cancels its timer and outstanding write",
  () =>
    Effect.gen(function* controls() {
      const frames = yield* Queue.bounded<Input>(4);
      const writes = yield* Ref.make(0);
      const interrupted = yield* Deferred.make<undefined>();

      const machine = connection(Stream.fromQueue(frames), () =>
        Ref.update(writes, (n) => n + 1).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))
        )
      );

      const ref = yield* LocalMachine.start(machine);
      const probe = yield* MachineTest.probe(machine, ref);
      assert.equal(ref.id, "RoomConnection");
      assert.equal((yield* probe.sendAndAwait(leave)).handled, false);
      assert.equal(yield* Ref.get(writes), 0);
      yield* Queue.offer(frames, board);
      yield* Machine.waitFor(ref, ({ state }) =>
        Link.matches(state, "Socket.Online")
      );
      const accepted = yield* probe.sendAndAwait(leave);
      assert.ok(accepted.handled);
      assert.ok(Link.matches(accepted.after, "Socket.Confirming"));
      assert.equal((yield* probe.sendAndAwait(leave)).handled, false);
      assert.equal(yield* Ref.get(writes), 1);

      yield* Queue.offer(frames, answer("previous", "Slow down"));
      yield* Machine.waitFor(ref, ({ state }) => {
        const { frame } = state.value;

        return Signal.is("Answer")(frame) && frame.receipt.id === "previous";
      });
      assert.ok(Link.matches(yield* ref.state, "Socket.Confirming"));
      yield* Queue.offer(frames, answer(action.id, "Slow down"));
      yield* Deferred.await(interrupted);
      yield* TestClock.adjust("15 seconds");
      assert.ok(Link.matches(yield* ref.state, "Socket.Online"));
      assert.equal(yield* Ref.get(writes), 1);
    })
);

it.effect(
  "a failed leave write ends locally and does not forget the seat",
  () =>
    Effect.gen(function* failedLeave() {
      const machine = connection(
        Stream.concat(Stream.make(board), Stream.never),
        () => Effect.fail(unavailable(true))
      );

      const ref = yield* LocalMachine.start(machine);
      const probe = yield* MachineTest.probe(machine, ref);
      yield* Machine.waitFor(ref, ({ state }) =>
        Link.matches(state, "Socket.Online")
      );
      assert.ok((yield* probe.sendAndAwait(leave)).handled);
      yield* ref.join;
      const ended = Link.get(yield* ref.state, "Ended");
      assert.ok(Option.isSome(ended));
      assert.equal(ended.value.forget, false);
      assert.match(ended.value.reason, /could not be confirmed/u);
    })
);

it.effect("an unexpected clean end still requests a fresh connection", () =>
  Effect.gen(function* cleanClose() {
    const machine = connection(Stream.make(board), () => Effect.void);
    const ref = yield* LocalMachine.start(machine);
    yield* ref.join;
    const end = Link.get(yield* ref.state, "Disconnected");
    assert.ok(Option.isSome(end));
    assert.equal(end.value.failure.retryable, true);
  })
);

it.effect(
  "server expiry ends the session and preserves the reason for the player",
  () =>
    Effect.gen(function* roomExpired() {
      const closed = Signal.End({ reason: "Room closed" });
      assert.ok(!Schema.is(Signal)(Struct.omit(closed, ["reason"])));

      const machine = connection(Stream.make(closed), () => Effect.void);

      const ref = yield* LocalMachine.start(machine);
      yield* ref.join;
      const end = Link.get(yield* ref.state, "Ended");
      assert.ok(Option.isSome(end));
      assert.equal(end.value.forget, true);
      assert.equal(end.value.reason, "Room closed");
    })
);
