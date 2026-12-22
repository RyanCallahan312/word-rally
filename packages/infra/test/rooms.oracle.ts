/**
 * A room journals commands once per credential and publishes only committed
 * turns. We check receipts, alarms and socket calls in src/rooms/play.ts,
 * src/rooms/broker.ts and src/rooms/actor.ts#makeActor.
 * An uncreated room refuses non-create traffic without writing. A queued
 * host command survives registry removal and an intervening alarm.
 *
 * ```ts
 * play(log, room, seat, retry, now, next) // → original receipt even at the rate limit
 * actor.webSocketMessage(peer, frame) // → private receipt, changed board to all
 * actor.alarm() // → next deadline or no stored room after expiry
 * actor.webSocketMessage(peer, late) // → terminal close, no further sends to that peer
 * ```
 *
 * Can a phone issue a command after disappearing from the registry? Yes: workerd
 * can remove it before delivering queued frames and the ordered close. A replacement
 * ticket alone cannot evict it; consuming the ticket can. A wake restores live
 * attachments; a cold restart with no peers loses them. Each callback may
 * wrap the same native socket anew. Only open sockets receive frames.
 * For every admit(code, request) a grant carries that code. Reclaim clears
 * receipt pages in the transaction; expiry removes the room and alarm there
 * and calls deleteAll after commit.
 *
 * For every command history, ten new IDs per second execute and two more get
 * durable denials. Further new IDs have no receipt. Identical retries replay;
 * changing the payload gives Conflict without replacing the original.
 * For every refusal only the requester is denied, and lobby Leave frees its seat.
 * For every activation a failed transaction publishes nothing. A changed game
 * advances the revision, including a command that itself advances the deadline;
 * its receipt is stamped with that board's revision; every live peer sees that board and only the submitting
 * socket sees its receipt. For every terminal close the peer adapter receives
 * no later sends or closes in that operation, including at the exact deadline.
 *
 * Ordered close replies with 1000 Disconnected. Binary frames, including
 * ArrayBuffer, close with 1009 before command decoding.
 *
 * A per-sender ledger predicts receipts.
 * A two-peer script drives real callbacks against rollback storage and a virtual
 * clock. We compare the saved game projection, alarm, deliveries and close calls
 * after each step. Credentials and campaign ids only route requests; random rack
 * contents belong to the deal oracle.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { Observation } from "@tanstack/oracles";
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
import type { GrantData } from "@word-rally/core/protocol";
import { RuntimeContext } from "alchemy/RuntimeContext";
import {
  Predicate,
  DateTime,
  Deferred,
  Fiber,
  Effect,
  Exit,
  Schema,
} from "effect";
import { Digest } from "effect/crypto";
import { TestClock } from "effect/testing";
import * as fc from "fast-check";

import type * as Actor from "../src/rooms/actor.ts";
import type { RoomStorage } from "../src/rooms/play.ts";
import type { RoomData } from "../src/rooms/seats.ts";
import { loadModule } from "./support/load-module.ts";

const loadSeats = await loadModule(import("../src/rooms/seats.ts"));
const loadPlay = await loadModule(import("../src/rooms/play.ts"));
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

const compare = (
  law: string,
  trace: readonly Observation[],
  expected: readonly unknown[]
) => {
  for (const [i, value] of expected.entries()) {
    const mismatch = differs(
      trace[i]?.checkpoint ?? `missing step ${i}`,
      law,
      trace[i]?.value,
      value
    );

    if (mismatch) {
      return mismatch;
    }
  }

  return differs("step count", law, trace.length, expected.length) ?? pass;
};

const idleMs = 1_800_000;
const start = DateTime.makeUnsafe(0);
const create = Admission.cases.Create.make({});

const pending = ({ reserve, empty }: Effect.Success<typeof loadSeats>) =>
  reserve(empty("campaign", start), create, "0", "0", start).room;

// The model keeps original payloads rather than reproducing the hash. Two
// credentials may use the same id independently. A denial is a receipt too.
const turn = fc.record({
  host: fc.boolean(),
  id: fc.integer({ min: 0, max: 15 }),
  theme: fc.constantFrom("01", "40", "classic"),
  delay: fc.constantFrom(0, 1, 999, 1000),
  stale: fc.boolean(),
});

type Turn = typeof turn extends fc.Arbitrary<infer H> ? H : never;

const turnLaw = "first receipt wins";

const cmd = (id: number, delay: Turn["delay"] = 0): Turn => ({
  host: true,
  id,
  theme: "01",
  delay,
  stale: false,
});

const burst = Array.from({ length: 13 }, (_, i) => cmd(i));

const journalEdges = [
  {
    name: "full window",
    ops: [
      ...burst,
      cmd(10),
      { ...cmd(0), theme: "40" as const },
      cmd(12, 999),
      cmd(12, 1),
      cmd(10),
    ],
  },
  {
    name: "private ids",
    ops: [
      cmd(0),
      { ...cmd(0), host: false },
      { ...cmd(1), theme: "40" as const },
      cmd(0),
      { ...cmd(0), stale: true },
      cmd(0),
    ],
  },
  {
    name: "retry storm",
    ops: [...Array.from({ length: 15 }, () => cmd(0)), cmd(1)],
  },
];

const turnModel = (ops: Turn[]) => {
  const ledger = new Map<
    string,
    { input: Turn; outcome: string; revision: number }
  >();

  const budgets = new Map<boolean, { since: number; count: number }>();
  let revision = 0;
  let theme: string | undefined;
  let expires = idleMs;
  let now = 0;

  return ops.map((op) => {
    now += op.delay;
    const key = `${op.host}/${op.id}`;
    const previous = ledger.get(key);
    const budget = budgets.get(op.host) ?? { since: 0, count: 0 };

    const slot =
      now - budget.since >= 1000
        ? { since: now, count: 1 }
        : { since: budget.since, count: budget.count + 1 };

    let outcome = "IngressFull";
    let at = revision;

    if (previous) {
      const same =
        previous.input.theme === op.theme && previous.input.stale === op.stale;

      outcome = same ? previous.outcome : "Conflict";
      at = same ? previous.revision : revision;
    } else if (slot.count <= 12) {
      budgets.set(op.host, slot);
      outcome = "Slow down";

      if (slot.count <= 10) {
        expires = now + idleMs;
        outcome = op.host ? "OK" : "Wrong role";

        if (op.stale) {
          outcome = "Round closed";
        }

        if (outcome === "OK" && theme !== op.theme) {
          ({ theme } = op);
          revision += 1;
        }
      }

      at = revision;
      ledger.set(key, { input: op, outcome, revision });
    }

    const receipt =
      outcome === "IngressFull"
        ? outcome
        : [String(op.id), outcome, at, 0, null, 1];

    return {
      receipt,
      theme,
      revision,
      expires,
      records: ledger.size,
      window: budgets.get(op.host)?.since ?? 0,
      count: budgets.get(op.host)?.count ?? 0,
      valid: true,
    };
  });
};

// Abort only after the body has staged all rows and the alarm. A premature
// publication can therefore be distinguished even if the transaction rolls back.
const database = ({ Room }: Effect.Success<typeof loadSeats>) => {
  let rows = new Map<string, unknown>();
  let wake: number | null = null;
  let abort = false;
  const writes = { put: 0, deleteAll: 0, setAlarm: 0, deleteAlarm: 0 };
  const cleanup: string[] = [];
  let writing = false;
  let barrier = Effect.void;

  const storage: RoomStorage = {
    get: (key) => Effect.sync(() => rows.get(key)),
    put: (key, value) =>
      Effect.sync(() => {
        writes.put += 1;
        rows.set(key, value);
      }),
    list: (options) =>
      Effect.sync(() => {
        if (cleanup.length > 16) {
          throw new Error("Receipt cleanup made no progress");
        }

        const entries = [...rows]
          .filter(([key]) => key.startsWith(options?.prefix ?? ""))
          .slice(0, options?.limit);

        cleanup.push(
          `${writing ? "transaction" : "outside"}:list:${options?.prefix}:${entries.length}`
        );

        return new Map(entries);
      }),
    delete: (keys) =>
      Effect.sync(() => {
        cleanup.push(
          `${writing ? "transaction" : "outside"}:delete:${keys.includes("room") ? "room" : keys.length}`
        );

        return keys.filter((key) => rows.delete(key)).length;
      }),
    deleteAll: () =>
      Effect.sync(() => {
        cleanup.push(`${writing ? "transaction" : "outside"}:deleteAll`);
        writes.deleteAll += 1;
        rows.clear();
      }),
    setAlarm: (when) =>
      Effect.sync(() => {
        writes.setAlarm += 1;
        wake = Number(when);
      }),
    getAlarm: () => Effect.sync(() => wake),
    deleteAlarm: () =>
      Effect.sync(() => {
        cleanup.push(`${writing ? "transaction" : "outside"}:deleteAlarm`);
        writes.deleteAlarm += 1;
        wake = null;
      }),
    transaction: (body) =>
      Effect.suspend(() => {
        const before = new Map(rows);
        const alarm = wake;
        writing = true;

        const wait = barrier;
        barrier = Effect.void;

        return wait.pipe(
          Effect.andThen(body),
          Effect.tap(() =>
            abort ? Effect.fail("rollback").pipe(Effect.orDie) : Effect.void
          ),
          Effect.onError(() =>
            Effect.sync(() => {
              rows = before;
              wake = alarm;
            })
          ),
          Effect.ensuring(
            Effect.sync(() => {
              writing = false;
              abort = false;
            })
          )
        );
      }),
  };

  return {
    storage,
    pause: (wait: Effect.Effect<void>) => {
      barrier = wait;
    },
    fail: () => {
      abort = true;
    },
    writes: () => ({ ...writes }),
    writing: () => writing,
    cleanup,
    seedReceipts: (count: number) => {
      for (let index = 0; index < count; index += 1) {
        rows.set(`receipt/archived/${index}`, "old");
      }
    },
    size: () => rows.size,
    wake: () => wake,
    room: () => Schema.decodeUnknownSync(Room)(rows.get("room")),
  };
};

const driveTurns = Effect.fnUntraced(function* driveTurns(
  ops: Turn[],
  observe: Observe
) {
  const api = yield* loadSeats;
  const { attach, reserve, Room } = api;
  const { journal, play } = yield* loadPlay;
  const db = database(api);
  const log = journal(db.storage);
  const display = attach(pending(api), "0", "display", start);

  if (!display) {
    return;
  }

  const phone = reserve(
    display,
    Admission.cases.Join.make({ name: "Ada" }),
    "1",
    "1",
    start
  );

  const joined = attach(phone.room, "1", "phone", start);

  if (!joined) {
    return;
  }

  let room: RoomData = joined;
  let now = 0;

  for (const op of ops) {
    now += op.delay;
    const member = room.seats.find((s) => (s.player === null) === op.host);

    if (!member) {
      return;
    }

    const command = Command.cases.SetTheme.make({
      campaign: op.stale ? "past" : "campaign",
      id: String(op.id),
      theme: op.theme,
    });

    const result = yield* play(
      log,
      room,
      member,
      command,
      DateTime.makeUnsafe(now),
      "next"
    ).pipe(Effect.catchTag("IngressFull", () => Effect.succeed(null)));

    room = result?.room ?? room;
    const r = result?.reply;
    const charged = room.seats.find((s) => s.credential === member.credential);
    observe(command.id, {
      receipt: r
        ? [r.id, r.outcome, r.revision, r.points, r.finder, r.version]
        : "IngressFull",
      theme: room.game.theme,
      revision: room.revision,
      expires: DateTime.toEpochMillis(room.expires),
      records: db.size(),
      window: charged && DateTime.toEpochMillis(charged.window),
      count: charged?.count,
      valid: Schema.is(Room)(room),
    });
  }
});

oracleProperty({
  id: "room-journal",
  owns: ["src/rooms/play.ts#play", "src/rooms/play.ts#journal"],
  law: {
    statement:
      "For each credential only a new command ID spends a slot; retries preserve the original receipt, changed input conflicts, and only changed games advance revision.",
    authority:
      "README.md GameRoom; test/actor.test.ts throttle, retry and changed input cross a rate window; eight competing phones agree on one winner.",
    limits:
      "SetTheme isolates idempotence from puzzle scoring. No separate transport budget for replay or conflict is specified; the existing contract replays even after both denials.",
  },
  histories: {
    arbitrary: fc.array(turn, { minLength: 1, maxLength: 24 }),
    runs: 25,
    fixedSeeds: [42],
    // Each history awaits WebCrypto and actor storage; cap the fixed bases
    // to keep per-mutant campaigns within the gap runner budget.
    bases: 1,
    states: ["full window", "private ids", "retry storm"],
    measured: ["stale"],
    constructed: journalEdges.map(({ name, ops }) => ({
      name,
      build: (base: Turn[]) => [...ops, ...base].slice(0, 24),
      enters: [name],
    })),
  },
  reached: (ops, trace) => {
    const states = new Set<string>();
    const attempts = new Map<string, number>();

    for (const [i, { value }] of trace.entries()) {
      const op = ops[i];

      if (!op || !Predicate.isObject(value) || !("receipt" in value)) {
        continue;
      }

      if (value["receipt"] === "IngressFull") {
        states.add("full window");
      }

      const key = `${op.host}/${op.id}`;
      const count = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, count);

      if (attempts.has(`${!op.host}/${op.id}`)) {
        states.add("private ids");
      }

      if (count >= 15) {
        states.add("retry storm");
      }

      if (op.stale) {
        states.add("stale");
      }
    }

    return [...states];
  },
  model: turnModel,
  driver: async (ops, observe) => {
    await runObserved(
      observe,
      driveTurns(ops, observe).pipe(Effect.provide(Digest.layerWebCrypto))
    );
  },
  check: (_, trace, expected) => compare(turnLaw, trace, expected),
  calibrations: [
    {
      name: "give replay the newer revision",
      history: { constructed: "private ids" },
      law: turnLaw,
      corrupt: (trace) =>
        trace.with(3, {
          checkpoint: "retry",
          value: {
            theme: "40",
            revision: 2,
            expires: idleMs,
            records: 3,
            valid: true,
            receipt: ["0", "OK", 2, 0, null, 1],
          },
        }),
    },
  ],
});

// Capture *attempts* at the peer boundary, including calls workerd would drop
// after a close. Never use the public registry to filter our own observations.
type Handlers = Effect.Success<ReturnType<typeof Actor.makeActor>>;

type Peer = Parameters<Handlers["webSocketMessage"]>[0];

const uncreated = Effect.gen(function* uncreated() {
  const { makeActor } = yield* loadActor;

  const db = database(yield* loadSeats);
  const live = new Set<Peer>();
  const calls: string[] = [];

  const code = "ABCD";

  // Hibernation and callbacks create new wrappers around the same native socket.
  const boot = () =>
    makeActor(
      db.storage,
      Effect.sync(() => [...live].map((peer) => ({ ...peer })))
    );

  let handlers = yield* boot();

  const waiting = (label: string) => {
    let id: string | null = null;

    const record = (value: string) =>
      calls.push(`${label}:${db.writing() ? "uncommitted:" : ""}${value}`);

    const ws = { readyState: 1 };

    const socket: Peer = {
      ws,
      deserializeAttachment: () => id,
      serializeAttachment: (value) => {
        id = Schema.decodeUnknownSync(Schema.String)(value);
      },
      send: (data) =>
        Effect.gen(function* receive() {
          const message = yield* Schema.decodeUnknownEffect(messageJson)(
            data
          ).pipe(Effect.orDie);

          if (Message.guards.CommandResult(message)) {
            record(`${message.id}:${message.outcome}:${message.revision}`);
          } else {
            record(
              `${message.phase}:${message.revision}:${message.theme ?? "-"}:${message.players.map((p) => (p.online ? "on" : "off")).join(",")}`
            );
          }
        }),
      close: (status, reason) =>
        Effect.sync(() => {
          record(`close:${status}:${reason}`);
          live.delete(socket);
        }),
    };

    live.add(socket);

    return {
      ...socket,
      setReadyState: (state: number) => {
        ws.readyState = state;
      },
      original: socket,
    };
  };

  const connect = Effect.fnUntraced(function* connect(
    label: string,
    grant: GrantData
  ) {
    const socket = waiting(label);
    yield* handlers.webSocketMessage(
      socket,
      yield* Schema.encodeEffect(admitJson)(
        Admit.make({ ticket: grant.ticket })
      )
    );

    return socket;
  });

  const admit = Effect.fnUntraced(function* admit(
    request: Parameters<Handlers["admit"]>[1]
  ) {
    const reply = yield* handlers.admit(code, request);

    return yield* Schema.decodeUnknownEffect(Grant)(reply);
  });

  const open = Effect.fnUntraced(function* open(
    label: string,
    request: Parameters<Handlers["admit"]>[1]
  ) {
    const grant = yield* admit(request);
    const peer = yield* connect(label, grant);

    return {
      grant,
      peer,
      resume: Admission.cases.Resume.make({ credential: grant.credential }),
    };
  });

  const send = (peer: Peer, command: typeof Command.Type) =>
    handlers.webSocketMessage(peer, Schema.encodeSync(commandJson)(command));

  const restart = Effect.gen(function* restart() {
    live.clear();
    handlers = yield* boot();
  });

  return {
    db,
    code,
    waiting,
    boot,
    connect,
    open,
    admit,
    send,
    restart,
    wake: Effect.gen(function* rehydrate() {
      handlers = yield* boot();
    }),
    remove: (peer: ReturnType<typeof waiting>) => live.delete(peer.original),
    drain: () => calls.splice(0),
    actor: () => handlers,
  };
});

const fixture = Effect.gen(function* fixture() {
  const table = yield* uncreated;
  const host = yield* table.open("host", create);

  return { ...table, host, campaign: table.db.room().game.campaign };
});

const firstEvents = ["join", "alarm", "ticket", "queued host"] as const;
const storageLaw = "no speculative room writes";

oracleProperty({
  id: "room-storage",
  // Empty callbacks cannot spend extra work removing a nonexistent attachment.
  work: { ratio: 1 },
  owns: ["src/rooms/actor.ts#makeActor", "src/rooms/broker.ts"],
  law: {
    statement:
      "For every uncreated room, only Create can write state or alarms. A claimed host remains attached through a registry removal and wake until ordered close, and an unchanged alarm is not rewritten.",
    authority:
      "README.md GameRoom; test/actor.test.ts ordered callback and alarm contracts.",
    limits:
      "One missing row or one host, immediate callbacks and one queued command. Counts writes, not reads or transactions.",
  },
  histories: { enumerated: firstEvents, states: firstEvents },
  reached: (_, trace) => {
    const value = trace[0]?.value;

    if (
      !Schema.is(
        Schema.Struct({
          calls: Schema.Array(Schema.String),
          rows: Schema.Int,
          attached: Schema.Boolean,
        })
      )(value)
    ) {
      return [];
    }

    const [first] = value.calls;

    if (value.rows === 0) {
      if (first === "Unknown room") {
        return ["join"];
      }

      if (first === "peer:close:4003:Admission denied") {
        return ["ticket"];
      }

      return first === undefined ? ["alarm"] : [];
    }

    return value.attached && first?.startsWith("host:queued:") === true
      ? ["queued host"]
      : [];
  },
  model: (operation) => {
    const writes = { put: 0, deleteAll: 0, setAlarm: 0, deleteAlarm: 0 };

    if (operation === "queued host") {
      return {
        writes: { ...writes, put: 6, setAlarm: 2 },
        calls: ["host:queued:OK:2"],
        attached: true,
        rows: 2,
        alarm: idleMs,
      };
    }

    const calls = {
      join: ["Unknown room"],
      alarm: [],
      ticket: ["peer:close:4003:Admission denied"],
    };

    return {
      writes,
      calls: calls[operation],
      attached: false,
      rows: 0,
      alarm: null,
    };
  },
  driver: async (operation, observe) => {
    await runObserved(
      observe,
      Effect.gen(function* firstCallback() {
        const { actor, db, code, open, waiting, remove, drain, send, wake } =
          yield* uncreated;

        const replies: (GrantData | string)[] = [];
        let attached = false;

        const actions = {
          join: Effect.gen(function* joinUncreated() {
            replies.push(
              yield* actor().admit(
                code,
                Admission.cases.Join.make({ name: "Ada" })
              )
            );
          }),
          alarm: actor().alarm(),
          ticket: Effect.gen(function* ticketUncreated() {
            const peer = waiting("peer");
            yield* actor().webSocketMessage(
              peer,
              yield* Schema.encodeEffect(admitJson)(
                Admit.make({ ticket: "unknown" })
              )
            );
            attached = peer.deserializeAttachment() !== null;
          }),
          "queued host": Effect.gen(function* queuedHost() {
            const { peer } = yield* open("host", create);
            drain();
            yield* wake;
            remove(peer);
            yield* actor().alarm();
            yield* actor().alarm();
            const room = db.room();
            attached =
              room.seats[0]?.socket !== null &&
              room.seats[0]?.socket === peer.deserializeAttachment();
            yield* send(
              peer,
              Command.cases.SetTheme.make({
                campaign: room.game.campaign,
                id: "queued",
                theme: "01",
              })
            );
          }),
        };

        yield* actions[operation];

        observe("writes", {
          writes: db.writes(),
          calls: [...drain(), ...replies],
          attached,
          rows: db.size(),
          alarm: db.wake(),
        });
      }).pipe(Effect.provide(TestClock.layer()))
    );
  },
  check: (_, trace, expected) =>
    differs("writes", storageLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "write a phantom lobby",
      history: { enumerated: 0 },
      law: storageLaw,
      corrupt: () => [
        {
          checkpoint: "writes",
          value: {
            writes: { put: 1, deleteAll: 0, setAlarm: 0, deleteAlarm: 0 },
            calls: ["Unknown room"],
            attached: false,
            rows: 0,
            alarm: null,
          },
        },
      ],
    },
  ],
});

const schedule = fc.record({
  direct: fc.boolean(),
  name: fc.constantFrom("Ada", "Maß", "José"),
  theme: fc.constantFrom("01", "40"),
  handoff: fc.constantFrom("replace", "close", "restart"),
  queued: fc.boolean(),
  rollback: fc.boolean(),
  depart: fc.boolean(),
  wake: fc.constantFrom(0, 2999, 3000, 3001, 92_999, 93_000, 93_001),
});

type Schedule = typeof schedule extends fc.Arbitrary<infer H> ? H : never;

const actorLaw = "committed boards";

// The first rack has no reveal and runs for 90s after a three-second countdown.
// Store only changes visible on a board; socket replacement by itself is silent.
const activationModel = (plan: Schedule) => {
  let revision = 1;
  let phase = "Lobby";
  let theme = "-";
  let online = "";
  let alarm = idleMs;
  let rows = 1;

  const board = (peer: string) =>
    `${peer}:${phase}:${revision}:${theme}:${online}`;

  const checkpoint = (...calls: string[]) => ({
    calls: calls.toSorted(),
    phase,
    revision,
    theme,
    online,
    alarm,
    rows,
  });

  const trace = [checkpoint(board("host"))];
  online = "on";
  revision += 1;
  trace.push(
    checkpoint(board("host"), board("phone")),
    checkpoint("reuse:close:4003:Admission denied", "reuse:detached")
  );

  if (plan.rollback) {
    trace.push(checkpoint("rollback"));
  }

  ({ theme } = plan);
  revision += 1;
  rows += 1;
  const original = `host:theme:OK:${revision}`;
  trace.push(checkpoint(original, board("host"), board("phone")), checkpoint());

  if (plan.handoff === "replace") {
    const closed = plan.queued ? [] : ["phone:close:4001:Replaced"];
    trace.push(checkpoint(...closed, board("next")));
  } else {
    online = "off";
    revision += 1;
    trace.push(checkpoint(board("host")));
    online = "on";
    revision += 1;
    trace.push(checkpoint(board("host"), board("next")));
  }

  trace.push(
    checkpoint(original),
    checkpoint(`host:theme:Conflict:${revision}`)
  );
  phase = "Countdown";
  revision += 1;
  rows += 1;
  alarm = 3000;
  trace.push(
    checkpoint(`host:start:OK:${revision}`, board("host"), board("next"))
  );

  if (plan.wake >= 3000) {
    phase = plan.wake >= 93_000 ? "Final" : "Playing";
    alarm = phase === "Final" ? idleMs : 93_000;
    revision += 1;

    if (plan.direct && phase === "Final") {
      rows += 1;
      alarm = idleMs + plan.wake;
      trace.push(
        checkpoint(
          `next:deadline:Wrong role:${revision}`,
          board("host"),
          board("next")
        )
      );
    } else {
      trace.push(checkpoint(board("host"), board("next")));
    }
  } else {
    trace.push(checkpoint());
  }

  if (plan.depart) {
    if (phase === "Final") {
      alarm = idleMs + plan.wake;
    }

    online = "off";
    revision += 1;
    rows += 1;
    trace.push(
      checkpoint(
        `next:leave:Left:${revision}`,
        "next:close:4001:Replaced",
        board("host")
      )
    );
  }

  if (plan.wake < 93_000) {
    phase = "Final";
    alarm = idleMs;

    if (plan.depart) {
      alarm += plan.wake;
    }

    revision += 1;
    const phones = plan.depart ? [] : [board("next")];
    trace.push(checkpoint(board("host"), ...phones));
  }

  phase = "Lobby";
  revision += 1;
  rows += 1;
  alarm = idleMs + Math.max(93_000, plan.wake);
  online = plan.depart ? "" : "on";
  const players = plan.depart ? [] : [board("next")];
  trace.push(
    checkpoint(`host:again:OK:${revision}`, board("host"), ...players)
  );

  return trace;
};

const driveActivation = Effect.fnUntraced(function* driveActivation(
  plan: Schedule,
  observe: Observe
) {
  const table = yield* fixture;
  const { db, campaign, host, open, connect, drain, actor, send } = table;

  const check = (label: string, extra: string[] = []) => {
    const { game, revision } = db.room();
    observe(label, {
      calls: [...drain(), ...extra].toSorted(),
      revision,
      phase: game.phase,
      online: game.players.map((p) => (p.online ? "on" : "off")).join(","),
      theme: game.theme ?? "-",
      alarm: db.wake(),
      rows: db.size(),
    });
  };

  check("create");

  const phone = yield* open(
    "phone",
    Admission.cases.Join.make({ name: plan.name })
  );

  check("join");
  const reuse = yield* connect("reuse", phone.grant);
  check("reuse", [
    reuse.deserializeAttachment() === null
      ? "reuse:detached"
      : "reuse:attached",
  ]);

  const change = Command.cases.SetTheme.make({
    campaign,
    id: "theme",
    theme: plan.theme,
  });

  let display = host.peer;

  if (plan.rollback) {
    db.fail();
    const exit = yield* Effect.exit(send(display, change));
    check("abort", Exit.isFailure(exit) ? ["rollback"] : []);
  }

  yield* send(display, change);
  check("retry");

  if (plan.queued) {
    table.remove(phone.peer);
  }

  yield* actor().alarm();
  check("refresh before ordered close");

  if (plan.handoff === "close") {
    table.remove(phone.peer);
    yield* actor().webSocketClose(phone.peer);
    check("ordered close");
  }

  if (plan.handoff === "restart") {
    yield* table.restart;
    const resumed = yield* open("host", host.resume);
    display = resumed.peer;
    check("restart");
  }

  const next = yield* open("next", phone.resume);
  check("transfer");
  yield* send(display, change);
  check("replay");
  yield* send(display, { ...change, theme: "classic" });
  check("conflict");
  yield* send(
    display,
    Command.cases.StartCampaign.make({ campaign, id: "start" })
  );
  check("start");
  yield* TestClock.setTime(plan.wake);

  if (plan.direct && plan.wake >= 93_000) {
    yield* send(
      next.peer,
      Command.cases.SetTheme.make({
        campaign,
        id: "deadline",
        theme: plan.theme,
      })
    );
    check("command at end");
  } else {
    yield* actor().alarm();
    check("wake");
  }

  if (plan.depart) {
    // An outstanding replacement ticket must not survive resignation.
    yield* table.admit(next.resume);
    yield* send(next.peer, Command.cases.Leave.make({ campaign, id: "leave" }));
    check("depart");
  }

  if (plan.wake < 93_000) {
    yield* TestClock.setTime(93_000);
    yield* actor().alarm();
    check("end");
  }

  yield* send(display, Command.cases.PlayAgain.make({ campaign, id: "again" }));
  check("reset");
});

oracleProperty({
  id: "room-activation",
  owns: [
    "src/rooms/actor.ts#makeActor",
    "src/rooms/actor.ts#initialize",
    "src/rooms/actor.ts#apply",
    "src/rooms/actor.ts#push",
    "src/rooms/actor.ts#socketId",
    "src/rooms/actor.ts#isOpen",
    "src/rooms/actor.ts#rejected",
    "src/rooms/actor.ts#admission",
    "src/rooms/actor.ts#first",
    "src/rooms/actor.ts#input",
    "src/rooms/actor.ts#answered",
    "src/rooms/actor.ts#encode",
    "src/rooms/actor.ts#cryptoLayer",
    "src/rooms/actor.ts#refresh",
    "src/rooms/actor.ts#webSocketClose",
    // IngressFull's base initializer is a module-level mutation site.
    "src/rooms/play.ts",
    "src/rooms/broker.ts",
  ],
  law: {
    statement:
      "For every serialized actor history the committed roster, revisions, alarm and private/public deliveries survive rollback, transfer, ordered close and restart.",
    authority:
      "README.md GameRoom; test/actor.test.ts: failed commit, queued frames, theme, restart and replay roster; core level 1 rules.",
    limits:
      "Two peers plus replacements, no scoring, through the first campaign reset. No live upgrade.",
  },
  histories: {
    arbitrary: schedule,
    fixedSeeds: [42],
    runs: 25,
    // Each history awaits WebCrypto and actor storage; cap the fixed bases
    // to keep per-mutant campaigns within the gap runner budget.
    bases: 1,
    states: [
      "replace",
      "close",
      "restart",
      "rollback",
      "countdown",
      "playing",
      "final",
      "depart",
      "command at end",
    ],
    measured: ["queued"],
    constructed: [
      {
        name: "rollback and replace",
        enters: ["replace", "rollback", "countdown"],
        build: (p): Schedule => ({
          ...p,
          rollback: true,
          handoff: "replace",
          wake: 2999,
          queued: false,
        }),
      },
      {
        name: "queued close",
        enters: ["close", "playing", "depart"],
        build: (p): Schedule => ({
          ...p,
          handoff: "close",
          queued: true,
          wake: 3000,
          depart: true,
        }),
      },
      {
        name: "cold replay",
        enters: ["restart", "final"],
        build: (p): Schedule => ({
          ...p,
          handoff: "restart",
          wake: 93_000,
          direct: false,
        }),
      },
      {
        name: "command at end",
        enters: ["command at end", "final"],
        build: (p): Schedule => ({ ...p, wake: 93_000, direct: true }),
      },
    ],
  },
  reached: (p, trace) => {
    const steps = new Set(trace.map(({ checkpoint }) => checkpoint));
    const states: string[] = [];

    if (steps.has("transfer")) {
      const replacement = steps.has("restart") ? "restart" : "replace";
      states.push(steps.has("ordered close") ? "close" : replacement);
    }

    for (const { checkpoint, value } of trace) {
      if (
        (checkpoint === "wake" || checkpoint === "command at end") &&
        Predicate.isObject(value) &&
        "phase" in value &&
        Schema.is(Schema.String)(value["phase"])
      ) {
        states.push(value["phase"].toLowerCase());
      }
    }

    if (steps.has("abort")) {
      states.push("rollback");
    }

    if (steps.has("depart")) {
      states.push("depart");
    }

    if (steps.has("command at end")) {
      states.push("command at end");
    }

    if (p.queued && steps.has("refresh before ordered close")) {
      states.push("queued");
    }

    return states;
  },
  model: activationModel,
  driver: async (plan, observe) => {
    await runObserved(
      observe,
      driveActivation(plan, observe).pipe(Effect.provide(TestClock.layer()))
    );
  },
  check: (_, trace, expected) => compare(actorLaw, trace, expected),
  calibrations: [
    {
      name: "broadcast the aborted turn",
      law: actorLaw,
      history: { constructed: "rollback and replace" },
      corrupt: (trace) =>
        trace.with(3, { checkpoint: "abort", value: trace[4]?.value }),
    },
  ],
});

// A close ends delivery. Either a denial or a final Expired board followed by
// normal close is admissible for the late sender; no second terminal event is.
const terminalLaw = "terminal close";

const expiry = fc.record({
  theme: fc.constantFrom("01", "40"),
  delta: fc.integer({ min: -1, max: 1000 }),
  command: fc.boolean(),
  admission: fc.constantFrom("none", "resume", "create", "join"),
});

oracleProperty({
  id: "room-terminal",
  owns: ["src/rooms/actor.ts#makeActor"],
  law: {
    statement:
      "For every wake or message at idle expiry, clear the row and alarm and end each peer's delivery exactly once, with no send after close.",
    authority:
      "README.md GameRoom ordered socket lifetime; RFC 6455 §5.5.1 (no data frames after Close), applied at the makeActor peer boundary.",
    limits:
      "Counts calls on the actor's peer, not raw wire frames. No promise about which terminal code a late sender sees.",
  },
  histories: {
    arbitrary: expiry,
    runs: 25,
    // Each history awaits WebCrypto and actor storage; cap the fixed bases
    // to keep per-mutant campaigns within the gap runner budget.
    bases: 1,
    fixedSeeds: [42],
    states: [
      "late input",
      "expiry alarm",
      "still live",
      "expired admission",
      "reclaim",
      "second peer",
    ],
    measured: ["exact deadline"],
    constructed: [
      {
        name: "late input",
        enters: ["late input"],
        build: (base) => ({
          ...base,
          delta: 0,
          command: true,
          admission: "none" as const,
        }),
      },
      {
        name: "expiry alarm",
        enters: ["expiry alarm"],
        build: (base) => ({
          ...base,
          delta: 0,
          command: false,
          admission: "none" as const,
        }),
      },
      {
        name: "still live",
        enters: ["still live"],
        build: (base) => ({
          ...base,
          delta: -1,
          command: true,
          admission: "none" as const,
        }),
      },
      {
        name: "second peer",
        enters: ["second peer", "late input"],
        build: (base) => ({
          ...base,
          delta: 0,
          command: true,
          admission: "join" as const,
        }),
      },
      {
        name: "expired admission",
        enters: ["expired admission"],
        build: (base) => ({
          ...base,
          delta: 0,
          command: false,
          admission: "resume" as const,
        }),
      },
      {
        name: "reclaim",
        enters: ["reclaim"],
        build: (base) => ({
          ...base,
          delta: 0,
          command: false,
          admission: "create" as const,
        }),
      },
    ],
  },
  reached: ({ delta, command }, trace) => {
    const value = trace[0]?.value;

    if (
      !Schema.is(
        Schema.Struct({
          calls: Schema.Array(Schema.String),
          rows: Schema.Int,
          replies: Schema.optional(Schema.Array(Schema.String)),
        })
      )(value)
    ) {
      return [];
    }

    const states = [];

    if (value.replies?.includes("grant") === true) {
      states.push("reclaim");
    } else if (value.replies?.includes("Unknown room") === true) {
      states.push("expired admission");
    } else if (value.rows === 0) {
      states.push(command ? "late input" : "expiry alarm");
    } else {
      states.push("still live");
    }

    if (value.calls.some((c) => c.startsWith("phone:"))) {
      states.push("second peer");
    }

    if (delta === 0) {
      states.push("exact deadline");
    }

    return states;
  },
  model: ({ delta, command, admission, theme }) => {
    if (delta >= 0) {
      const revision = admission === "join" ? 3 : 2;

      const expired = (label: string) => [
        `${label}:Expired:${revision}:-:`,
        `${label}:close:1000:Expired`,
      ];

      const others = admission === "join" ? expired("phone") : [];

      const normal = {
        rows: 0,
        alarm: null,
        calls: [...expired("host"), ...others],
      };

      if (admission === "create") {
        return [
          {
            rows: 1,
            alarm: idleMs + delta + 60_000,
            calls: ["host:close:4001:Replaced"],
            replies: ["grant"],
          },
        ];
      }

      if (admission === "resume") {
        return [{ ...normal, replies: ["Unknown room", "Unknown room"] }];
      }

      return command
        ? [
            normal,
            {
              rows: 0,
              alarm: null,
              calls: ["host:close:4003:Admission denied", ...others],
            },
          ]
        : [normal];
    }

    return command
      ? [
          {
            rows: 2,
            alarm: 2 * idleMs + delta,
            calls: ["host:late:OK:2", `host:Lobby:2:${theme}:`],
          },
        ]
      : [{ rows: 1, alarm: idleMs, calls: [] }];
  },
  driver: async ({ delta, command, admission, theme }, observe) => {
    await runObserved(
      observe,
      Effect.gen(function* expire() {
        const { host, campaign, send, db, drain, actor, code, admit, open } =
          yield* fixture;

        if (admission === "join" && delta >= 0) {
          yield* open("phone", Admission.cases.Join.make({ name: "Ada" }));
        }

        if (admission === "create" && delta >= 0) {
          // A stale receipt must leave with the old room before reuse.
          yield* send(
            host.peer,
            Command.cases.SetTheme.make({ campaign, id: "old", theme })
          );
        }

        drain();
        yield* TestClock.setTime(idleMs + delta);

        const replies: (GrantData | string)[] = [];

        if (delta >= 0 && admission === "create") {
          yield* admit(create);
          replies.push("grant");
        } else if (delta >= 0 && admission === "resume") {
          // First request reconciles expiry. The retry sees no durable row.
          replies.push(
            yield* actor().admit(code, host.resume),
            yield* actor().admit(code, host.resume)
          );
        } else if (command) {
          yield* send(
            host.peer,
            Command.cases.SetTheme.make({ campaign, id: "late", theme })
          );
        } else {
          yield* actor().alarm();
        }

        // Only order within a peer is significant, including sends after close.
        const terminal = {
          rows: db.size(),
          alarm: db.wake(),
          calls: drain().toSorted(
            (a, b) =>
              Number(a.startsWith("phone:")) - Number(b.startsWith("phone:"))
          ),
        };

        observe(
          "terminal",
          replies.length ? { ...terminal, replies } : terminal
        );
      }).pipe(Effect.provide(TestClock.layer()))
    );
  },
  check: (_, trace, allowed) => {
    const count = differs("terminal", terminalLaw, trace.length, 1);

    if (count) {
      return count;
    }

    if (
      allowed.some(
        (value) => !differs("terminal", terminalLaw, trace[0]?.value, value)
      )
    ) {
      return pass;
    }

    return (
      differs("terminal", terminalLaw, trace[0]?.value, allowed[0]) ?? pass
    );
  },
  calibrations: [
    {
      name: "double termination",
      law: terminalLaw,
      history: { constructed: "expiry alarm" },
      corrupt: () => [
        {
          checkpoint: "terminal",
          value: {
            rows: 0,
            alarm: null,
            calls: [
              "host:Expired:2:-:",
              "host:close:1000:Expired",
              "host:close:1000:Expired",
            ],
          },
        },
      ],
    },
  ],
});

// Reclaim must roll back with the new host. Expiry instead clears the room
// and alarm atomically before workerd allows a whole-store delete.
const cleanupLaw = "atomic room retirement";

const retirements = fc.record({
  receipts: fc.integer({ min: 0, max: 300 }),
  reclaim: fc.boolean(),
  rollback: fc.boolean(),
  code: fc.constantFrom("ABCD", "ZYXW"),
});

type Retirement = typeof retirements extends fc.Arbitrary<infer H> ? H : never;

const retirementEdges = {
  expiry: { reclaim: false, rollback: false, receipts: 1 },
  empty: { reclaim: true, rollback: false, receipts: 0 },
  full: { reclaim: true, rollback: false, receipts: 128 },
  remainder: { reclaim: true, rollback: false, receipts: 257 },
  rollback: { reclaim: true, rollback: true, receipts: 129 },
  interrupted: { reclaim: false, rollback: true, receipts: 2 },
};

oracleProperty({
  id: "room-retirement",
  owns: ["src/rooms/actor.ts#makeActor", "src/rooms/actor.ts#clearReceipts"],
  law: {
    statement:
      "Only a live room can upgrade. On expiry remove the room and alarm atomically before deleting all storage. Reclaim instead clears receipt pages with the new host, so a rollback preserves every old row.",
    authority:
      "README.md GameRoom; test/actor.test.ts rollback and expiry; Cloudflare Durable Object storage transaction API.",
    limits:
      "One claimed host, up to 300 prior receipts. Storage operations at the DO boundary, not SQLite itself.",
  },
  histories: {
    arbitrary: retirements,
    runs: 25,
    fixedSeeds: [42],
    states: Object.keys(retirementEdges),
    constructed: Object.entries(retirementEdges).map(([name, patch]) => ({
      name,
      enters: [name],
      build: (base: Retirement) => ({ ...base, ...patch }),
    })),
  },
  reached: (p, trace) => {
    const value = trace[0]?.value;

    if (
      !Schema.is(
        Schema.Struct({
          cleanup: Schema.Array(Schema.String),
          failed: Schema.Boolean,
        })
      )(value)
    ) {
      return [];
    }

    const listed = value.cleanup.some((entry) => entry.includes(":list:"));

    if (value.failed) {
      return [listed ? "rollback" : "interrupted"];
    }

    if (!listed) {
      return value.cleanup.includes("outside:deleteAll") ? ["expiry"] : [];
    }

    if (p.receipts === 0) {
      return ["empty"];
    }

    return p.receipts % 128 === 0 ? ["full"] : ["remainder"];
  },
  model: ({ code, reclaim, rollback, receipts }) => {
    const cleanup: string[] = [];

    if (reclaim) {
      // Exactly full pages need a final read to establish exhaustion.
      const pages = Math.floor(receipts / 128) + 1;

      for (let page = 0; page < pages; page += 1) {
        const count = page === pages - 1 ? receipts % 128 : 128;
        cleanup.push(`transaction:list:receipt/:${count}`);

        if (count > 0) {
          cleanup.push(`transaction:delete:${count}`);
        }
      }
    } else {
      cleanup.push("transaction:deleteAlarm", "transaction:delete:room");

      if (!rollback) {
        cleanup.push("outside:deleteAll");
      }
    }

    const replaced = reclaim && !rollback;
    const alarm = replaced ? idleMs + 60_000 : null;

    return {
      cleanup,
      failed: rollback,
      rows: rollback ? receipts + 1 : Number(reclaim),
      eligible: [false, true, false, replaced],
      grant: replaced ? code : null,
      alarm: rollback ? idleMs : alarm,
    };
  },
  driver: async ({ code, reclaim, rollback, receipts }, observe) => {
    await runObserved(
      observe,
      Effect.gen(function* retirement() {
        const { db, actor, open } = yield* uncreated;
        const eligible = [yield* actor().canUpgrade];
        yield* open("host", create);
        eligible.push(yield* actor().canUpgrade);
        db.seedReceipts(receipts);
        yield* TestClock.setTime(idleMs);
        eligible.push(yield* actor().canUpgrade);

        if (rollback) {
          db.fail();
        }

        const exit = yield* Effect.exit(
          reclaim ? actor().admit(code, create) : actor().alarm()
        );

        eligible.push(yield* actor().canUpgrade);
        observe("retired", {
          cleanup: db.cleanup,
          failed: Exit.isFailure(exit),
          rows: db.size(),
          eligible,
          grant:
            Exit.isSuccess(exit) && Schema.is(Grant)(exit.value)
              ? exit.value.code
              : null,
          alarm: db.wake(),
        });
      }).pipe(Effect.provide(TestClock.layer()))
    );
  },
  check: (_, trace, expected) =>
    differs("retired", cleanupLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "delete receipts before rollback",
      law: cleanupLaw,
      history: { constructed: "rollback" },
      corrupt: (trace) =>
        trace.map(({ checkpoint, value }) => ({
          checkpoint,
          value: Predicate.isObject(value) ? { ...value, rows: 1 } : value,
        })),
    },
  ],
});

// Admission and frame failures must not create another credential, journal
// entry or alarm. Exercise the thirteenth new id at the socket as well as play.
const faults = [
  "empty credential",
  "reserved code",
  "malformed admission",
  "stale command",
  "playing",
  "invalid code",
  "unknown",
  "version",
  "binary",
  "array buffer",
  "closing sender",
  "oversize",
  "exact size",
  "malformed",
  "burst",
  "leave",
  "queued leave",
  "registry leave",
  "stale leave",
] as const;

const ingressLaw = "isolated refusal";

const ingress = fc.record({
  fault: fc.constantFrom(...faults),
  name: fc.constantFrom("Ada", "Bo", "Maß"),
  extra: fc.nat(15),
});

type Frame = typeof ingress extends fc.Arbitrary<infer H> ? H : never;

oracleProperty({
  id: "room-ingress",
  owns: ["src/rooms/actor.ts#makeActor", "src/rooms/play.ts#play"],
  law: {
    statement:
      "For every refused admission or malformed frame only the requester is denied. Excess new commands close with 1013, and lobby Leave releases the name.",
    authority:
      "test/actor.test.ts malformed command frames, lobby Leave and throttle; README.md GameRoom admission.",
    limits:
      "One phone and one host. Invalid envelopes, stale credentials and quota at a single clock instant; no network upgrade or byte fragmentation.",
  },
  histories: {
    arbitrary: ingress,
    fixedSeeds: [42],
    runs: 25,
    // Each history awaits WebCrypto and actor storage; cap the fixed bases
    // to keep per-mutant campaigns within the gap runner budget.
    bases: 1,
    states: faults,
    measured: ["long frame"],
    constructed: faults.map((fault) => ({
      name: fault,
      enters: [fault],
      build: (p: Frame) => ({ ...p, fault }),
    })),
  },
  reached: (p, trace) => {
    const value = trace[0]?.value;

    if (
      !Schema.is(Schema.Struct({ calls: Schema.Array(Schema.String) }))(value)
    ) {
      return [];
    }

    const outcomes = {
      "empty credential": "Invalid input",
      "reserved code": "Invalid input",
      "malformed admission": "waiting:close:4003:Invalid ticket",
      "stale command": "phone:close:4003:Admission denied",
      playing: "pending:close:4003:Admission denied",
      "invalid code": "Invalid input",
      unknown: "Expired",
      version: "phone:close:1008:Invalid command",
      "closing sender": "host:Lobby:3:-:",
      "array buffer": "phone:close:1009:Expected a short text frame",
      binary: "phone:close:1009:Expected a short text frame",
      oversize: "phone:close:1009:Expected a short text frame",
      "exact size": "phone:close:1008:Invalid command",
      malformed: "phone:close:1008:Invalid command",
      burst: "phone:close:1013:Too many commands",
      leave: "phone:close:4001:Replaced",
      "queued leave": "phone:left:Left:3",
      "registry leave": "phone:left:Left:3",
      "stale leave": "phone:left:Round closed:2",
    };

    if (!value.calls.includes(outcomes[p.fault])) {
      return [];
    }

    return p.extra > 0 && p.fault === "oversize"
      ? [p.fault, "long frame"]
      : [p.fault];
  },
  model: (p) => {
    const baseline = {
      alarm: idleMs,
      rows: 1,
      revision: 2,
      players: [p.name],
      calls: [],
    };

    const leaveResult = (withClose: boolean) => ({
      ...baseline,
      rows: 2,
      players: [],
      revision: 3,
      calls: withClose
        ? [
            "phone:left:Left:3",
            "host:Lobby:3:-:",
            "phone:close:4001:Replaced",
            "Expired",
          ]
        : ["phone:left:Left:3", "host:Lobby:3:-:", "Expired"],
    });

    const expected = {
      "reserved code": () => ({ ...baseline, calls: ["Invalid input"] }),
      "empty credential": () => ({ ...baseline, calls: ["Invalid input"] }),
      "invalid code": () => ({ ...baseline, calls: ["Invalid input"] }),
      "malformed admission": () => ({
        ...baseline,
        calls: ["waiting:close:4003:Invalid ticket"],
      }),
      "stale command": () => ({
        ...baseline,
        calls: ["phone:close:4003:Admission denied"],
      }),
      playing: () => ({
        ...baseline,
        revision: 3,
        rows: 2,
        alarm: 3000,
        calls: [
          "pending:close:4003:Admission denied",
          "Already playing",
          "Already playing",
          "detached",
        ],
      }),
      unknown: () => ({ ...baseline, calls: ["Expired"] }),
      burst: () => ({
        ...baseline,
        rows: 13,
        calls: [
          ...Array.from(
            { length: 12 },
            (_, i) => `phone:${i}:${i < 10 ? "Wrong role" : "Slow down"}:2`
          ),
          "phone:close:1013:Too many commands",
        ],
      }),
      "stale leave": () => ({
        ...baseline,
        rows: 2,
        calls: ["phone:left:Round closed:2"],
      }),
      "registry leave": () => leaveResult(false),
      "queued leave": () => leaveResult(false),
      leave: () => leaveResult(true),
      "closing sender": () => ({
        ...baseline,
        revision: 3,
        players: [],
        rows: 2,
        calls: ["host:Lobby:3:-:"],
      }),
      "array buffer": () => ({
        ...baseline,
        calls: ["phone:close:1009:Expected a short text frame"],
      }),
      binary: () => ({
        ...baseline,
        calls: ["phone:close:1009:Expected a short text frame"],
      }),
      oversize: () => ({
        ...baseline,
        calls: ["phone:close:1009:Expected a short text frame"],
      }),
      "exact size": () => ({
        ...baseline,
        calls: ["phone:close:1008:Invalid command"],
      }),
      malformed: () => ({
        ...baseline,
        calls: ["phone:close:1008:Invalid command"],
      }),
      version: () => ({
        ...baseline,
        calls: ["phone:close:1008:Invalid command"],
      }),
    };

    return expected[p.fault]();
  },
  driver: async (p, observe) => {
    await runObserved(
      observe,
      Effect.gen(function* handleFrame() {
        const table = yield* fixture;

        const {
          actor,
          db,
          open,
          send,
          drain,
          campaign,
          code,
          waiting,
          boot,
          host,
          admit,
          connect,
        } = table;

        // An activation can see a different registry at the first callback than at boot.
        const bound = p.fault === "registry leave" ? yield* boot() : actor();

        const phone = yield* open(
          "phone",
          Admission.cases.Join.make({ name: p.name })
        );

        drain();
        const replies: string[] = [];

        const remember = (value: GrantData | string) => {
          replies.push(Schema.is(Schema.String)(value) ? value : "grant");
        };

        const rawFrame = (payload: string | ArrayBuffer | Uint8Array) =>
          actor().webSocketMessage(phone.peer, payload);

        const actions = {
          "empty credential": () =>
            actor()
              .admit(code, { ...phone.resume, credential: "" })
              .pipe(Effect.map(remember)),
          "reserved code": () =>
            actor().admit("PING", phone.resume).pipe(Effect.map(remember)),
          "malformed admission": () =>
            Effect.gen(function* malformedAdmission() {
              const peer = waiting("waiting");
              yield* actor().webSocketError(peer);
              yield* actor().webSocketMessage(peer, "{");
              yield* actor().webSocketClose(peer);
            }),
          "stale command": () =>
            Effect.gen(function* staleCommand() {
              yield* open("replacement", phone.resume);
              drain();
              yield* send(
                phone.peer,
                Command.cases.Leave.make({ campaign, id: "late" })
              );
            }),
          playing: () =>
            Effect.gen(function* playingFault() {
              const join = Admission.cases.Join.make({
                name: `Guest${p.extra}`,
              });

              const pendingGrant = yield* admit(join);
              yield* send(
                host.peer,
                Command.cases.StartCampaign.make({ campaign, id: "start" })
              );
              drain();
              remember(yield* actor().admit(code, join));
              remember(
                yield* actor().admit(
                  code,
                  Admission.cases.Resume.make({
                    credential: pendingGrant.credential,
                  })
                )
              );
              const rejected = yield* connect("pending", pendingGrant);
              replies.push(
                rejected.deserializeAttachment() === null
                  ? "detached"
                  : "attached"
              );
            }),
          "invalid code": () =>
            actor().admit("foreign", phone.resume).pipe(Effect.map(remember)),
          unknown: () =>
            actor()
              .admit(
                code,
                Admission.cases.Resume.make({ credential: `missing${p.extra}` })
              )
              .pipe(Effect.map(remember)),
          burst: () =>
            Effect.gen(function* burstFault() {
              for (let i = 0; i < 13; i += 1) {
                yield* send(
                  phone.peer,
                  Command.cases.SetTheme.make({
                    campaign,
                    id: String(i),
                    theme: "40",
                  })
                );
              }
            }),
          "stale leave": () =>
            send(
              phone.peer,
              Command.cases.Leave.make({ campaign: "old", id: "left" })
            ),
          "registry leave": () =>
            Effect.gen(function* registryLeave() {
              // The phone appeared after boot and drops out before its queued Leave.
              yield* bound.alarm();
              table.remove(phone.peer);
              const leave = Command.cases.Leave.make({ campaign, id: "left" });
              yield* bound.webSocketMessage(
                phone.peer,
                yield* Schema.encodeEffect(commandJson)(leave)
              );
              remember(yield* bound.admit(code, phone.resume));
            }),
          "queued leave": () =>
            Effect.gen(function* queuedLeave() {
              // Registry removal precedes queued frames. An intervening refresh
              // cannot treat the later Close as if it preceded the Leave.
              table.remove(phone.peer);
              const entered = yield* Deferred.make<true>();
              const release = yield* Deferred.make<true>();
              db.pause(
                Deferred.succeed(entered, true).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.asVoid
                )
              );
              const enqueue = Effect.forkChild({ startImmediately: true });
              const alarm = yield* enqueue(actor().alarm());
              yield* Effect.raceFirst(
                Deferred.await(entered),
                Fiber.join(alarm)
              );
              const refresh = yield* enqueue(actor().alarm());

              const leave = yield* enqueue(
                send(
                  phone.peer,
                  Command.cases.Leave.make({ campaign, id: "left" })
                )
              );

              const close = yield* enqueue(actor().webSocketClose(phone.peer));
              yield* Deferred.succeed(release, true);
              yield* Fiber.joinAll([alarm, refresh, leave, close]);
              remember(yield* actor().admit(code, phone.resume));
            }),
          "closing sender": () =>
            Effect.gen(function* closingSender() {
              phone.peer.setReadyState(2);
              yield* send(
                phone.peer,
                Command.cases.Leave.make({ campaign, id: "left" })
              );
            }),
          leave: () =>
            Effect.gen(function* leaveFault() {
              yield* send(
                phone.peer,
                Command.cases.Leave.make({ campaign, id: "left" })
              );
              remember(yield* actor().admit(code, phone.resume));
            }),
          version: () =>
            rawFrame(
              JSON.stringify({
                ...Command.cases.Leave.make({ campaign, id: "wrong" }),
                version: 2 + p.extra,
              })
            ),
          "exact size": () => rawFrame("{".padEnd(1024)),
          malformed: () => rawFrame("{"),
          binary: () => rawFrame(new Uint8Array([p.extra])),
          "array buffer": () => rawFrame(new Uint8Array([p.extra]).buffer),
          oversize: () => rawFrame(" ".repeat(1025 + p.extra)),
        };

        yield* actions[p.fault]();

        const { revision, game } = db.room();
        observe("ingress", {
          rows: db.size(),
          revision,
          alarm: db.wake(),
          players: game.players.map((x) => x.name),
          calls: [...drain(), ...replies],
        });
      }).pipe(Effect.provide(TestClock.layer()))
    );
  },
  check: (_, trace, expected) =>
    differs("ingress", ingressLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "accept a malformed room code",
      law: ingressLaw,
      history: { constructed: "invalid code" },
      corrupt: (_, p) => [
        {
          checkpoint: "ingress",
          value: {
            alarm: idleMs,
            rows: 1,
            revision: 2,
            players: [p.name],
            calls: ["grant"],
          },
        },
      ],
    },
  ],
});
