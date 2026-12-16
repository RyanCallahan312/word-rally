/**
 * A room grants one-use seats, journals commands once per credential and publishes
 * only committed turns. We check reservations, receipts, alarms and socket calls
 * in src/rooms/seats.ts, src/rooms/play.ts, src/rooms/broker.ts and src/rooms/actor.ts.
 * An uncreated room refuses non-create traffic without writing. A queued
 * host command survives registry removal and an intervening alarm.
 *
 * ```ts
 * reserve(room, join, key, ticket, now) // → Name taken even when the name is pending
 * play(log, room, seat, retry, now, next) // → original receipt even at the rate limit
 * actor.webSocketMessage(peer, frame) // → private receipt, changed board to all
 * actor.fetch // → upgrade /socket, close unadmitted peers after five seconds
 * actor.alarm() // → next deadline or no stored room after expiry
 * actor.webSocketMessage(peer, late) // → terminal close, no further sends to that peer
 * ```
 *
 * Can a phone issue a command after disappearing from the registry? Yes: Rivet
 * removes it before delivering queued frames and the ordered close. A replacement
 * ticket alone cannot evict it; consuming the ticket can. An error notification
 * is not a close. Restarting loses all volatile attachments.
 *
 * For every saved lobby one host and unique rights match the claimed roster.
 * For every lobby history each credential holds at most one current ticket,
 * good for 60 seconds. One host and eight case-folded names fit, including
 * reservations. Every attempt counts toward 40 in ten seconds. The earliest
 * ticket, game transition or 30-minute idle deadline sets the alarm.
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
 * For every upgrade, admission or close cancels its five-second deadline.
 * A timed-out socket closes once and cannot be admitted by a late ticket.
 * A command pipelined behind admission receives its receipt. Interrupting the
 * first board delivery cannot undo the attachment or rearm the deadline.
 * A virtual clock varies the first frame on either side of that deadline.
 *
 * Issue numbers identify seats and tickets. A per-sender ledger predicts receipts.
 * A two-peer script drives real callbacks against rollback storage and a virtual
 * clock. We compare the saved game projection, alarm, deliveries and close calls
 * after each step. Credentials and campaign ids only route requests; random rack
 * contents belong to the deal oracle. The Room codec governs durable rows, not
 * transient hostless empty and expired values that must never be persisted.
 */
import { createHash } from "node:crypto";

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
import {
  ConfigProvider,
  Predicate,
  DateTime,
  Deferred,
  Fiber,
  Effect,
  Exit,
  Option,
  Schema,
} from "effect";
import { Digest } from "effect/crypto";
import { TestClock } from "effect/testing";
import * as fc from "fast-check";

import type * as Actor from "../src/rooms/actor.ts";
import type { RoomStorage } from "../src/rooms/play.ts";
import type { RoomData } from "../src/rooms/seats.ts";
import { loadModule } from "./support/load-module.ts";
import { upgradeFixture } from "./support/upgrade.ts";

// Loading the room codec is part of restoring a seat. A broken initializer
// belongs in the failed-operation trace, before the first storage call.
const loadSeats = await loadModule(import("../src/rooms/seats.ts"));
const loadPlay = await loadModule(import("../src/rooms/play.ts"));
const loadActor = await loadModule(import("../src/rooms/actor.ts"));

type Observe = (checkpoint: string, value: Observation["value"]) => void;

