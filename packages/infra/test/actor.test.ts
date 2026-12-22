import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import * as Game from "@word-rally/core/game";
import {
  Admission,
  Admit,
  Command,
  Grant,
  Message,
  admitJson,
  commandJson,
  messageJson,
} from "@word-rally/core/protocol";
import type {
  AdmissionData,
  CommandData,
  GrantData,
  MessageData,
} from "@word-rally/core/protocol";
import { checkpoints, scopedGate } from "@word-rally/test-support/sync";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Fiber, Cause, Clock, Effect, Exit, Schema, Struct } from "effect";
import { TestClock } from "effect/testing";

import { makeActor } from "../src/rooms/actor.ts";
import type { RoomStorage } from "../src/rooms/play.ts";
import { Room } from "../src/rooms/seats.ts";

type Handlers = Effect.Success<ReturnType<typeof makeActor>>;

type Peer = Parameters<Handlers["webSocketMessage"]>[0];

const provide = <A, E>(
  task: Effect.Effect<A, E, RuntimeContext>
): Effect.Effect<A, E> => task.pipe(Effect.provide(RuntimeContext.phantom));

class SimulatedTransactionFailure extends Schema.TaggedError<
  SimulatedTransactionFailure,
  { readonly brand: unique symbol }
>()("SimulatedTransactionFailure", {}) {}

const database = () => {
  let rows = new Map<string, unknown>();
  let alarm: number | null = null;
  let writing = false;
  let abort = false;
  let interrupted = false;
  let cleared = 0;
  let barrier = Effect.void;

  const hold = Effect.fnUntraced(function* hold<A, E, R>(
    task: Effect.Effect<A, E, R>
  ) {
    const gate = yield* scopedGate(
      yield* Effect.scope,
      yield* checkpoints,
      "transaction"
    );

    barrier = Effect.asVoid(gate.enter);
    const owner = yield* Effect.forkChild(task, { startImmediately: true });
    yield* gate.entered;

    return { release: gate.release.pipe(Effect.andThen(Fiber.join(owner))) };
  });

  const storage: RoomStorage = {
    get: (key) => Effect.sync(() => rows.get(key)),
    put: (key, data) =>
      Effect.sync(() => {
        assert.ok(writing);
        rows.set(key, data);
      }),
    list: (options) =>
      Effect.sync(() => {
        assert.ok(writing);
        const prefix = options?.prefix ?? "";
        const limit = options?.limit ?? 1000;

        return new Map(
          [...rows.entries()]
            .filter(([key]) => key.startsWith(prefix))
            .toSorted(([a], [b]) => a.localeCompare(b))
            .slice(0, limit)
        );
      }),
    delete: (keys) =>
      Effect.sync(() => {
        assert.ok(writing);
        let removed = 0;

        for (const key of keys) {
          if (rows.delete(key)) {
            removed += 1;
          }
        }

        return removed;
      }),
    deleteAll: () =>
      Effect.sync(() => {
        assert.ok(!writing);
        cleared += 1;
        rows.clear();
      }),
    getAlarm: () => Effect.sync(() => alarm),
    setAlarm: (deadline) =>
      Effect.sync(() => {
        assert.ok(writing);
        alarm = Number(deadline);
      }),
    deleteAlarm: () =>
      Effect.sync(() => {
        assert.ok(writing);
        alarm = null;
      }),
    transaction: (body) =>
      Effect.suspend(() => {
        assert.ok(!writing);
        const before = new Map(rows);
        const wake = alarm;
        writing = true;

        const wait = barrier;
        barrier = Effect.void;

        return Effect.yieldNow.pipe(
          Effect.andThen(wait),
          Effect.andThen(body),
          Effect.tap(() => {
            if (!abort) {
              return Effect.void;
            }

            abort = false;

            return Effect.fail(new SimulatedTransactionFailure()).pipe(
              Effect.orDie
            );
          }),
          Effect.onError(() =>
            Effect.sync(() => {
              rows = before;
              alarm = wake;
            })
          ),
          Effect.ensuring(
            Effect.sync(() => {
              writing = false;
            })
          ),
          Effect.tap(() => {
            if (!interrupted) {
              return Effect.void;
            }

            // Why: The write has committed but no reply has reached a peer.
            interrupted = false;

            return Effect.interrupt;
          })
        );
      }),
  };

  const read = () => Schema.decodeUnknownSync(Room)(rows.get("room"));

  const idle = () => {
    assert.ok(!writing);
  };

  const getAlarm = () =>
    storage.getAlarm().pipe(Effect.provide(RuntimeContext.phantom));

  const failCommit = () => {
    abort = true;
  };

  return {
    storage,
    hold,
    read,
    idle,
    getAlarm,
    failCommit,
    size: () => rows.size,
    deleteAlls: () => cleared,
    snapshot: () => structuredClone({ rows, alarm }),
    seed: (data: Schema.Json) => {
      idle();
      rows.set("room", data);
    },
    seedReceipts: (count: number) => {
      idle();

      for (let i = 0; i < count; i += 1) {
        rows.set(`receipt/extra/${i}`, {
          fingerprint: `seeded-${i}`,
          receipt: null,
        });
      }
    },
    interruptAfterCommit: () => {
      interrupted = true;
    },
  };
};

