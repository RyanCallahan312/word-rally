/**
 * A seat has one current ticket. We check reservations, attachments, alarms
 * and the durable roster at each lobby step and on restore in src/rooms/seats.ts.
 *
 * ```ts
 * reserve(room, join, key, ticket, now) // → Name taken even when the name is pending
 * Schema.decodeUnknownSync(Room)(saved) // → rejects two seats sharing a ticket
 * ```
 *
 * A pending name already counts against capacity, but a pending player
 * must not appear in the claimed roster.
 * For every saved lobby one host and unique rights match the claimed roster.
 * For every lobby history each credential holds at most one current ticket,
 * good for 60 seconds. One host and eight case-folded names fit, including
 * reservations. Every attempt counts toward 40 in ten seconds. The earliest
 * ticket, game transition or 30-minute idle deadline sets the alarm.
 *
 * Issue numbers identify seats and tickets. The ledger tracks reservations
 * independently of the saved rows; the archive histories vary each right
 * independently of roster membership. The Room codec governs durable rows, not
 * transient hostless empty and expired values that must never be persisted.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { Observation } from "@tanstack/oracles";
import { Admission } from "@word-rally/core/protocol";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { DateTime, Effect, Option, Order, Schema } from "effect";
import * as fc from "fast-check";

import { loadModule } from "./support/load-module.ts";

// Loading the room codec is part of restoring a seat. A broken initializer
// belongs in the failed-operation trace, before the first storage call.
const loadSeats = await loadModule(import("../src/rooms/seats.ts"));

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
        .toSorted((a, b) => Order.String(String(a), String(b))),
    });
  }

  return trace;
};

const start = DateTime.makeUnsafe(0);
const create = Admission.cases.Create.make({});

const pending = ({ reserve, empty }: Effect.Success<typeof loadSeats>) =>
  reserve(empty("campaign", start), create, "0", "0", start).room;

const requestFor = (op: Action) => {
  if (op.kind === "create") {
    return create;
  }

  if (op.kind === "resume") {
    return Admission.cases.Resume.make({ credential: String(op.ref) });
  }

  return Admission.cases.Join.make({ name: playerName(op.ref) });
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
      players: room.game.players
        .map((p) => [p.name, p.online])
        .toSorted((a, b) => Order.String(String(a), String(b))),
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
  driver: async (ops, observe) => {
    await runObserved(observe, driveSeats(ops, observe));
  },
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