// Defects and codec failures are observations too: the comparison names the
// first missing operation, even when a corrupted row prevents the next call.
const runObserved = async <E>(
  observe: Observe,
  task: Effect.Effect<void, E>
) => {
  try {
    await Effect.runPromise(task);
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

const names = [
  "Ada",
  "ADA",
  "Maß",
  "Mass",
  "A",
  "B",
  "C",
  "D",
  "E",
  "F",
  "G",
  "H",
];

const action = fc.record({
  kind: fc.constantFrom(
    "create",
    "join",
    "resume",
    "attach",
    "wake",
    "disconnect",
    "depart",
    "reset"
  ),
  ref: fc.integer({ min: 0, max: 42 }),
  delay: fc.constantFrom(
    0,
    1,
    9999,
    10_000,
    59_999,
    60_000,
    idleMs - 1,
    idleMs
  ),
});

type Action = typeof action extends fc.Arbitrary<infer H> ? H : never;

const event = (kind: Action["kind"], ref = 0, delay = 0): Action => ({
  kind,
  ref,
  delay,
});

const playerName = (ref: number) => names[ref] ?? `P${ref}`;
const seatsLaw = "one current ticket per seat";

// A credential's issue number stays fixed across resume. The ticket's issue
// number changes even if its expiry does not. Zero denotes the host credential.
const Reservation = Schema.Struct({
  owner: Schema.Int,
  claimed: Schema.Boolean,
  name: Schema.NullOr(Schema.String),
  socket: Schema.NullOr(Schema.Int),
  ticket: Schema.NullOr(Schema.Int),
  until: Schema.Int,
});

const LobbySchema = Schema.Struct({
  now: Schema.Int,
  expires: Schema.Int,
  window: Schema.Int,
  attempts: Schema.Int,
  held: Schema.Array(Reservation),
});

type Lobby = typeof LobbySchema.Type;

const initial: Lobby = {
  now: 0,
  window: 0,
  attempts: 1,
  expires: idleMs,
  held: [
    {
      owner: 0,
      claimed: false,
      name: null,
      ticket: 0,
      until: 60_000,
      socket: null,
    },
  ],
};

const seatStep = (prev: Lobby, op: Action, index: number) => {
  const now = prev.now + op.delay;

  const held = prev.held.flatMap((seat) => {
    if (seat.until > now) {
      return [seat];
    }

    return seat.claimed ? [{ ...seat, ticket: null }] : [];
  });

  const current = { ...prev, now, held };

  if (now >= prev.expires || !held.some((s) => s.owner === 0)) {
    return { state: { ...current, held: [] }, reply: "Expired" };
  }

  if (op.kind === "disconnect") {
    const remaining = held.map((s) =>
      s.socket === op.ref ? { ...s, socket: null } : s
    );

    return { state: { ...current, held: remaining }, reply: "disconnect" };
  }

  if (op.kind === "depart") {
    const remaining = held.filter(
      (s) => s.owner !== op.ref || s.name === null || !s.claimed
    );

    return { state: { ...current, held: remaining }, reply: "depart" };
  }

  if (op.kind === "reset") {
    const remaining = held.some((s) => s.owner === 0 && s.claimed)
      ? held.filter((s) => s.claimed)
      : held;

    return { state: { ...current, held: remaining }, reply: "reset" };
  }

  if (op.kind === "wake") {
    return { state: current, reply: "wake" };
  }

  if (op.kind === "attach") {
    const match = held.find((s) => s.ticket === op.ref);

    if (!match) {
      return { state: current, reply: "denied" };
    }

    const next = held.map((s) =>
      s === match ? { ...s, claimed: true, ticket: null, socket: index } : s
    );

    return {
      state: {
        ...current,
        held: next,
        expires: match.claimed ? prev.expires : now + idleMs,
      },
      reply: "attached",
    };
  }

  const window = now - prev.window >= 10_000 ? now : prev.window;
  const attempts = window === prev.window ? prev.attempts + 1 : 1;
  const charged = { ...current, window, attempts };

  if (attempts > 40) {
    return { state: charged, reply: "Too many attempts" };
  }

  if (op.kind === "create") {
    return { state: charged, reply: "Room exists" };
  }

  const fresh = { ticket: index, until: now + 60_000 };

  if (op.kind === "resume") {
    const seat = held.find((s) => s.owner === op.ref);

    if (!seat) {
      return { state: charged, reply: "Expired" };
    }

    return {
      state: {
        ...charged,
        held: held.map((s) => (s === seat ? { ...s, ...fresh } : s)),
      },
      reply: { player: seat.name },
    };
  }

  const name = playerName(op.ref);

  if (held.some((s) => s.name?.toLowerCase() === name.toLowerCase())) {
    return { state: charged, reply: "Name taken" };
  }

  if (held.length === 9) {
    return { state: charged, reply: "Room full" };
  }

  const added = { name, claimed: false, owner: index, socket: null, ...fresh };

  return {
    state: { ...charged, held: [...held, added] },
    reply: { player: name },
  };
};

const lobbyModel = (ops: Action[]) => {
  let state = initial;
  const trace: unknown[] = [];

  for (const [i, op] of ops.entries()) {
    const next = seatStep(state, op, i + 1);
    ({ state } = next);

    if (!state.held.length) {
      trace.push({ phase: "Expired", seats: 0 });
      break;
    }

    const { held, expires, attempts, window } = state;
    const deadlines = held.filter((s) => s.ticket !== null).map((s) => s.until);
    trace.push({
      reply: next.reply,
      expires,
      attempts,
      window,
      phase: "Lobby",
      valid: true,
      alarm: Math.min(expires, ...deadlines),
      seats: held.map((s) => [
        String(s.owner),
        s.name,
        s.socket,
        s.ticket,
        s.ticket === null ? null : s.until,
        s.claimed,
      ]),
      players: held
        .filter((s) => s.claimed && s.name !== null)
        .map((s) => [s.name, s.socket !== null])
        .toSorted(),
    });
  }

  return trace;
};

const start = DateTime.makeUnsafe(0);
const create = Admission.cases.Create.make({});

const pending = ({ reserve, empty }: Effect.Success<typeof loadSeats>) =>
  reserve(empty("campaign", start), create, "0", "0", start).room;

const requestFor = (op: Action) => {
  switch (op.kind) {
    case "create": {
      return create;
    }

    case "resume": {
      return Admission.cases.Resume.make({ credential: String(op.ref) });
    }

    default: {
      return Admission.cases.Join.make({ name: playerName(op.ref) });
    }
  }
};

const numberOrNull = (s: string | null) => (s === null ? null : Number(s));

const driveSeats = Effect.fnUntraced(function* driveSeats(
  ops: Action[],
  observe: Observe
) {
  const api = yield* loadSeats;
  const { Room, alarmFor, attach, reconcile, reserve } = api;
  let room = pending(api);
  let time = 0;
  const live = new Set<string>();

  for (const [i, op] of ops.entries()) {
    const key = String(i + 1);
    time += op.delay;
    const now = DateTime.makeUnsafe(time);

    if (op.kind === "disconnect") {
      live.delete(String(op.ref));
    }

    room = yield* reconcile(room, now, [...live]);

    if (room.game.phase === "Expired") {
      observe(key, { phase: room.game.phase, seats: room.seats.length });
      break;
    }

    let reply: string | { player: string | null } = "wake";

    if (op.kind === "attach") {
      const attached = attach(room, String(op.ref), key, now);

      if (attached) {
        live.add(key);
        room = attached;
      }

      reply = attached ? "attached" : "denied";
    } else if (op.kind === "disconnect") {
      reply = op.kind;
    } else if (op.kind === "depart") {
      const leaving = room.seats.find(
        (s) => s.credential === String(op.ref) && s.claimed && s.player !== null
      );

      if (leaving) {
        room = api.depart(room, leaving);
      }

      reply = op.kind;
    } else if (op.kind === "reset") {
      if (room.seats.some((s) => s.player === null && s.claimed)) {
        room = api.resetRoster(room);
      }

      reply = op.kind;
    } else if (op.kind !== "wake") {
      const credential = op.kind === "resume" ? String(op.ref) : key;
      ({ room, reply } = reserve(room, requestFor(op), credential, key, now));
    }

    const seats = room.seats.toSorted(
      (a, b) => Number(a.credential) - Number(b.credential)
    );

    observe(key, {
      reply,
      expires: DateTime.toEpochMillis(room.expires),
      attempts: room.attempts,
      window: DateTime.toEpochMillis(room.window),
      phase: room.game.phase,
      valid: Schema.is(Room)(room),
      alarm: alarmFor(room),
      seats: seats.map((s) => [
        s.credential,
        s.player,
        numberOrNull(s.socket),
        numberOrNull(s.ticket?.digest ?? null),
        s.ticket ? DateTime.toEpochMillis(s.ticket.until) : null,
        s.claimed,
      ]),
      players: room.game.players.map((p) => [p.name, p.online]).toSorted(),
    });
  }
});

const inLobby = Schema.is(
  Schema.Struct({
    phase: Schema.Literal("Lobby"),
    reply: Schema.Unknown,
    players: Schema.Array(Schema.Tuple([Schema.String, Schema.Boolean])),
  })
);

const seatEdges = [
  {
    name: "offline roster",
    ops: [
      event("attach"),
      event("join"),
      event("attach", 2),
      event("disconnect", 3),
      event("resume", 2, 60_000),
      event("attach", 5),
      event("join", 2),
      event("reset"),
      event("depart", 2),
      event("join"),
    ],
  },
  {
    name: "forty-first",
    ops: [
      ...Array.from({ length: 40 }, () => event("create")),
      event("join", 0, 9999),
      event("join", 0, 1),
    ],
  },
  {
    name: "ninth player",
    ops: [
      ...Array.from({ length: 9 }, (_, i) => event("join", i + 2)),
      event("join", 2),
      event("attach"),
      event("join", 3, 60_000),
    ],
  },
  {
    name: "folded names",
    ops: [event("join"), event("join", 1), event("join", 2), event("join", 3)],
  },
  {
    name: "ticket replacement",
    ops: [
      event("attach"),
      event("join"),
      event("resume", 2),
      event("attach", 2),
      event("attach", 3),
      event("attach", 3),
    ],
  },
  {
    name: "host deadline",
    ops: [
      event("join"),
      event("attach", 1),
      event("wake", 0, 59_999),
      event("wake", 0, 1),
    ],
  },
  {
    name: "idle deadline",
    ops: [event("attach"), event("wake", 0, idleMs - 1), event("wake", 0, 1)],
  },
  {
    name: "last millisecond",
    ops: [
      event("attach", 0, 59_999),
      event("join"),
      event("attach", 2, 60_000),
    ],
  },
];

oracleProperty({
  id: "room-seats",
  work: { ratio: 1 },
  owns: ["src/rooms/seats.ts"],
  law: {
    statement:
      "For every lobby operation the unexpired host, seat owners, ticket rights, admission budget and earliest wake agree with the ledger.",
    authority:
      "README.md GameRoom; test/rooms.test.ts pending host, admission window, Unicode names and reservations; test/actor.test.ts ticket replacement.",
    limits:
      "Sequential live lobby, valid nickname samples, unique secrets. Only storage-eligible rooms must encode. Whether empty and expired RoomData should have a separate transient type is unspecified.",
  },
  histories: {
    arbitrary: fc.array(action, { maxLength: 50 }),
    fixedSeeds: [42],
    runs: 100,
    states: seatEdges.map((e) => e.name),
    measured: ["resume"],
    constructed: seatEdges.map(({ name, ops }) => ({
      name,
      enters: [name],
      build: (base: Action[]) => [...ops, ...base].slice(0, 50),
    })),
  },
  reached: (ops, trace) => {
    const states = new Set<string>();
    let now = 0;
    let attached = false;
    let replaced = false;

    for (const [i, { value }] of trace.entries()) {
      const op = ops[i];

      if (!op) {
        continue;
      }

      now += op.delay;

      if (!inLobby(value)) {
        if (now === 60_000) {
          states.add("host deadline");
        }

        if (now === idleMs) {
          states.add("idle deadline");
        }

        continue;
      }

      const { reply } = value;

      if (op.kind === "resume") {
        states.add("resume");
        replaced = Schema.is(
          Schema.Struct({ player: Schema.NullOr(Schema.String) })
        )(reply);
      }

      if (reply === "Too many attempts") {
        states.add("forty-first");
      }

      if (reply === "Room full") {
        states.add("ninth player");
      }

      if (
        reply === "Name taken" &&
        ops
          .slice(0, i)
          .some(
            (previous) =>
              previous.kind === "join" &&
              playerName(previous.ref) !== playerName(op.ref) &&
              playerName(previous.ref).toLowerCase() ===
                playerName(op.ref).toLowerCase()
          )
      ) {
        states.add("folded names");
      }

      if (reply === "attached") {
        attached = true;

        if (now === 59_999) {
          states.add("last millisecond");
        }
      }

      if (reply === "denied" && replaced && attached) {
        states.add("ticket replacement");
      }

      if (value.players.some(([, online]) => !online)) {
        states.add("offline roster");
      }
    }

    return [...states];
  },
  model: lobbyModel,
  driver: (ops, observe) => runObserved(observe, driveSeats(ops, observe)),
  check: (_, trace, expected) => compare(seatsLaw, trace, expected),
  calibrations: [
    {
      name: "reuse the consumed ticket",
      law: seatsLaw,
      history: { constructed: "ticket replacement" },
      corrupt: (trace) =>
        trace.with(
          5,
          trace.at(4) ?? { checkpoint: "attach", value: "attached" }
        ),
    },
  ],
});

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
  let writing = false;
  let barrier = Effect.void;

  const storage: RoomStorage = {
    get: (key) => Effect.sync(() => rows.get(key)),
    put: (key, value) =>
      Effect.sync(() => {
        writes.put += 1;
        rows.set(key, value);
      }),
    deleteAll: () =>
      Effect.sync(() => {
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
  driver: (ops, observe) =>
    runObserved(
      observe,
      driveTurns(ops, observe).pipe(Effect.provide(Digest.layerWebCrypto))
    ),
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

// Capture *attempts* at the peer boundary, including calls Rivet would drop
// after a close. Never use the public registry to filter our own observations.
type Handlers = Effect.Success<ReturnType<typeof Actor.makeActor>>;

type Peer = Parameters<Handlers["webSocketMessage"]>[0];

const uncreated = Effect.gen(function* uncreated() {
  const { makeActor } = yield* loadActor;

  const db = database(yield* loadSeats);
  const live = new Set<Peer>();
  const calls: string[] = [];

  // Independent wire proof: a broker and actor using the same wrong prefix
  // must not authenticate one another.
  const secret = createHash("sha256")
    .update("word-rally/admission/v1/fixture")
    .digest("hex");

  const boot = (code = "ABCD") =>
    makeActor(
      code,
      db.storage,
      Effect.sync(() => [...live])
    ).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ RIVET_TOKEN: "fixture" })
        )
      )
    );

  let handlers = yield* boot();

  const waiting = (label: string) => {
    let id: string | null = null;

    const record = (value: string) =>
      calls.push(`${label}:${db.writing() ? "uncommitted:" : ""}${value}`);

    const socket: Peer = {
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
      close: (code) =>
        Effect.sync(() => {
          record(`close:${code}`);
          live.delete(socket);
        }),
    };

    live.add(socket);

    return socket;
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
    const reply = yield* handlers.admit(secret, request);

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
    secret,
    waiting,
    boot,
    connect,
    open,
    admit,
    send,
    restart,
    remove: (peer: Peer) => live.delete(peer),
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

      if (first === "peer:close:4003") {
        return ["ticket"];
      }

      return first === undefined ? ["alarm"] : [];
    }

    return value.attached && first?.startsWith("host:queued:")
      ? ["queued host"]
      : [];
  },
  model: (operation) => {
    const writes = { put: 0, deleteAll: 0, setAlarm: 0, deleteAlarm: 0 };

    if (operation === "queued host") {
      return {
        writes: { ...writes, put: 5, setAlarm: 2 },
        calls: ["host:queued:OK:2"],
        attached: true,
        rows: 2,
        alarm: idleMs,
      };
    }

    const calls = {
      join: ["Unknown room"],
      alarm: [],
      ticket: ["peer:close:4003"],
    };

    return {
      writes,
      calls: calls[operation],
      attached: false,
      rows: 0,
      alarm: null,
    };
  },
  driver: (operation, observe) =>
    runObserved(
      observe,
      Effect.gen(function* firstCallback() {
        const { actor, db, secret, open, waiting, remove, drain, send } =
          yield* uncreated;

        const replies = [];
        let attached = false;

        switch (operation) {
          case "join": {
            replies.push(
              yield* actor().admit(
                secret,
                Admission.cases.Join.make({ name: "Ada" })
              )
            );
            break;
          }

          case "alarm": {
            yield* actor().alarm();
            break;
          }

          case "ticket": {
            const peer = waiting("peer");
            yield* actor().webSocketMessage(
              peer,
              yield* Schema.encodeEffect(admitJson)(
                Admit.make({ ticket: "unknown" })
              )
            );
            attached = peer.deserializeAttachment() !== null;
            break;
          }

          default: {
            const { peer } = yield* open("host", create);
            drain();
            remove(peer);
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
            break;
          }
        }

        observe("writes", {
          writes: db.writes(),
          calls: [...drain(), ...replies],
          attached,
          rows: db.size(),
          alarm: db.wake(),
        });
      }).pipe(Effect.provide(TestClock.layer()))
    ),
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
    checkpoint("reuse:close:4003", "reuse:detached")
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
    const closed = plan.queued ? [] : ["phone:close:4001"];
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
        "next:close:4001",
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

  yield* actor().webSocketError();
  check("error before ordered close");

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
    "src/rooms/actor.ts",
    "src/rooms/seats.ts",
    "src/rooms/play.ts",
    "src/rooms/broker.ts",
  ],
  law: {
    statement:
      "For every serialized actor history the committed roster, revisions, alarm and private/public deliveries survive rollback, transfer, ordered close and restart.",
    authority:
      "README.md GameRoom; test/actor.test.ts: failed commit, queued frames, theme, restart and replay roster; core level 1 rules.",
    limits:
      "Two peers plus replacements, no scoring, through the first campaign reset. Error alone is not terminal in Rivet; a missing subsequent close callback is outside the ordered-close protocol. No live upgrade.",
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

    if (p.queued && steps.has("error before ordered close")) {
      states.push("queued");
    }

    return states;
  },
  model: activationModel,
  driver: (plan, observe) =>
    runObserved(
      observe,
      driveActivation(plan, observe).pipe(Effect.provide(TestClock.layer()))
    ),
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
      "Counts calls on the actor's peer, not raw wire frames. Rivet currently filters redundant calls on closed raw sockets. No promise about which terminal code a late sender sees.",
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

    if (value.replies?.includes("grant")) {
      states.push("reclaim");
    } else if (value.replies?.includes("Unknown room")) {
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
        `${label}:close:1000`,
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
            calls: ["host:close:4001"],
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
            { rows: 0, alarm: null, calls: ["host:close:4003", ...others] },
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
  driver: ({ delta, command, admission, theme }, observe) =>
    runObserved(
      observe,
      Effect.gen(function* expire() {
        const { host, campaign, send, db, drain, actor, secret, admit, open } =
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

        const replies = [];

        if (delta >= 0 && admission === "create") {
          yield* admit(create);
          replies.push("grant");
        } else if (delta >= 0 && admission === "resume") {
          // First request reconciles expiry. The retry sees no durable row.
          replies.push(
            yield* actor().admit(secret, host.resume),
            yield* actor().admit(secret, host.resume)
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
    ),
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
            calls: ["host:Expired:2:-:", "host:close:1000", "host:close:1000"],
          },
        },
      ],
    },
  ],
});