const room = Effect.gen(function* room() {
  const db = database();
  const live = new Set<Peer>();
  const code = "ABCD";

  const boot = makeActor(
    db.storage,
    Effect.sync(() => [...live].map((peer) => ({ ...peer })))
  ).pipe(Effect.provide(RuntimeContext.phantom));

  let handlers = yield* boot;

  const restart = Effect.gen(function* restart() {
    live.clear();
    handlers = yield* boot;
  });

  const connect = Effect.fnUntraced(function* connect(grant: GrantData) {
    let id: string | null = null;
    const raw = { readyState: 1 };
    const received: MessageData[] = [];
    const closed: [number, string][] = [];
    let active = true;

    const socket: Peer = {
      ws: raw,
      deserializeAttachment: () => id,
      serializeAttachment: (value) => {
        id = Schema.decodeUnknownSync(Schema.String)(value);
      },
      send: (data) =>
        Effect.gen(function* receive() {
          db.idle();

          if (active) {
            received.push(
              yield* Schema.decodeUnknownEffect(messageJson)(data).pipe(
                Effect.orDie
              )
            );
          }
        }),
      close: (closeCode, reason) =>
        Effect.sync(() => {
          db.idle();

          if (active) {
            active = false;
            raw.readyState = 3;

            live.delete(socket);

            closed.push([closeCode, reason]);
          }
        }),
    };

    live.add(socket);

    yield* provide(
      handlers.webSocketMessage(
        socket,
        yield* Schema.encodeEffect(admitJson)(
          Admit.make({ ticket: grant.ticket })
        )
      )
    );

    const frame = (data: string | ArrayBuffer | Uint8Array) =>
      provide(handlers.webSocketMessage(socket, data));

    const send = (command: CommandData) =>
      frame(Schema.encodeSync(commandJson)(command));

    const receipt = () => {
      const result = received.findLast(Message.guards.CommandResult);
      assert.ok(result);

      return result;
    };

    return {
      send,
      frame,
      receipt,
      messages: () => received.length,
      closed,
      ws: raw,
      resume: Admission.cases.Resume.make({ credential: grant.credential }),
      remove: () => {
        active = false;

        return live.delete(socket);
      },
      close: Effect.suspend(() => provide(handlers.webSocketClose(socket))),
      boards: () => received.filter(Message.guards.RoomSnapshot),
    };
  });

  const open = Effect.fnUntraced(function* open(request: AdmissionData) {
    const grant = yield* provide(handlers.admit(code, request));
    assert.ok(Schema.is(Grant)(grant));

    return yield* connect(grant);
  });

  const host = yield* open(Admission.cases.Create.make({}));
  const { campaign } = db.read().game;
  const leave = Command.cases.Leave.make({ campaign, id: "leave" });

  return {
    host,
    db,
    open,
    connect,
    leave,
    campaign,
    restart,
    canUpgrade: () => provide(handlers.canUpgrade),
    alarm: Effect.suspend(() => provide(handlers.alarm())),
    admit: (request: AdmissionData, roomCode: string = code) =>
      provide(handlers.admit(roomCode, request)),
  };
});

const playing = Effect.fnUntraced(function* playing(names: readonly string[]) {
  const table = yield* room;
  const { campaign, host, open, db } = table;

  const phones = yield* Effect.forEach(
    names,
    (name) => open(Admission.cases.Join.make({ name })),
    { concurrency: 8 }
  );

  const [phone] = phones;
  assert.ok(phone);
  yield* host.send(Command.cases.StartCampaign.make({ campaign, id: "start" }));
  yield* TestClock.adjust("3 seconds");
  yield* table.alarm;
  const { game: state } = db.read();
  assert.ok(Game.GameState.isAnyOf(["Playing"])(state));
  const [first, second] = state.puzzle.answers;
  assert.ok(
    first !== undefined && first !== "" && second !== undefined && second !== ""
  );

  const guess = (id: string, word: string) =>
    Command.cases.SubmitGuess.make({
      campaign,
      round: Game.roundId(state),
      id,
      word,
    });

  return { ...table, phone, phones, guess, first, second, end: state.end };
});

const game = playing(["June"]);

