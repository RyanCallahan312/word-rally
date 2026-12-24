import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import {
  Command,
  Receipt,
  commandJson,
  messageJson,
} from "@word-rally/core/protocol";
import {
  checkpoints,
  scopedGate,
  sleepWitness,
} from "@word-rally/test-support/sync";
import { Deferred, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";

import { makeRoom, RoomInfo } from "../src/rooms/game-room.ts";
import { upgradeFixture } from "./support/upgrade.ts";

it("rejects room info without a non-empty room code", () => {
  const valid = Schema.is(RoomInfo);
  assert.equal(valid({}), false);
  assert.equal(valid({ roomCode: "" }), false);
});

const upgraded = Effect.gen(function* upgraded() {
  const witness = yield* sleepWitness();
  const room = yield* upgradeFixture(makeRoom);
  assert.deepEqual(yield* room.handlers.info("ABCD"), { roomCode: "ABCD" });
  assert.equal((yield* room.fetch("/wrong")).status, 404);
  assert.equal((yield* room.fetch("/socket", "")).status, 404);
  assert.equal((yield* witness.provide(room.fetch())).status, 101);
  yield* witness.awaitArmed("5 seconds");

  return room;
});

it.effect("unadmitted upgrades close exactly once after five seconds", () =>
  Effect.gen(function* timeout() {
    const room = yield* upgraded;
    yield* TestClock.adjust(4999);
    assert.deepEqual(room.closes, []);
    yield* TestClock.adjust(1);
    yield* Deferred.await(room.finished);
    assert.deepEqual(room.closes, [[4003, "Admission timeout"]]);
    yield* room.send();
    assert.deepEqual(room.closes, [[4003, "Admission timeout"]]);
    assert.equal(room.attached(), false);
    assert.equal(room.room().seats[0]?.claimed, false);
  })
);

it.effect("an admitted socket cancels waitUntil before its deadline", () =>
  Effect.gen(function* success() {
    const room = yield* upgraded;
    yield* TestClock.adjust(4999);
    yield* room.send();
    yield* TestClock.adjust(0);
    assert.equal(yield* Deferred.isDone(room.finished), true);
    yield* TestClock.adjust(1);
    assert.deepEqual(room.closes, []);
    assert.equal(room.attached(), true);
    assert.equal(room.frames.length, 1);
    yield* room.close();
    assert.deepEqual(room.closes, [[1000, "Disconnected"]]);
    assert.equal(room.room().seats[0]?.socket, null);
  })
);

it.effect(
  "webSocketClose closes with 1000 Disconnected and retires the deadline",
  () =>
    Effect.gen(function* disconnect() {
      const room = yield* upgraded;
      yield* room.close();
      yield* TestClock.adjust(0);
      assert.deepEqual(room.closes, [[1000, "Disconnected"]]);
      assert.equal(yield* Deferred.isDone(room.finished), true);
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(room.closes, [[1000, "Disconnected"]]);
      assert.equal(room.attached(), false);
      assert.equal(room.room().seats[0]?.claimed, false);
    })
);

it.effect("refuses an upgrade before the room is created", () =>
  Effect.gen(function* uncreated() {
    const room = yield* upgradeFixture(makeRoom, { create: false });
    assert.equal((yield* room.fetch()).status, 404);
    assert.equal(room.accepted(), 0);
    assert.equal(room.pairs(), 0);
    assert.deepEqual(room.closes, []);
    assert.equal(yield* Deferred.isDone(room.finished), false);
  })
);

it.effect("refuses an upgrade after the stored room expires", () =>
  Effect.gen(function* expired() {
    const room = yield* upgradeFixture(makeRoom);
    assert.equal(room.room().game.phase, "Lobby");
    yield* TestClock.adjust("60 seconds");
    assert.equal(room.room().game.phase, "Lobby");
    assert.equal((yield* room.fetch()).status, 404);
    assert.equal(room.accepted(), 0);
    assert.equal(room.pairs(), 0);
    assert.deepEqual(room.closes, []);
    assert.equal(yield* Deferred.isDone(room.finished), false);
  })
);

it.effect("concurrent upgrades keep their socket registries isolated", () =>
  Effect.gen(function* isolated() {
    const first = yield* upgradeFixture(makeRoom);
    const second = yield* upgradeFixture(makeRoom);

    const responses = yield* Effect.all([first.fetch(), second.fetch()], {
      concurrency: 2,
    });

    assert.deepEqual(
      responses.map((response) => response.status),
      [101, 101]
    );
    yield* first.send();
    assert.equal(first.attached(), true);
    assert.equal(second.attached(), false);
    yield* second.close();
    assert.equal(first.accepted(), 1);
    assert.equal(second.accepted(), 0);
  })
);

it.effect(
  "a transaction overlapping the deadline cannot leave a closed socket attached",
  () =>
    Effect.gen(function* deadline() {
      const room = yield* upgraded;

      const gate = yield* scopedGate(
        yield* Effect.scope,
        yield* checkpoints,
        "first frame"
      );

      room.pause(Effect.asVoid(gate.enter));
      const message = yield* Effect.forkChild(room.send());
      yield* gate.entered;
      yield* TestClock.adjust("5 seconds");
      yield* gate.release;
      yield* Fiber.join(message);
      yield* Deferred.await(room.finished);
      assert.ok(room.closes.length <= 1);
      assert.equal(room.attached(), room.closes.length === 0);
      assert.equal(room.room().seats[0]?.claimed, room.attached());
      assert.equal(room.frames.length, Number(room.attached()));
    })
);

it.effect(
  "a pipelined command waits for ticket commit and gets one receipt",
  () =>
    Effect.gen(function* pipeline() {
      const room = yield* upgraded;

      const gate = yield* scopedGate(
        yield* Effect.scope,
        yield* checkpoints,
        "ticket commit"
      );

      room.pause(Effect.asVoid(gate.enter));
      const admission = yield* Effect.forkChild(room.send());
      yield* gate.entered;

      const frame = yield* Schema.encodeEffect(commandJson)(
        Command.cases.SetTheme.make({
          campaign: room.room().game.campaign,
          id: "queued",
          theme: "40",
        })
      );

      const command = yield* Effect.forkChild(room.send(frame), {
        startImmediately: true,
      });

      assert.equal(room.attached(), false);
      assert.deepEqual(room.frames, []);
      yield* gate.release;
      yield* Fiber.joinAll([admission, command]);
      assert.equal(room.frames.length, 3);

      const receipt = yield* Schema.decodeUnknownEffect(messageJson)(
        room.frames[1]
      );

      assert.deepEqual(
        receipt,
        Receipt.make({
          id: "queued",
          outcome: "OK",
          revision: 2,
          points: 0,
          finder: null,
        })
      );
      assert.equal(room.room().game.theme, "40");
      assert.deepEqual(room.closes, []);
    })
);

it.effect(
  "interrupted delivery after attachment retires the admission deadline",
  () =>
    Effect.gen(function* interrupted() {
      const room = yield* upgraded;

      const gate = yield* scopedGate(
        yield* Effect.scope,
        yield* checkpoints,
        "initial board"
      );

      room.pauseDelivery(Effect.asVoid(gate.enter));
      const admission = yield* Effect.forkChild(room.send());
      yield* gate.entered;
      assert.equal(room.attached(), true);
      yield* Fiber.interrupt(admission);
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(room.closes, []);
      assert.equal(yield* Deferred.isDone(room.finished), true);
      assert.equal(room.room().seats[0]?.claimed, true);
    })
);