// Construct a durable v1 archive independently of reserve. A pending seat can
// have a ticket, a claimed seat a socket, and a revoked seat neither. Vary the
// two endpoints of each identity relation separately from roster membership.
const archive = fc.record({
  mismatched: fc.boolean(),
  host: fc.boolean(),
  claimed: fc.boolean(),
  listed: fc.boolean(),
  count: fc.integer({ min: 0, max: 9 }),
  secret: fc.constantFrom("", "host", "phone"),
  socket: fc.constantFrom(null, "host", "phone"),
  ticket: fc.constantFrom(null, "host", "phone"),
  name: fc.constantFrom("Ada", "Mass", "Maß", "ADA"),
  other: fc.constantFrom("ada", "Bo", "Mass", "Maß"),
  now: fc.nat(),
});

type Archive = typeof archive extends fc.Arbitrary<infer H> ? H : never;

const validArchive = {
  mismatched: false,
  host: true,
  claimed: true,
  listed: true,
  count: 1,
  secret: "phone",
  socket: "phone",
  ticket: "phone",
  name: "Ada",
  other: "Bo",
} as const;

const variants = {
  restored: {},
  hostless: { host: false },
  ambiguous: { other: "ada" },
  collision: { name: "Maß", other: "Mass" },
  stolen: { secret: "host" },
  sharedSocket: { socket: "host" },
  sharedTicket: { ticket: "host" },
  revoked: { secret: "", socket: null, ticket: null },
  revokedSocket: { secret: "", ticket: null },
  revokedTicket: { secret: "", socket: null },
  unlisted: { listed: false },
  wrongPlayer: { mismatched: true },
  phantom: { claimed: false, socket: null },
  pending: { claimed: false, listed: false, socket: null },
  unreserved: { claimed: false, listed: false, socket: null, ticket: null },
  premature: { claimed: false, listed: false },
  capacity: { count: 7 },
  overflow: { count: 8 },
} satisfies Record<string, Partial<Archive>>;