it.effect(
  "only the host can change a theme and every new socket inherits it after restart",
  () =>
    Effect.gen(function* themeSelection() {
      const { host, db, campaign, open, restart, alarm } = yield* room;

      const first = Command.cases.SetTheme.make({
        campaign,
        id: "one",
        theme: "01",
      });

      const next = Command.cases.SetTheme.make({
        campaign,
        id: "two",
        theme: "40",
      });

      yield* host.send(first);
      const original = host.receipt();
      assert.equal(original.outcome, "OK");
      const phone = yield* open(Admission.cases.Join.make({ name: "June" }));
      assert.equal(phone.boards().at(-1)?.theme, "01");

      yield* phone.send(next);
      assert.equal(phone.receipt().outcome, "Wrong role");
      assert.equal(db.read().game.theme, "01");
      yield* host.send(
        Command.cases.StartCampaign.make({ campaign, id: "start" })
      );
      assert.equal(phone.boards().at(-1)?.theme, "01");
      yield* TestClock.adjust("3 seconds");
      yield* alarm;
      assert.equal(phone.boards().at(-1)?.theme, "01");
      const playingRevision = db.read().revision;
      const wake = yield* db.getAlarm();
      yield* host.send(next);
      const after = db.read();
      assert.equal(after.game.phase, "Playing");
      assert.equal(after.game.theme, "40");
      assert.equal(yield* db.getAlarm(), wake);
      assert.equal(after.revision, playingRevision + 1);
      assert.equal(host.receipt().revision, after.revision);

      for (const peer of [host, phone]) {
        assert.equal(peer.boards().at(-1)?.theme, "40");
        assert.equal(peer.boards().at(-1)?.revision, after.revision);
      }

      yield* restart;
      const display = yield* open(host.resume);
      const resumed = yield* open(phone.resume);
      assert.equal(display.boards().at(-1)?.theme, "40");
      assert.equal(resumed.boards().at(-1)?.theme, "40");
      const before = db.read();
      yield* display.send(first);
      assert.deepEqual(display.receipt(), original);
      yield* display.send({ ...first, theme: "classic" });
      assert.equal(display.receipt().outcome, "Conflict");
      assert.equal(db.read().revision, before.revision);
      assert.deepEqual(db.read().game, after.game);
      yield* display.send({ ...first, id: "three", theme: "classic" });
      assert.equal(display.receipt().revision, before.revision + 1);
      assert.equal(resumed.boards().at(-1)?.theme, "classic");
    })
);

it.effect(
  "resuming a retired theme commits Classic and preserves the active round",
  () =>
    Effect.gen(function* retiredTheme() {
      const { db, host, phone, guess, first, restart, open } = yield* game;
      yield* phone.send(guess("found", first));
      assert.equal(phone.receipt().outcome, "Scored");
      const saved = yield* Schema.encodeEffect(Room)(db.read());

      yield* restart;
      db.seed({ ...saved, game: { ...saved.game, theme: "80" } });
      const display = yield* open(host.resume);
      const resumed = yield* open(phone.resume);

      assert.equal(display.boards().at(-1)?.theme, "classic");
      assert.equal(resumed.boards().at(-1)?.theme, "classic");
      const restored = db.read();
      assert.deepEqual(restored.game, { ...saved.game, theme: "classic" });
      assert.deepEqual(
        db.snapshot().rows.get("room"),
        yield* Schema.encodeEffect(Room)(restored)
      );
    })
);

it.effect(
  "a restarted actor refuses inconsistent seats before resuming a player",
  () =>
    Effect.gen(function* invalidClaims() {
      const { db, restart, admit, phone } = yield* playing(["June", "Drew"]);
      const saved = yield* Schema.encodeEffect(Room)(db.read());
      const [display, player, teammate] = saved.seats;
      assert.ok(display && player && teammate);

      const other = {
        ...player,
        player: "Ada",
        credential: "extra",
        socket: null,
      };

      const ticket = { digest: "pending", until: 60_000 };
      yield* restart;

      for (const seats of [
        [teammate, player],
        [{ ...display, credential: "", socket: null }, teammate, player],
        [display, teammate, { ...player, credential: "", socket: "revoked" }],
        [
          display,
          teammate,
          { ...player, credential: "", socket: null, ticket },
        ],
        [display, teammate],
        [display, teammate, player, other],
        [display, teammate, { ...player, player: "Ada" }],
        [
          display,
          teammate,
          { ...player, claimed: false, socket: null, ticket },
        ],
        [
          display,
          teammate,
          player,
          { ...other, claimed: false, ticket, socket: "unclaimed" },
        ],
        [display, teammate, player, { ...other, claimed: false }],
      ]) {
        db.seed({ ...saved, seats });
        const before = db.snapshot();
        const failed = yield* Effect.exit(admit(phone.resume));
        assert.ok(Exit.isFailure(failed));
        assert.ok(Schema.isSchemaError(Cause.squash(failed.cause)));
        assert.deepEqual(db.snapshot(), before);
      }
    })
);

it.effect(
  "a host retry with a new command ID cannot redeal an active round",
  () =>
    Effect.gen(function* duplicateStart() {
      const { host, db, campaign, phone } = yield* game;

      const command = Command.cases.StartCampaign.make({
        campaign,
        id: "duplicate-start",
      });

      const before = db.read();
      const wake = yield* db.getAlarm();
      const delivered = phone.messages();
      yield* host.send(command);
      const declined = host.receipt();
      assert.equal(declined.outcome, "Round closed");
      assert.equal(declined.revision, before.revision);
      yield* host.send(command);
      assert.deepEqual(host.receipt(), declined);
      assert.deepEqual(db.read().game, before.game);
      assert.equal(yield* db.getAlarm(), wake);
      assert.equal(phone.messages(), delivered);
    })
);

