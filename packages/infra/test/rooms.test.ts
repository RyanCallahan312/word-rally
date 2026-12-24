import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { catalog } from "@word-rally/core/catalog";
import * as Game from "@word-rally/core/game";
import { Command, Admission } from "@word-rally/core/protocol";
import { Puzzle, levels, make } from "@word-rally/core/puzzle";
import type { PuzzleData } from "@word-rally/core/puzzle";
import { RuntimeContext } from "alchemy/RuntimeContext";
import {
  DateTime,
  Layer,
  Effect,
  Option,
  Random,
  Schema,
  Struct,
  SynchronizedRef,
} from "effect";
import { Digest } from "effect/crypto";

import { deal, play, randomizePuzzle } from "../src/rooms/play.ts";
import {
  Room,
  alarmFor,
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

it.effect(
  "saved reservations require the full room, seat and ticket before they can be restored",
  () =>
    Effect.gen(function* savedReservations() {
      const reservation = reserve(host, join("Ada"), "ada", "fresh", at);
      const saved = yield* Schema.encodeEffect(Room)(reservation.room);
      const [display, pending] = saved.seats;
      assert.ok(display && pending?.ticket);
      const { ticket } = pending;
      const decode = Schema.decodeUnknownOption(Room);
      const restored = yield* Schema.decodeEffect(Room)(saved);
      assert.equal(alarmFor(restored), 60_000);
      assert.equal(
        attach(restored, ticket.digest, "new", at)?.game.players[0]?.name,
        "Ada"
      );

      for (const field of Struct.keys(saved)) {
        assert.ok(Option.isNone(decode(Struct.omit(saved, [field]))), field);
      }

      for (const field of Struct.keys(pending)) {
        assert.ok(
          Option.isNone(
            decode({
              ...saved,
              seats: [display, Struct.omit(pending, [field])],
            })
          ),
          field
        );
      }

      for (const malformed of [
        Struct.omit(ticket, ["digest"]),
        Struct.omit(ticket, ["until"]),
        { ...ticket, digest: "" },
        { ...ticket, until: "tomorrow" },
        "consumed",
      ]) {
        assert.ok(
          Option.isNone(
            decode({
              ...saved,
              seats: [display, { ...pending, ticket: malformed }],
            })
          )
        );
      }

      for (const malformed of [
        { ...pending, claimed: "false" },
        { ...pending, player: "" },
        { ...pending, socket: "" },
        { ...pending, credential: null },
        { ...pending, window: "now" },
        { ...pending, count: -1 },
        { ...pending, count: 1.5 },
      ]) {
        assert.ok(
          Option.isNone(decode({ ...saved, seats: [display, malformed] }))
        );
      }
    })
);

const journal = (
  history = new Map<string, unknown>()
): Parameters<typeof play>[0] => ({
  read: (key) => Effect.sync(() => history.get(key)),
  record: (key, entry) =>
    Effect.sync(() => {
      history.set(key, entry);
    }),
});

it.effect(
  "the saved roster preserves distinct lowercase names across a Unicode uppercase collision",
  () =>
    Effect.gen(function* caseFolding() {
      const current = seat(seat(host, "Maß"), "Mass");
      const archived = yield* Schema.encodeEffect(Room)(current);
      const restored = yield* Schema.decodeEffect(Room)(archived);
      assert.deepEqual(
        restored.game.players.map((player) => player.name),
        ["Maß", "Mass"]
      );
      assert.equal(
        reserve(restored, join("MASS"), "another", "duplicate", at).reply,
        "Name taken"
      );
    })
);

it.effect(
  "an attached phone cannot keep a lobby alive after the unclaimed host ticket expires",
  () =>
    Effect.gen(function* unclaimedHost() {
      const created = reserve(
        empty("saved", at),
        Admission.cases.Create.make({}),
        "display",
        "host-ticket",
        at
      );

      const withPhone = seat(created.room, "Ada");

      const closed = yield* reconcile(withPhone, DateTime.makeUnsafe(60_000), [
        "socket-Ada",
      ]);

      assert.equal(closed.game.phase, "Expired");
      assert.deepEqual(closed.seats, []);
    })
);

it.effect("treats a room without a host as expired before creation", () =>
  Effect.gen(function* vacant() {
    const room = yield* reconcile(empty("new", at), at, []);
    assert.equal(room.game.phase, "Expired");
    assert.deepEqual(room.seats, []);
  })
);

it.effect(
  "unclaimed host tickets set the first wake and expire exactly at the deadline",
  () =>
    Effect.gen(function* pendingHost() {
      const pending = reserve(
        empty("waiting", at),
        Admission.cases.Create.make({}),
        "host",
        "ticket",
        at
      ).room;

      assert.equal(alarmFor(pending), 60_000);

      const before = yield* reconcile(pending, DateTime.makeUnsafe(59_999), []);

      assert.equal(before.game.phase, "Lobby");
      assert.equal(before.seats.length, 1);

      const expired = yield* reconcile(
        before,
        DateTime.add(at, { seconds: 60 }),
        []
      );

      assert.equal(expired.game.phase, "Expired");
      assert.deepEqual(expired.seats, []);
    })
);

it.effect(
  "admission throttles the 41st reservation until the 10 second boundary",
  () =>
    Effect.gen(function* admissionWindow() {
      const create = Admission.cases.Create.make({});
      let current: RoomData = host;

      for (let i = 2; i <= 40; i += 1) {
        const collision = reserve(current, create, "candidate", "ticket", at);
        assert.equal(collision.reply, "Room exists");
        assert.equal(collision.room.attempts, i);
        current = collision.room;
      }

      const denied = reserve(
        current,
        join("Ada"),
        "ada",
        "ticket",
        DateTime.makeUnsafe(9999)
      );

      assert.equal(denied.reply, "Too many attempts");
      assert.deepEqual(denied.room.seats, host.seats);

      const admitted = reserve(
        denied.room,
        join("Ada"),
        "ada",
        "ticket",
        DateTime.add(at, { seconds: 10 })
      );

      assert.deepEqual(admitted.reply, { player: "Ada" });
      assert.equal(admitted.room.attempts, 1);
      const [display] = host.seats;
      assert.ok(display);
      const expired = yield* Game.expire(host.game);
      assert.deepEqual(
        depart({ ...admitted.room, game: expired }, display).seats,
        []
      );
    })
);

it.effect(
  "a corrupt persisted receipt cannot be overwritten or replayed as a conflict",
  () =>
    Effect.gen(function* invalidHistory() {
      const [display] = host.seats;
      assert.ok(display);

      const command = Command.cases.StartCampaign.make({
        campaign: "game",
        id: "start",
      });

      const key = "receipt/secret-/start";

      const history = new Map<string, unknown>([
        [key, { fingerprint: "stale", receipt: null }],
      ]);

      const failed = yield* Effect.flip(
        play(journal(history), host, display, command, at, "next")
      );

      assert.ok(Schema.isSchemaError(failed));
      assert.equal(history.size, 1);
      assert.deepEqual(history.get(key), {
        fingerprint: "stale",
        receipt: null,
      });
    }).pipe(
      Effect.provide(Layer.merge(Digest.layerWebCrypto, RuntimeContext.phantom))
    )
);

it.effect(
  "counts unclaimed seats, expires reservations and rejects a ninth player",
  () =>
    Effect.gen(function* reservations() {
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

      const freed = yield* reconcile(
        last,
        DateTime.add(at, { minutes: 1 }),
        []
      );

      assert.equal(freed.seats.length, 8);
      assert.equal(attach(freed, "ticket", "late", at), undefined);

      const idle = yield* reconcile(
        last,
        DateTime.add(at, { minutes: 30 }),
        []
      );

      assert.equal(idle.game.phase, "Expired");
      assert.deepEqual(idle.seats, []);
    })
);

it.effect("only a claimed seat can resume after the campaign starts", () =>
  Effect.gen(function* resumeAfterStart() {
    const joined = seat(host, "Jay");
    const pending = reserve(joined, join("Late"), "held", "unused", at).room;

    const { state: game } = yield* Game.decide(
      pending.game,
      null,
      Command.cases.StartCampaign.make({ campaign: "game", id: "start" }),
      at,
      catalog.slice(0, 1)
    );

    const now = DateTime.add(at, { seconds: 3 });
    const room = yield* reconcile({ ...pending, game }, now, ["socket-"]);

    const resume = (credential: string) =>
      reserve(
        room,
        Admission.cases.Resume.make({ credential }),
        credential,
        "fresh",
        now
      );

    assert.equal(room.game.phase, "Playing");
    assert.equal(room.game.players[0]?.online, false);
    assert.equal(attach(room, "unused", "late", now), undefined);

    const refused = resume("held");
    assert.equal(refused.reply, "Already playing");
    assert.deepEqual(refused.room.seats, room.seats);
    assert.equal(resume("unknown").reply, "Expired");

    const returning = resume("secret-Jay");
    assert.deepEqual(returning.reply, { player: "Jay" });
    const back = attach(returning.room, "fresh", "replacement", now);
    assert.equal(back?.game.players[0]?.online, true);
  })
);

it.effect(
  "replay releases former players and unclaimed seats while retaining disconnected players",
  () =>
    Effect.gen(function* replayRoster() {
      const joined = seat(seat(host, "Jay"), "June");
      const pending = reserve(joined, join("Late"), "held", "unused", at).room;

      const start = Command.cases.StartCampaign.make({
        campaign: "game",
        version: 1,
        id: "start",
      });

      const { state: game } = yield* Game.decide(
        pending.game,
        null,
        start,
        at,
        catalog.slice(0, 1)
      );

      const leaving = pending.seats.find((s) => s.player === "Jay");
      assert.ok(leaving);

      const current = yield* reconcile(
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

      const next = yield* Game.decide(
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
    })
);

it.layer(Layer.merge(Digest.layerWebCrypto, RuntimeContext.phantom), {
  buildPerTest: true,
})((test) => {
  test.effect("rejected commands cannot influence the next puzzle deal", () =>
    Effect.gen(function* reproducibleDeal() {
      const lobby = seat(host, "Ada");

      const start = Command.cases.StartCampaign.make({
        campaign: "game",
        id: "start",
      });

      const run = (rejected: boolean) =>
        Effect.gen(function* launch() {
          const log = journal();
          let room: RoomData = lobby;

          if (rejected) {
            const [display, player] = room.seats;
            assert.ok(display && player);

            const unauthorized = yield* play(
              log,
              room,
              player,
              start,
              at,
              "unused"
            );

            assert.equal(unauthorized.reply.outcome, "Wrong role");

            const outdated = Command.cases.StartCampaign.make({
              campaign: "past",
              id: "late",
            });

            const stale = yield* play(
              log,
              unauthorized.room,
              display,
              outdated,
              at,
              "unused"
            );

            assert.equal(stale.reply.outcome, "Round closed");

            const guess = Command.cases.SubmitGuess.make({
              campaign: "game",
              round: "game.1",
              word: "CAT",
              id: "guess",
            });

            const [currentHost] = stale.room.seats;
            assert.ok(currentHost);

            const invalid = yield* play(
              log,
              stale.room,
              currentHost,
              guess,
              at,
              "unused"
            );

            assert.equal(invalid.reply.outcome, "Wrong role");
            ({ room } = invalid);
          }

          const [display] = room.seats;
          assert.ok(display);
          const dealt = yield* play(log, room, display, start, at, "unused");
          assert.equal(dealt.reply.outcome, "OK");

          return dealt.room.game;
        }).pipe(Random.withSeed("ordered-deal"));

      assert.deepEqual(yield* run(true), yield* run(false));
    })
  );

  test.effect(
    "a failed campaign plan leaves the command ID free for retry",
    () =>
      Effect.gen(function* retry() {
        const room = seat(host, "Jay");

        const start = Command.cases.StartCampaign.make({
          campaign: "game",
          id: "start",
        });

        const countdown = yield* Game.decide(
          room.game,
          null,
          start,
          at,
          catalog.slice(0, 1)
        );

        const now = DateTime.add(at, { seconds: 100 });

        const current = yield* reconcile(
          { ...room, game: countdown.state },
          now,
          ["socket-", "socket-Jay"]
        );

        const display = current.seats.find((member) => member.player === null);
        assert.ok(display);

        const command = Command.cases.PlayAgain.make({
          campaign: "game",
          id: "again",
        });

        const history = new Map<string, unknown>();
        const storage = journal(history);

        const replay = (campaign: string) =>
          play(storage, current, display, command, now, campaign);

        const failure = yield* Effect.flip(replay("x".repeat(81)));

        assert.ok("boundary" in failure);
        assert.equal(failure.boundary, "event");
        assert.equal(history.size, 0);

        const next = yield* replay("night");
        assert.equal(next.reply.outcome, "OK");
        assert.equal(next.room.game.campaign, "night");
        assert.equal(history.size, 1);
      })
  );

  test.effect("scores a simultaneous discovery once across reconnect", () =>
    Effect.gen(function* race() {
      const joined = seat(seat(host, "Jay"), "June");
      const base = { campaign: "game", version: 1 as const };
      const start = Command.cases.StartCampaign.make({ ...base, id: "start" });
      const now = DateTime.add(at, { seconds: 3 });

      const raceDeck = [
        make(
          3,
          "TPALXEN",
          "X",
          [2],
          "ANT NET PEN TEN LEAP PANE PLANE PLANT PLATE PLANET"
        ),
        ...catalog.slice(3, 5),
      ];

      const countdown = yield* Game.decide(
        joined.game,
        null,
        start,
        at,
        raceDeck
      );

      const starting = { ...joined, game: countdown.state };
      assert.equal(alarmFor(starting), 3000);

      const playing = yield* reconcile(starting, now, [
        "socket-",
        "socket-Jay",
        "socket-June",
      ]);

      assert.equal(alarmFor(playing), 53_000);
      const live = yield* SynchronizedRef.make<RoomData>(playing);
      const storage = journal();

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
              storage,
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
      assert.equal(alarmFor(restored), 53_000);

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
      assert.equal(
        board.slots.filter((slot) => (slot.finder ?? "") !== "").length,
        1
      );
      assert.equal(board.tiles[2]?.face, "A");
      assert.equal(
        reserve(back, join("Late"), "late", "another", now).reply,
        "Already playing"
      );
    })
  );

  test.effect(
    "chooses hidden tiles and decoy letters at runtime when dealing a campaign",
    () =>
      Effect.gen(function* runtimeDeal() {
        const levelOne = catalog.find(
          (p) => p.level === 1 && p.tiles.length === 5
        );

        const levelThree = catalog.find((p) => p.level === 3);

        const levelFiveNine = catalog.find(
          (p) => p.level === 5 && p.tiles.every((tile) => !tile.decoy)
        );

        const levelFiveSeven = catalog.find(
          (p) =>
            p.level === 5 && p.tiles.filter((tile) => tile.decoy).length === 2
        );

        assert.ok(levelOne && levelThree && levelFiveNine && levelFiveSeven);

        const dealtOne: PuzzleData = yield* randomizePuzzle(levelOne);
        assert.equal(Schema.is(Puzzle)(dealtOne), true);
        assert.equal(dealtOne.tiles.filter((t) => t.hidden).length, 0);
        assert.equal(dealtOne.tiles.filter((t) => t.decoy).length, 0);

        const dealtNine: PuzzleData = yield* randomizePuzzle(levelFiveNine);
        assert.equal(Schema.is(Puzzle)(dealtNine), true);
        assert.equal(dealtNine.tiles.filter((t) => t.decoy).length, 0);
        assert.equal(dealtNine.tiles.filter((t) => t.hidden).length, 2);

        const hiddenNine = dealtNine.tiles
          .filter((t) => t.hidden)
          .map((t) => t.face);

        assert.equal(new Set(hiddenNine).size, 2);

        const dealtSeven: PuzzleData = yield* randomizePuzzle(levelFiveSeven);
        assert.equal(Schema.is(Puzzle)(dealtSeven), true);
        const decoysSeven = dealtSeven.tiles.filter((t) => t.decoy);
        assert.equal(decoysSeven.length, 2);
        assert.equal(new Set(decoysSeven.map((t) => t.face)).size, 2);

        const identicalPlayable = make(
          5,
          "AAAAAAAAA",
          "",
          [0, 1],
          "AAA AAAA AAAAA AAAAAA AAAAAAA AAAAAAAA AAAAAAAAA"
        );

        const dealtIdentical: PuzzleData =
          yield* randomizePuzzle(identicalPlayable);

        assert.equal(Schema.is(Puzzle)(dealtIdentical), true);
        assert.equal(dealtIdentical.tiles.filter((t) => t.hidden).length, 2);

        const invalidLevel = { ...levelOne, level: 9 };
        const failed = yield* Effect.flip(randomizePuzzle(invalidLevel));
        assert.ok(Schema.isSchemaError(failed));

        const hiddenVariants = new Set<string>();
        const decoyVariants = new Set<string>();

        for (let i = 0; i < 20; i += 1) {
          const dealt: PuzzleData = yield* randomizePuzzle(levelThree);
          assert.equal(Schema.is(Puzzle)(dealt), true);

          const hiddenFaces = dealt.tiles
            .filter((tile) => tile.hidden)
            .map((tile) => tile.face)
            .toSorted()
            .join("");

          const decoyFaces = dealt.tiles
            .filter((tile) => tile.decoy)
            .map((tile) => tile.face)
            .toSorted()
            .join("");

          hiddenVariants.add(hiddenFaces);
          decoyVariants.add(decoyFaces);
        }

        assert.ok(hiddenVariants.size > 1);
        assert.ok(decoyVariants.size > 1);

        const fullDeck = yield* deal;
        assert.equal(fullDeck.length, levels.length);

        for (const [index, puzzle] of fullDeck.entries()) {
          assert.equal(puzzle.level, index + 1);
          assert.equal(Schema.is(Puzzle)(puzzle), true);
        }

        const start = Command.cases.StartCampaign.make({
          version: 1,
          campaign: "game",
          id: "start",
        });

        const joined = seat(host, "Jay");
        const [owner] = joined.seats;
        assert.ok(owner);

        const firstRun = yield* play(
          journal(),
          joined,
          owner,
          start,
          at,
          "next"
        ).pipe(Random.withSeed("campaign-a"));

        const secondRun = yield* play(
          journal(),
          joined,
          owner,
          start,
          at,
          "next"
        ).pipe(Random.withSeed("campaign-b"));

        assert.ok(Game.GameState.isAnyOf(["Countdown"])(firstRun.room.game));
        assert.ok(Game.GameState.isAnyOf(["Countdown"])(secondRun.room.game));
        assert.equal(Schema.is(Puzzle)(firstRun.room.game.puzzle), true);
        assert.equal(firstRun.room.game.deck.length, levels.length - 1);
        assert.notDeepEqual(firstRun.room.game.deck, secondRun.room.game.deck);
      }).pipe(Random.withSeed("runtime-deal"))
  );
});