const archiveLaw = "unambiguous durable roster";

oracleProperty({
  id: "room-archive",
  owns: ["src/rooms/seats.ts"],
  law: {
    statement:
      "For every v1 archive only unique, consistent seat rights with a host and the exact claimed roster are restorable.",
    authority:
      "test/actor.test.ts: frozen v1 host, inconsistent seats, ambiguous rooms; test/rooms.test.ts: Unicode case folding and saved reservations.",
    limits:
      "Valid scalar fields and a lobby archive. Transient hostless states are never restoration candidates.",
  },
  histories: {
    arbitrary: archive,
    fixedSeeds: [42],
    runs: 100,
    states: Object.keys(variants),
    measured: ["two rights"],
    constructed: Object.entries(variants).map(([name, patch]) => ({
      name,
      enters: [name],
      build: (p: Archive): Archive => ({ ...p, ...validArchive, ...patch }),
    })),
  },
  reached: (p, trace) => {
    if (trace[0]?.checkpoint !== "restore") {
      return [];
    }

    const restored = trace[0].value !== null;
    const revoked = p.secret === "";

    const conditions = {
      restored,
      hostless: !p.host,
      ambiguous: p.count > 0 && p.name.toLowerCase() === p.other.toLowerCase(),
      collision:
        restored &&
        p.count > 0 &&
        p.name.toUpperCase() === p.other.toUpperCase(),
      stolen: p.host && p.secret === "host",
      sharedSocket: p.host && p.socket === "host",
      sharedTicket: p.host && p.ticket === "host",
      revoked: restored && revoked,
      revokedSocket: revoked && p.socket !== null,
      revokedTicket: revoked && p.ticket !== null,
      unlisted: p.claimed && !p.listed,
      wrongPlayer: p.listed && p.mismatched,
      phantom: !p.claimed && p.listed,
      pending: restored && !p.claimed,
      unreserved: !p.claimed && !p.ticket,
      premature: !p.claimed && p.socket !== null,
      capacity: restored && p.count === 7,
      overflow: p.host && p.count > 7,
      "two rights": [p.socket, p.ticket].every(Boolean),
    };

    return Object.entries(conditions).flatMap(([name, entered]) =>
      entered ? [name] : []
    );
  },
  model: (p) => {
    const unique =
      p.count === 0 || p.name.toLowerCase() !== p.other.toLowerCase();

    const host =
      p.host &&
      p.secret !== "host" &&
      p.ticket !== "host" &&
      p.socket !== "host";

    const eligible = p.secret !== "" || (!p.ticket && !p.socket);
    const reserved = p.claimed || Boolean(p.ticket && !p.socket);

    const restorable =
      host &&
      unique &&
      p.count <= 7 &&
      p.listed === p.claimed &&
      !(p.listed && p.mismatched) &&
      eligible &&
      reserved;

    return restorable ? { version: 1, attempts: 1 } : null;
  },
  driver: async (p, observe) => {
    const base = { claimed: true, window: p.now, count: 0 };
    const ticket = (digest: string) => ({ digest, until: p.now + 60_000 });

    const host = {
      ...base,
      player: null,
      credential: "host",
      socket: "host",
      ticket: ticket("host"),
    };

    const phone = {
      ...base,
      player: p.name,
      credential: p.secret,
      socket: p.socket,
      ticket: p.ticket ? ticket(p.ticket) : null,
      claimed: p.claimed,
    };

    const others = Array.from({ length: p.count }, (_, i) => ({
      ...base,
      claimed: false,
      player: i === 0 ? p.other : `P${i}`,
      credential: `key${i}`,
      ticket: ticket(`t${i}`),
      socket: null,
    }));

    const players = p.listed
      ? [
          {
            name: p.mismatched ? "Zoe" : p.name,
            online: Boolean(p.socket),
            points: 0,
            finds: 0,
          },
        ]
      : [];

    const snapshot = {
      version: 1,
      game: { phase: "Lobby", campaign: "saved", players, total: 0 },
      revision: 1,
      seats: p.host ? [host, phone, ...others] : [phone, ...others],
      expires: p.now + idleMs,
      window: p.now,
      attempts: 1,
    };

    try {
      const { Room } = await Effect.runPromise(loadSeats);
      observe(
        "restore",
        Schema.decodeUnknownOption(Room)(snapshot).pipe(
          Option.map(({ version, attempts }) => ({ version, attempts })),
          Option.getOrNull
        )
      );
    } catch (error) {
      observe("failed operation", String(error));
    }
  },
  check: (_, trace, expected) =>
    differs("restore", archiveLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "accept a shared key",
      law: archiveLaw,
      history: { constructed: "stolen" },
      corrupt: () => [
        { checkpoint: "restore", value: { version: 1, attempts: 1 } },
      ],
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
  "secret",
  "unknown",
  "version",
  "binary",
  "oversize",
  "exact size",
  "malformed",
  "burst",
  "leave",
  "queued leave",
  "registry leave",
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
  owns: [
    "src/rooms/actor.ts#makeActor",
    "src/rooms/play.ts#play",
    "src/rooms/seats.ts",
  ],
  law: {
    statement:
      "For every refused admission or malformed frame only the requester is denied. Excess new commands close with 1013, and lobby Leave releases the name.",
    authority:
      "test/actor.test.ts malformed command frames, lobby Leave and throttle; README.md GameRoom admission proof.",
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
      "malformed admission": "waiting:close:4003",
      "stale command": "phone:close:4003",
      playing: "pending:close:4003",
      secret: "Unauthorized",
      unknown: "Expired",
      version: "phone:close:1008",
      binary: "phone:close:1009",
      oversize: "phone:close:1009",
      "exact size": "phone:close:1008",
      malformed: "phone:close:1008",
      burst: "phone:close:1013",
      leave: "phone:close:4001",
      "queued leave": "phone:left:Left:3",
      "registry leave": "phone:left:Left:3",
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

    switch (p.fault) {
      case "reserved code":
      case "empty credential": {
        return { ...baseline, calls: ["Invalid input"] };
      }

      case "malformed admission": {
        return { ...baseline, calls: ["waiting:close:4003"] };
      }

      case "stale command": {
        return { ...baseline, calls: ["phone:close:4003"] };
      }

      case "playing": {
        return {
          ...baseline,
          revision: 3,
          rows: 2,
          alarm: 3000,
          calls: [
            "pending:close:4003",
            "Already playing",
            "Already playing",
            "detached",
          ],
        };
      }

      case "secret": {
        return { ...baseline, calls: ["Unauthorized"] };
      }

      case "unknown": {
        return { ...baseline, calls: ["Expired"] };
      }

      case "burst": {
        const calls = Array.from(
          { length: 12 },
          (_, i) => `phone:${i}:${i < 10 ? "Wrong role" : "Slow down"}:2`
        );

        return { ...baseline, rows: 13, calls: [...calls, "phone:close:1013"] };
      }

      case "registry leave":
      case "queued leave":
      case "leave": {
        const terminal = p.fault === "leave" ? ["phone:close:4001"] : [];

        return {
          ...baseline,
          rows: 2,
          players: [],
          revision: 3,
          calls: [
            "phone:left:Left:3",
            "host:Lobby:3:-:",
            ...terminal,
            "Expired",
          ],
        };
      }

      case "binary":
      case "oversize": {
        return { ...baseline, calls: ["phone:close:1009"] };
      }

      default: {
        return { ...baseline, calls: ["phone:close:1008"] };
      }
    }
  },
  driver: (p, observe) =>
    runObserved(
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
          secret,
          waiting,
          boot,
          host,
          admit,
          connect,
        } = table;

        const phone = yield* open(
          "phone",
          Admission.cases.Join.make({ name: p.name })
        );

        drain();
        const replies: string[] = [];

        const remember = (value: GrantData | string) => {
          replies.push(Schema.is(Schema.String)(value) ? value : "grant");
        };

        switch (p.fault) {
          case "empty credential": {
            remember(
              yield* actor().admit(secret, { ...phone.resume, credential: "" })
            );
            break;
          }

          case "reserved code": {
            const reserved = yield* boot("PING");
            remember(yield* reserved.admit(secret, phone.resume));
            break;
          }

          case "malformed admission": {
            const peer = waiting("waiting");
            yield* actor().webSocketError();
            yield* actor().webSocketMessage(peer, "{");
            yield* actor().webSocketClose(peer);
            break;
          }

          case "stale command": {
            yield* open("replacement", phone.resume);
            drain();
            yield* send(
              phone.peer,
              Command.cases.Leave.make({ campaign, id: "late" })
            );
            break;
          }

          case "playing": {
            const join = Admission.cases.Join.make({ name: `Guest${p.extra}` });
            const pendingGrant = yield* admit(join);
            yield* send(
              host.peer,
              Command.cases.StartCampaign.make({ campaign, id: "start" })
            );
            drain();
            remember(yield* actor().admit(secret, join));
            remember(
              yield* actor().admit(
                secret,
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
            break;
          }

          case "secret": {
            remember(yield* actor().admit("foreign", phone.resume));
            break;
          }

          case "unknown": {
            remember(
              yield* actor().admit(
                secret,
                Admission.cases.Resume.make({ credential: `missing${p.extra}` })
              )
            );
            break;
          }

          case "burst": {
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

            break;
          }

          case "registry leave": {
            // Bind handlers to the existing registry without their local cache.
            // The host is still listed; the queued sender is no longer listed.
            const bound = yield* boot();
            table.remove(phone.peer);
            const leave = Command.cases.Leave.make({ campaign, id: "left" });
            yield* bound.webSocketMessage(
              phone.peer,
              yield* Schema.encodeEffect(commandJson)(leave)
            );
            remember(yield* bound.admit(secret, phone.resume));
            break;
          }

          case "queued leave": {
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
            yield* Effect.raceFirst(Deferred.await(entered), Fiber.join(alarm));
            const refresh = yield* enqueue(actor().webSocketError());

            const leave = yield* enqueue(
              send(
                phone.peer,
                Command.cases.Leave.make({ campaign, id: "left" })
              )
            );

            const close = yield* enqueue(actor().webSocketClose(phone.peer));
            yield* Deferred.succeed(release, true);
            yield* Fiber.joinAll([alarm, refresh, leave, close]);
            remember(yield* actor().admit(secret, phone.resume));
            break;
          }

          case "leave": {
            yield* send(
              phone.peer,
              Command.cases.Leave.make({ campaign, id: "left" })
            );
            remember(yield* actor().admit(secret, phone.resume));
            break;
          }

          default: {
            const frames = {
              version: JSON.stringify({
                ...Command.cases.Leave.make({ campaign, id: "wrong" }),
                version: 2 + p.extra,
              }),
              "exact size": "{".padEnd(1024),
              malformed: "{",
              binary: new Uint8Array([p.extra]),
              oversize: " ".repeat(1025 + p.extra),
            };

            yield* actor().webSocketMessage(phone.peer, frames[p.fault]);
          }
        }

        const { revision, game } = db.room();
        observe("ingress", {
          rows: db.size(),
          revision,
          alarm: db.wake(),
          players: game.players.map((x) => x.name),
          calls: [...drain(), ...replies],
        });
      }).pipe(Effect.provide(TestClock.layer()))
    ),
  check: (_, trace, expected) =>
    differs("ingress", ingressLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "allow a foreign broker",
      law: ingressLaw,
      history: { constructed: "secret" },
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

// The handshake has one terminal decision. A ticket sent after timeout is
// still valid for a different socket, but cannot resurrect the closed one.
const handshakes = [
  "idle",
  "late",
  "admit",
  "malformed",
  "disconnect",
  "command",
  "overlap",
  "rejected ticket",
  "pipeline",
  "queued malformed",
  "queued after rejection",
  "interrupted delivery",
  "interrupted transaction",
] as const;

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
  owns: ["src/rooms/actor.ts#actor"],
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

    const reached = {
      idle: timedOut,
      late: timedOut && !value.attached,
      admit: accepted && value.frames > 0,
      malformed: code === 4003 && reason === undefined,
      disconnect: value.cancelled && !value.attached && !code,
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
      malformed: [[4003, undefined]],
      "rejected ticket": [[4003, "Admission denied"]],
      "queued after rejection": [[4003, "Admission denied"]],
      "queued malformed": [[1008, undefined]],
    };

    const rejected =
      handshake === "malformed" ||
      handshake === "rejected ticket" ||
      handshake === "queued after rejection" ||
      handshake === "queued malformed"
        ? denied[handshake]
        : [];

    const result = {
      statuses: [404, 404, 404, 101],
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
  driver: (handshake, observe) =>
    runObserved(
      observe,
      Effect.gen(function* upgrade() {
        const { actor } = yield* loadActor;
        const room = yield* upgradeFixture(actor);

        const statuses = [
          (yield* room.fetch("/other")).status,
          (yield* room.fetch("/socket", "")).status,
          (yield* room.fetch("/socket", "h2c")).status,
          (yield* room.fetch()).status,
        ];

        yield* TestClock.adjust(4999);

        if (handshake === "admit" || handshake === "command") {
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

        if (handshake === "disconnect") {
          yield* room.close();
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
    ),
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