it.effect(
  "tickets are single-use and an older resume ticket cannot evict its replacement",
  () =>
    Effect.gen(function* admission() {
      const { admit, connect, host, db } = yield* room;
      const original = yield* admit(Admission.cases.Join.make({ name: "Ada" }));
      assert.ok(Schema.is(Grant)(original));
      const ada = yield* connect(original);
      const replay = yield* connect(original);
      assert.deepEqual(replay.closed, [[4003, "Admission denied"]]);
      assert.equal(replay.messages(), 0);
      const older = yield* admit(ada.resume);
      const latest = yield* admit(ada.resume);
      assert.ok(Schema.is(Grant)(older) && Schema.is(Grant)(latest));
      const current = yield* connect(latest);
      assert.deepEqual(ada.closed, [[4001, "Replaced"]]);
      const before = db.snapshot();
      const late = yield* connect(older);
      assert.deepEqual(late.closed, [[4003, "Admission denied"]]);
      assert.equal(late.messages(), 0);
      assert.deepEqual(current.closed, []);
      assert.deepEqual(db.snapshot(), before);
      assert.deepEqual(current.boards().at(-1), host.boards().at(-1));
    })
);

it.effect("admit refuses malformed room codes before writing", () =>
  Effect.gen(function* invalidCode() {
    const { db, admit } = yield* room;
    const before = db.snapshot();
    const create = Admission.cases.Create.make({});

    for (const code of ["", "abc", "PING", "ABCDE"]) {
      assert.equal(yield* admit(create, code), "Invalid input");
    }

    assert.deepEqual(db.snapshot(), before);
    const grant = yield* admit(Admission.cases.Join.make({ name: "Ada" }));
    assert.ok(Schema.is(Grant)(grant));
    assert.equal(grant.code, "ABCD");
    assert.notDeepEqual(db.snapshot(), before);
  })
);

it.effect(
  "socket upgrades require a live room and refuse an expired room without writes",
  () =>
    Effect.gen(function* upgradeGate() {
      const { db, canUpgrade, alarm } = yield* room;

      assert.equal(yield* canUpgrade(), true);
      const before = db.snapshot();
      yield* TestClock.adjust("30 minutes");
      assert.equal(yield* canUpgrade(), false);
      assert.deepEqual(db.snapshot(), before);

      yield* alarm;
      assert.equal(db.size(), 0);
      assert.equal(yield* canUpgrade(), false);
      assert.equal(yield* db.getAlarm(), null);
    })
);

it.effect(
  "native socket identity binds sender frames and disconnect exclusion across wrappers",
  () =>
    Effect.gen(function* nativeIdentity() {
      const { db, open, admit, connect } = yield* room;
      const phone = yield* open(Admission.cases.Join.make({ name: "Ada" }));
      const grant = yield* admit(phone.resume);
      assert.ok(Schema.is(Grant)(grant));

      const resumed = yield* connect(grant);
      assert.equal(resumed.boards().length, 1);
      assert.deepEqual(resumed.closed, []);
      assert.deepEqual(phone.closed, [[4001, "Replaced"]]);

      yield* resumed.close;
      assert.deepEqual(resumed.closed, []);
      assert.equal(db.read().seats[1]?.socket, null);
    })
);

it.effect(
  "a closed native socket readyState suppresses receipts, boards and closes",
  () =>
    Effect.gen(function* closedNative() {
      const { host, db, open, campaign } = yield* room;
      const phone = yield* open(Admission.cases.Join.make({ name: "Ada" }));
      const boards = host.boards().length;
      const delivered = phone.messages();

      phone.ws.readyState = 3;

      yield* host.send(
        Command.cases.SetTheme.make({ campaign, id: "theme", theme: "40" })
      );
      assert.equal(db.read().game.theme, "40");
      assert.equal(phone.messages(), delivered);
      assert.deepEqual(phone.closed, []);
      assert.equal(host.boards().length, boards + 1);

      const seat = db.read().seats[1]?.socket;
      assert.ok(seat !== undefined && seat !== null && seat !== "");

      yield* phone.send(
        Command.cases.Leave.make({ campaign, id: "closed-leave" })
      );
      assert.equal(phone.messages(), delivered);
      assert.deepEqual(phone.closed, []);
      assert.equal(db.read().seats.length, 1);
    })
);

it.effect(
  "malformed command frames close only their sender without committing a receipt",
  () =>
    Effect.gen(function* malformed() {
      const { host, db, open, leave } = yield* room;
      const missing = Struct.omit(leave, ["id"]);

      for (const [frame, code, reason] of [
        [JSON.stringify(missing), 1008, "Invalid command"],
        [JSON.stringify({ ...leave, version: 2 }), 1008, "Invalid command"],
        ["{", 1008, "Invalid command"],
        [" ".repeat(1025), 1009, "Expected a short text frame"],
        [new Uint8Array([1]), 1009, "Expected a short text frame"],
        [new ArrayBuffer(1), 1009, "Expected a short text frame"],
      ] as const) {
        const phone = yield* open(
          Admission.cases.Join.make({ name: `Seat ${db.read().seats.length}` })
        );

        const saved = db.snapshot();
        const delivered = host.messages();
        yield* phone.frame(frame);
        assert.deepEqual(phone.closed, [[code, reason]]);
        assert.deepEqual(host.closed, []);
        assert.equal(host.messages(), delivered);
        assert.deepEqual(db.snapshot(), saved);
        yield* phone.close;
      }
    })
);

