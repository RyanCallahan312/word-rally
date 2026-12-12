import assert from "node:assert/strict";

import { it, test } from "@effect/vitest";
import { catalog } from "@starter/core/catalog";
import * as Game from "@starter/core/game";
import { Command, Admission } from "@starter/core/protocol";
import { DateTime, Effect, Schema, SynchronizedRef } from "effect";
import { Digest } from "effect/crypto";

import { play } from "../src/rooms/play.ts";
import {
  Room,
  attach,
  empty,
  reconcile,
  reserve,
  depart,
  resetRoster,
} from "../src/rooms/seats.ts";
import type { RoomData } from "../src/rooms/seats.ts";

const at = DateTime.makeUnsafe(0);
const join = (name: string) => Admission.cases.Join.make({ name });

const seat = (room: RoomData, name: string) => {
  const ticket = `ticket-${name}`;

  const reserved = reserve(
    room,
    name ? join(name) : Admission.cases.Create.make({}),
    `secret-${name}`,
    ticket,
    at
  );

  const next = attach(reserved.room, ticket, `socket-${name}`, at);
  assert.ok(next);
  assert.equal(attach(next, ticket, "replay", at), undefined);

  return next;
};

const host = seat(empty("game", at), "");

test("counts unclaimed seats, expires reservations and rejects a ninth player", () => {
  let room = host;

  for (let i = 0; i < 7; i += 1) {
    room = seat(room, `Player${i}`);
  }

  const last = reserve(room, join("Last"), "last", "ticket", at).room;
  assert.equal(
    reserve(last, join("last"), "other", "next", at).reply,
    "Name taken"
  );
  assert.equal(
    reserve(last, join("Ninth"), "other", "next", at).reply,
    "Room full"
  );
  const freed = reconcile(last, DateTime.add(at, { minutes: 1 }), []);
  assert.equal(freed.seats.length, 8);
  assert.equal(attach(freed, "ticket", "late", at), undefined);
  assert.equal(
    reconcile(last, DateTime.add(at, { minutes: 30 }), []).game.phase,
    "Expired"
  );
});

test("replay releases former players and unclaimed seats while retaining disconnected players", () => {
  const joined = seat(seat(host, "Jay"), "June");
  const pending = reserve(joined, join("Late"), "held", "unused", at).room;

  const start = Command.cases.StartCampaign.make({
    campaign: "game",
    version: 1,
    id: "start",
  });

  const game = Game.decide(
    pending.game,
    null,
    start,
    at,
    catalog.slice(0, 1)
  ).state;

  const leaving = pending.seats.find((s) => s.player === "Jay");
  assert.ok(leaving);

  const current = reconcile(
    depart({ ...pending, game }, leaving),
    DateTime.add(at, { seconds: 100 }),
    ["socket-"]
  );

  assert.equal(current.game.players.length, 2);

  const replay = Command.cases.PlayAgain.make({
    campaign: "game",
    version: 1,
    id: "again",
  });

  const next = Game.decide(
    current.game,
    null,
    replay,
    DateTime.add(at, { seconds: 100 }),
    [],
    "new"
  );

  const lobby = resetRoster({ ...current, game: next.state });
  assert.equal(lobby.game.phase, "Lobby");
  assert.deepEqual(
    lobby.game.players.map((p) => [p.name, p.online]),
    [["June", false]]
  );
  assert.equal(lobby.seats.length, 2);
  assert.deepEqual(reserve(lobby, join("Jay"), "new", "fresh", at).reply, {
    player: "Jay",
  });
});

it.effect("scores a simultaneous discovery once across reconnect", () =>
  Effect.gen(function* race() {
    const joined = seat(seat(host, "Jay"), "June");
    const base = { campaign: "game", version: 1 as const };
    const start = Command.cases.StartCampaign.make({ ...base, id: "start" });
    const now = DateTime.add(at, { seconds: 3 });

    const game = Game.advance(
      Game.decide(joined.game, null, start, at, catalog.slice(2, 5)).state,
      now
    );

    const live = yield* SynchronizedRef.make<RoomData>({ ...joined, game });
    const history = new Map<string, unknown>();

    const send = (name: string) =>
      SynchronizedRef.modifyEffect(live, (room) =>
        Effect.gen(function* write() {
          const member = room.seats.find((s) => s.player === name);
          assert.ok(member);

          const command = Command.cases.SubmitGuess.make({
            ...base,
            round: "game.3",
            word: "PLANT",
            id: name,
          });

          const { reply, room: updated } = yield* play(
            {
              read: (key) => Effect.succeed(history.get(key)),
              record: (key, entry) =>
                Effect.sync(() => {
                  history.set(key, entry);
                }),
            },
            room,
            member,
            command,
            now,
            "next"
          );

          return [reply, updated] as const;
        })
      );

    const [a, b] = yield* Effect.all([send("Jay"), send("June")], {
      concurrency: 2,
    });

    assert.equal(a.points + b.points, 7);
    assert.equal(a.finder, b.finder);

    const saved = yield* Schema.encodeEffect(Room)(
      yield* SynchronizedRef.get(live)
    );

    const restored = yield* Schema.decodeEffect(Room)(saved);

    const resumed = reserve(
      restored,
      Admission.cases.Resume.make({ credential: "secret-Jay" }),
      "secret-Jay",
      "fresh",
      now
    );

    const back = attach(resumed.room, "fresh", "replacement", now);
    assert.ok(back);
    yield* SynchronizedRef.set(live, back);
    assert.deepEqual(yield* send("Jay"), a);

    const board = Game.snapshot(
      (yield* SynchronizedRef.get(live)).game,
      1,
      now
    );

    assert.equal(board.score, 7);
    assert.equal(board.slots.filter((slot) => slot.finder).length, 1);
    assert.equal(board.tiles[2]?.face, "A");
    assert.equal(
      reserve(back, join("Late"), "late", "another", now).reply,
      "Already playing"
    );
  }).pipe(Effect.provide(Digest.layerWebCrypto))
);