it.effect(
  "lobby Leave releases one name and rejects old credentials without dropping other seats",
  () =>
    Effect.gen(function* lobbyLeave() {
      const { open, host, admit, leave, db } = yield* room;
      const ada = yield* open(Admission.cases.Join.make({ name: "Ada" }));
      const bo = yield* open(Admission.cases.Join.make({ name: "Bo" }));

      const outdated = Command.cases.Leave.make({
        campaign: "earlier",
        id: "obsolete",
      });

      yield* ada.send(outdated);
      assert.equal(ada.receipt().outcome, "Round closed");
      assert.equal(db.read().seats.length, 3);
      yield* ada.send(leave);
      assert.equal(ada.receipt().outcome, "Left");
      assert.deepEqual(ada.closed, [[4001, "Replaced"]]);
      assert.equal(yield* admit(ada.resume), "Expired");
      assert.deepEqual(
        db.read().seats.map((seat) => seat.player),
        [null, "Bo"]
      );
      assert.deepEqual(
        host
          .boards()
          .at(-1)
          ?.players.map((p) => p.name),
        ["Bo"]
      );
      assert.deepEqual(bo.closed, []);
      yield* open(Admission.cases.Join.make({ name: "ada" }));
      assert.deepEqual(
        bo
          .boards()
          .at(-1)
          ?.players.map((p) => p.name),
        ["Bo", "ada"]
      );
    })
);

it.effect(
  "replay clears departed players only when the host starts a new campaign",
  () =>
    Effect.gen(function* campaignRoster() {
      const { phones, host, open, campaign, leave, db, end, alarm } =
        yield* playing(["Ada", "Bo", "Cy", "Dee"]);

      const [ada, bo, cy, dee] = phones;
      assert.ok(ada && bo && cy && dee);
      yield* ada.send(leave);
      yield* bo.send(leave);
      cy.remove();
      yield* cy.close;
      dee.remove();
      yield* dee.close;
      const resumed = yield* open(cy.resume);

      const roster = db
        .read()
        .game.players.map((player) => [player.name, player.online]);

      assert.deepEqual(roster, [
        ["Ada", false],
        ["Bo", false],
        ["Cy", true],
        ["Dee", false],
      ]);
      const again = Command.cases.PlayAgain.make({ campaign, id: "again" });
      yield* host.send(again);
      assert.equal(host.receipt().outcome, "Round closed");
      assert.equal(db.read().seats.length, 5);
      yield* TestClock.setTime(end);
      yield* alarm;
      yield* host.send(Command.cases.PlayAgain.make({ campaign, id: "retry" }));
      assert.equal(host.receipt().outcome, "OK");
      assert.notEqual(db.read().game.campaign, campaign);
      assert.equal(db.read().seats.length, 3);
      assert.deepEqual(
        resumed
          .boards()
          .at(-1)
          ?.players.map((p) => [p.name, p.online]),
        roster.slice(2)
      );
    })
);

it.effect(
  "eight competing phones agree on one winner despite retries and delayed frames",
  () =>
    Effect.gen(function* race() {
      const names = ["Ada", "Bo", "Cam", "Dan", "Eve", "Fran", "Gus", "Hal"];

      const { db, phones, host, guess, first, second, phone } =
        yield* playing(names);

      const before = db.read();
      const entries = db.size();
      const late = phone.send(guess("earlier", second));
      const same = guess("same-id", first);

      const compete = Effect.forEach(phones, (peer) => peer.send(same), {
        concurrency: 8,
      });

      yield* compete;
      const replies = phones.map((peer) => peer.receipt());
      const winners = replies.filter((reply) => reply.points > 0);
      assert.equal(winners.length, 1);
      const [winner] = winners;
      assert.ok(
        winner !== undefined && winner.finder !== null && winner.finder !== ""
      );
      assert.equal(winner.outcome, "Scored");
      const board = host.boards().at(-1);
      assert.equal(board?.revision, before.revision + 1);
      assert.equal(board?.players.length, names.length);
      assert.equal(board?.total, winner.points);
      assert.equal(db.size(), entries + phones.length);

      for (const peer of phones) {
        const reply = peer.receipt();
        assert.equal(reply.finder, winner.finder);
        assert.equal(reply.revision, board?.revision);
        assert.equal(
          reply.outcome,
          reply === winner ? "Scored" : "Already found"
        );
        assert.deepEqual(peer.boards().at(-1), board);
      }

      yield* TestClock.adjust("1 second");
      yield* late;
      assert.equal(phone.receipt().outcome, "Scored");
      const next = host.boards().at(-1);
      assert.equal(next?.revision, before.revision + 2);
      assert.equal(next?.total, winner.points + phone.receipt().points);
      const settled = db.snapshot();
      yield* compete;
      assert.deepEqual(db.snapshot(), settled);
      assert.deepEqual(
        phones.map((peer) => peer.receipt()),
        replies
      );

      for (const peer of phones) {
        assert.deepEqual(peer.boards().at(-1), next);
      }
    })
);

it.effect(
  "losing a committed reply and restarting repeatedly never awards a replay",
  () =>
    Effect.gen(function* interrupted() {
      const { db, phone, host, restart, open, guess, first, second } =
        yield* game;

      const command = guess("last", first);
      const delivered = [phone.messages(), host.messages()];
      db.interruptAfterCommit();
      assert.ok(Exit.hasInterrupts(yield* Effect.exit(phone.send(command))));
      const scored = db.read();
      assert.ok(scored.game.total > 0);
      assert.deepEqual([phone.messages(), host.messages()], delivered);
      const entries = db.size();

      for (let i = 0; i < 4; i += 1) {
        yield* restart;
        const resumed = yield* open(phone.resume);
        const board = resumed.boards().at(-1);
        assert.equal(board?.total, scored.game.total);
        assert.equal(board?.players[0]?.online, true);
        yield* resumed.send(command);
        assert.equal(resumed.receipt().outcome, "Scored");
        assert.equal(resumed.receipt().points, scored.game.total);
        assert.equal(resumed.receipt().revision, scored.revision);
        yield* resumed.send(guess("last", second));
        assert.equal(resumed.receipt().outcome, "Conflict");
        assert.equal(db.read().game.total, scored.game.total);
        assert.equal(db.size(), entries);
      }
    })
);

it.effect(
  "a failed alarm rolls back the deadline and late input cannot beat its retry",
  () =>
    Effect.gen(function* delayedWake() {
      const { db, alarm, phone, host, end, guess, first } = yield* game;
      const late = phone.send(guess("late", first));
      const before = db.snapshot();
      const delivered = [phone.messages(), host.messages()];
      yield* TestClock.setTime(end);
      db.failCommit();
      assert.ok(Exit.isFailure(yield* Effect.exit(alarm)));
      assert.deepEqual(db.snapshot(), before);
      assert.equal(db.deleteAlls(), 0);
      assert.deepEqual([phone.messages(), host.messages()], delivered);
      yield* late;
      assert.equal(phone.receipt().outcome, "Round closed");
      assert.equal(host.boards().at(-1)?.phase, "Final");
      assert.equal(db.read().game.total, 0);
      const finished = db.snapshot();
      const published = host.messages();
      yield* alarm;
      assert.deepEqual(db.snapshot(), finished);
      assert.equal(host.messages(), published);
    })
);

it.effect(
  "reusing an expired code atomically clears its old receipts before a delayed alarm",
  () =>
    Effect.gen(function* reuse() {
      const { db, open, host, phone, alarm, campaign, admit } = yield* game;
      db.seedReceipts(130);
      const create = Admission.cases.Create.make({});
      const before = db.snapshot();
      assert.ok(
        [...before.rows.keys()].filter((key) => key.startsWith("receipt/"))
          .length > 128
      );
      yield* TestClock.adjust("30 minutes");
      db.failCommit();
      assert.ok(Exit.isFailure(yield* Effect.exit(admit(create))));
      assert.deepEqual(db.snapshot(), before);
      const replacement = yield* open(create);
      assert.equal(db.size(), 1);
      assert.equal(db.deleteAlls(), 0);
      assert.notEqual(db.read().game.campaign, campaign);
      assert.equal(yield* admit(host.resume), "Expired");
      assert.equal(yield* admit(phone.resume), "Expired");
      yield* alarm;
      assert.equal(replacement.boards().at(-1)?.phase, "Lobby");
      assert.deepEqual(replacement.closed, []);
    })
);

it.effect(
  "restores a frozen v1 host and refuses unknown or ambiguous rooms without writes",
  () =>
    Effect.gen(function* compatibility() {
      const { db, restart, open, alarm } = yield* room;

      const seat = {
        player: null,
        credential:
          "a3b5bcb8ac41efac99df55fb3706b0a81ee27d5765626a60004c981aad009345",
        ticket: null,
        socket: null,
        claimed: true,
        window: 0,
        count: 0,
      };

      const archived = {
        version: 1,
        game: { phase: "Lobby", campaign: "saved", players: [], total: 0 },
        revision: 12,
        seats: [seat],
        expires: 1_800_000,
        window: 0,
        attempts: 1,
      };

      yield* restart;
      db.seed(archived);

      const host = yield* open(
        Admission.cases.Resume.make({ credential: "fixture-host" })
      );

      assert.equal(host.boards().at(-1)?.campaign, "saved");
      assert.equal(host.boards().at(-1)?.revision, 12);
      assert.equal(host.boards().at(-1)?.theme, undefined);

      const other = { ...seat, player: "Ada", credential: "other" };
      const ticket = { digest: "shared", until: 60_000 };
      const socket = "connected";
      const departed = { ...other, credential: "" };

      for (const corrupt of [
        { ...archived, game: { ...archived.game, theme: "81" } },
        { ...archived, version: 2 },
        { ...archived, revision: -1 },
        { ...archived, seats: [other] },
        { ...archived, seats: [{ ...seat, credential: "" }] },
        { ...archived, seats: [seat, { ...seat, credential: "other" }] },
        { ...archived, seats: [seat, { ...seat, player: "Ada" }] },
        {
          ...archived,
          seats: [
            seat,
            other,
            { ...other, player: "ADA", credential: "third" },
          ],
        },
        {
          ...archived,
          seats: [
            { ...seat, ticket },
            { ...other, ticket },
          ],
        },
        {
          ...archived,
          seats: [
            { ...seat, socket },
            { ...other, socket },
          ],
        },
        { ...archived, seats: [seat, { ...departed, socket }] },
        { ...archived, seats: [seat, { ...departed, ticket }] },
      ]) {
        db.seed(corrupt);
        const before = db.snapshot();
        const delivered = host.messages();
        assert.ok(Exit.isFailure(yield* Effect.exit(alarm)));
        assert.deepEqual(db.snapshot(), before);
        assert.equal(host.messages(), delivered);
        assert.deepEqual(host.closed, []);
      }
    })
);

it.effect(
  "a queued host Leave closes the room even after registry removal and an alarm",
  () =>
    Effect.gen(function* queuedLeave() {
      for (const removed of [false, true]) {
        const { host, leave, db, alarm } = yield* room;

        if (removed) {
          host.remove();
          yield* alarm;
        }

        yield* host.send(leave);
        yield* host.close;
        assert.equal(db.size(), 0);
        assert.equal(yield* db.getAlarm(), null);
      }
    })
);

it.effect(
  "an on-time queued guess scores once before close and survives resume",
  () =>
    Effect.gen(function* queuedGuess() {
      for (const removed of [false, true]) {
        const { phone, db, open, guess, first, alarm, host } = yield* game;
        const before = db.read();
        const boards = phone.boards().length;
        const command = guess("last", first);

        if (removed) {
          phone.remove();
          yield* alarm;
        }

        yield* phone.send(command);
        assert.equal(phone.boards().length, boards + Number(!removed));
        const credited = db.read();
        assert.equal(credited.revision, before.revision + 1);
        assert.ok(credited.game.total > 0);
        assert.equal(host.boards().at(-1)?.total, credited.game.total);
        phone.remove();
        yield* phone.close;
        assert.equal(db.read().game.players[0]?.online, false);

        const resumed = yield* open(phone.resume);
        yield* resumed.send(command);
        assert.equal(resumed.receipt().points, credited.game.total);
        assert.equal(resumed.receipt().revision, credited.revision);
        assert.equal(db.read().game.total, credited.game.total);
      }
    })
);

it.effect("a replaced host cannot close the room with a queued frame", () =>
  Effect.gen(function* replacedHost() {
    for (const removed of [false, true]) {
      const { host, db, open, leave } = yield* room;

      if (removed) {
        host.remove();
      }

      const replacement = yield* open(host.resume);
      const before = db.read();
      yield* host.send(leave);
      yield* host.close;
      assert.deepEqual(db.read(), before);
      yield* replacement.send(leave);
      assert.equal(db.size(), 0);
    }
  })
);

it.effect("queued frames cannot revive departed seats or expired rooms", () =>
  Effect.gen(function* staleFrames() {
    const { phone, host, db, guess, first, leave } = yield* game;
    yield* phone.send(leave);
    assert.equal(phone.receipt().outcome, "Left");
    const departed = db.read();
    yield* phone.send(guess("late", first));
    assert.deepEqual(db.read(), departed);
    yield* TestClock.adjust("30 minutes");
    host.remove();
    assert.ok(
      [...db.snapshot().rows.keys()].some((key) => key.startsWith("receipt/"))
    );
    yield* host.send(leave);
    assert.equal(db.size(), 0);
    assert.equal(db.deleteAlls(), 1);
    assert.equal(yield* db.getAlarm(), null);
  })
);

it.effect(
  "a failed commit publishes nothing and leaves the guess retryable",
  () =>
    Effect.gen(function* rolledBack() {
      const { phone, host, db, guess, first } = yield* game;
      const command = guess("once", first);
      const before = db.read();
      const entries = db.size();
      const messages = [phone.messages(), host.messages()];
      db.failCommit();
      const failed = yield* Effect.exit(phone.send(command));
      assert.ok(Exit.isFailure(failed));
      assert.deepEqual(db.read(), before);
      assert.equal(db.size(), entries);
      assert.deepEqual([phone.messages(), host.messages()], messages);
      yield* phone.send(command);
      assert.equal(phone.receipt().outcome, "Scored");
      assert.equal(db.read().game.total, phone.receipt().points);
    })
);

it.effect("throttle, retry and changed input cross a rate window", () =>
  Effect.gen(function* throttle() {
    const { phone, db, open, guess, first, second } = yield* game;
    const initial = db.size();

    for (let i = 0; i < 10; i += 1) {
      yield* phone.send(guess(String(i), "ZZZ"));
      assert.equal(phone.receipt().outcome, "Outside puzzle");
    }

    const denied = guess("11", first);
    yield* phone.send(denied);
    const original = phone.receipt();
    assert.equal(original.outcome, "Slow down");
    yield* phone.send(guess("12", "ZZZ"));
    assert.equal(phone.receipt().outcome, "Slow down");
    assert.equal(db.size(), initial + 12);

    yield* phone.send(denied);
    assert.deepEqual(phone.receipt(), original);

    const refused = guess("13", first);
    yield* phone.send(refused);
    assert.deepEqual(phone.closed, [[1013, "Too many commands"]]);
    assert.equal(db.size(), initial + 12);
    yield* phone.close;
    yield* TestClock.adjust("1 second");

    const resumed = yield* open(phone.resume);
    yield* resumed.send(denied);
    assert.deepEqual(resumed.receipt(), original);
    yield* resumed.send(guess("12", second));
    assert.equal(resumed.receipt().outcome, "Conflict");
    assert.equal(db.read().game.total, 0);
    yield* resumed.send(refused);
    assert.equal(resumed.receipt().outcome, "Scored");
    assert.equal(db.size(), initial + 13);
  })
);

const enqueue = Effect.forkChild({ startImmediately: true });

it.effect(
  "Resume ahead of a queued guess cannot let Close erase its receipt",
  () =>
    Effect.gen(function* queuedResume() {
      const { db, phone, alarm, admit, connect, guess, first, second, host } =
        yield* game;

      const command = guess("queued", first);
      const before = db.read();
      const entries = db.size();
      phone.remove();
      const { release } = yield* db.hold(alarm);
      const resume = yield* enqueue(admit(phone.resume));
      const message = yield* enqueue(phone.send(command));
      const close = yield* enqueue(phone.close);
      const stale = yield* enqueue(phone.send(guess("after", second)));
      yield* release;
      const grant = yield* Fiber.join(resume);
      assert.ok(Schema.is(Grant)(grant));
      yield* Fiber.join(message);
      yield* Fiber.join(close);
      yield* Fiber.join(stale);
      const saved = db.read();
      assert.ok(saved.game.total > 0);
      assert.equal(saved.revision, before.revision + 2);
      assert.equal(saved.game.players[0]?.online, false);
      assert.equal(saved.seats.length, 2);
      assert.equal(saved.seats[1]?.socket, null);
      assert.equal(host.boards().at(-1)?.total, saved.game.total);
      assert.equal(db.size(), entries + 1);
      const current = yield* connect(grant);
      const snapshot = db.snapshot();
      yield* current.send(command);
      assert.equal(current.receipt().outcome, "Scored");
      assert.equal(current.receipt().points, saved.game.total);
      assert.equal(current.receipt().revision, before.revision + 1);
      assert.deepEqual(db.snapshot(), snapshot);
    })
);

const join = (name: string) => Admission.cases.Join.make({ name });

for (const { names, rival, failure } of [
  { names: [], rival: "ADA", failure: "Name taken" },
  {
    names: ["Bo", "Cam", "Dan", "Eve", "Fran", "Gus", "Hal"],
    rival: "Ian",
    failure: "Room full",
  },
]) {
  it.effect(`a competing Join sees the pending reservation: ${failure}`, () =>
    Effect.gen(function* competingJoin() {
      const { db, open, admit, connect, host } = yield* room;

      for (const name of names) {
        yield* open(join(name));
      }

      const { release } = yield* db.hold(admit(join("Ada")));
      const other = yield* enqueue(admit(join(rival)));
      const winner = yield* release;
      assert.ok(Schema.is(Grant)(winner));
      assert.equal(yield* Fiber.join(other), failure);
      assert.deepEqual(
        db.read().seats.map((seat) => seat.player),
        [null, ...names, "Ada"]
      );
      const phone = yield* connect(winner);
      assert.deepEqual(phone.closed, []);
      assert.deepEqual(
        host
          .boards()
          .at(-1)
          ?.players.map((player) => player.name),
        [...names, "Ada"]
      );
    })
  );
}

it.effect(
  "an alarm queued during Create cannot expire the reclaimed room",
  () =>
    Effect.gen(function* reclaim() {
      const { db, admit, connect, alarm, campaign, host, phone } = yield* game;
      assert.ok(db.size() > 1);
      yield* TestClock.adjust("30 minutes");

      const { release } = yield* db.hold(
        admit(Admission.cases.Create.make({}))
      );

      const wake = yield* enqueue(alarm);
      const grant = yield* release;
      assert.ok(Schema.is(Grant)(grant));
      yield* Fiber.join(wake);
      assert.equal(db.size(), 1);
      assert.equal(db.deleteAlls(), 0);
      assert.notEqual(db.read().game.campaign, campaign);
      assert.equal(db.read().seats.length, 1);
      assert.ok(db.read().seats[0]?.ticket);
      assert.deepEqual(host.closed, [[4001, "Replaced"]]);
      assert.deepEqual(phone.closed, [[4001, "Replaced"]]);
      const replacement = yield* connect(grant);
      assert.equal(replacement.boards().at(-1)?.phase, "Lobby");
      assert.equal(
        yield* db.getAlarm(),
        (yield* Clock.currentTimeMillis) + 1_800_000
      );
    })
);

it.effect(
  "interrupting a queued guess leaves the next command free to score",
  () =>
    Effect.gen(function* cancelGuess() {
      const { db, phone, alarm, guess, first } = yield* game;
      const before = db.snapshot();
      const delivered = phone.messages();
      const { release } = yield* db.hold(alarm);
      const waiting = yield* enqueue(phone.send(guess("cancelled", first)));
      yield* Fiber.interrupt(waiting);
      assert.ok(Exit.hasInterrupts(yield* Fiber.await(waiting)));
      yield* release;
      assert.deepEqual(db.snapshot(), before);
      assert.equal(phone.messages(), delivered);
      yield* phone.send(guess("next", first));
      assert.equal(phone.receipt().outcome, "Scored");
      assert.equal(db.size(), before.rows.size + 1);
      assert.equal(db.read().game.total, phone.receipt().points);
    })
);
