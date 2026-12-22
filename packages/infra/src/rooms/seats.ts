import * as Game from "@word-rally/core/game";
import { Admission, Failure, Nickname } from "@word-rally/core/protocol";
import type { AdmissionData, FailureData } from "@word-rally/core/protocol";
import { Array as Arr, DateTime, Effect, Schema } from "effect";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Ticket = Schema.Struct({
  digest: Schema.NonEmptyString,
  until: Schema.DateTimeUtcFromMillis,
});

const Seat = Schema.Struct({
  player: Schema.NullOr(Nickname),
  credential: Schema.String,
  ticket: Schema.NullOr(Ticket),
  socket: Schema.NullOr(Schema.NonEmptyString),
  claimed: Schema.Boolean,
  window: Schema.DateTimeUtcFromMillis,
  count: Count,
}).check(
  Schema.makeFilter(
    (seat) => seat.claimed || (seat.ticket !== null && seat.socket === null),
    { message: "An unclaimed seat needs a pending ticket and no socket" }
  )
);

export type Member = typeof Seat.Type;

const unique = (ids: readonly unknown[]) =>
  Arr.dedupe(ids).length === ids.length;

// Invariant: A departed player keeps their standing but no longer has admission rights.
const Seats = Schema.Array(Seat).check(
  Schema.isMaxLength(9),
  Schema.makeFilter(
    (seats) =>
      seats.some((seat) => seat.player === null && seat.credential !== "") &&
      unique(seats.map((seat) => seat.player?.toLowerCase())) &&
      unique(seats.flatMap((seat) => seat.credential || [])) &&
      unique(seats.flatMap((seat) => seat.socket ?? [])) &&
      unique(seats.flatMap((seat) => seat.ticket?.digest ?? [])) &&
      seats.every(
        (seat) =>
          seat.credential !== "" ||
          (seat.socket === null && seat.ticket === null)
      )
  )
);

export const Room = Schema.Struct({
  version: Schema.Literal(1),
  game: Game.GameState,
  revision: Count,
  seats: Seats,
  expires: Schema.DateTimeUtcFromMillis,
  window: Schema.DateTimeUtcFromMillis,
  attempts: Count,
}).check(
  // Invariant: Only players already on the roster may resume during a round.
  Schema.makeFilter(
    ({ seats, game }) => {
      const claimed = seats.filter(
        (seat) => seat.claimed && seat.player !== null
      );

      return (
        claimed.length === game.players.length &&
        game.players.every((player) =>
          claimed.some((seat) => seat.player === player.name)
        )
      );
    },
    { message: "Claimed player seats must match the saved roster" }
  )
);

export type RoomData = typeof Room.Type;

export const idle = (now: DateTime.Utc) => DateTime.add(now, { minutes: 30 });

export const empty = (campaign: string, now: DateTime.Utc): RoomData => ({
  version: 1,
  game: Game.lobby(campaign),
  revision: 0,
  seats: [],
  expires: idle(now),
  window: now,
  attempts: 0,
});

export const expired = Game.GameState.isAnyOf(["Expired"]);
const lobby = Game.GameState.isAnyOf(["Lobby"]);

export const reconcile: (
  room: RoomData,
  now: DateTime.Utc,
  live: readonly string[]
) => Effect.Effect<RoomData, Game.PlanningError> = Effect.fnUntraced(
  function* reconcile(room, now, live) {
    const seats = room.seats
      .map((seat) => ({
        ...seat,
        ticket:
          seat.ticket && DateTime.isGreaterThanOrEqualTo(now, seat.ticket.until)
            ? null
            : seat.ticket,
        socket:
          seat.socket !== null &&
          seat.socket !== "" &&
          live.includes(seat.socket)
            ? seat.socket
            : null,
      }))
      .filter((seat) => seat.claimed || seat.ticket !== null);

    if (
      DateTime.isGreaterThanOrEqualTo(now, room.expires) ||
      !seats.some((seat) => seat.player === null)
    ) {
      return { ...room, seats: [], game: yield* Game.expire(room.game) };
    }

    const game = yield* Game.advance(room.game, now);

    const players = game.players.map((player) => ({
      ...player,
      online: seats.some(
        (seat) => seat.player === player.name && seat.socket !== null
      ),
    }));

    return { ...room, seats, game: { ...game, players } };
  }
);

export const alarmFor = (room: RoomData) =>
  Math.min(
    DateTime.toEpochMillis(room.expires),
    Game.deadline(room.game) ?? Infinity,
    ...room.seats.flatMap((seat) =>
      seat.ticket ? [DateTime.toEpochMillis(seat.ticket.until)] : []
    )
  );

const canJoin = (room: RoomData, name: string): FailureData | undefined => {
  if (!lobby(room.game)) {
    return "Already playing";
  }

  if (
    room.seats.some((seat) => seat.player?.toLowerCase() === name.toLowerCase())
  ) {
    return "Name taken";
  }

  if (room.seats.length >= 9) {
    return "Room full";
  }

  return undefined;
};

const canAttach = (room: RoomData, seat: Member) =>
  seat.claimed || lobby(room.game);

const seatFor = (
  room: RoomData,
  request: AdmissionData,
  credential: string,
  now: DateTime.Utc
): Omit<Member, "ticket"> | FailureData => {
  if (Admission.guards.Resume(request)) {
    const seat = room.seats.find((s) => s.credential === credential);

    if (!seat) {
      return "Expired";
    }

    return canAttach(room, seat) ? seat : "Already playing";
  }

  if (Admission.guards.Join(request)) {
    const failure = canJoin(room, request.name);

    if (failure) {
      return failure;
    }
  }

  return {
    player: Admission.guards.Join(request) ? request.name : null,
    credential,
    claimed: false,
    socket: null,
    window: now,
    count: 0,
  };
};

export const reserve = (
  room: RoomData,
  request: AdmissionData,
  credential: string,
  digest: string,
  now: DateTime.Utc
) => {
  const reset = DateTime.isGreaterThanOrEqualTo(
    now,
    DateTime.add(room.window, { seconds: 10 })
  );

  const current = reset
    ? { ...room, attempts: 1, window: now }
    : { ...room, attempts: room.attempts + 1 };

  const refused = (failure: FailureData) => ({ room: current, reply: failure });

  if (current.attempts > 40) {
    return refused("Too many attempts");
  }

  if (Admission.guards.Create(request) && room.seats.length) {
    return refused("Room exists");
  }

  const seat = seatFor(room, request, credential, now);

  if (Schema.is(Failure)(seat)) {
    return refused(seat);
  }

  const ticket = { digest, until: DateTime.add(now, { seconds: 60 }) };

  const seats = [
    ...room.seats.filter((s) => s.credential !== credential),
    { ...seat, ticket },
  ];

  return { room: { ...current, seats }, reply: { player: seat.player } };
};

export const attach = (
  room: RoomData,
  digest: string,
  socket: string,
  now: DateTime.Utc
): RoomData | undefined => {
  const seat = room.seats.find((s) => s.ticket?.digest === digest);

  if (!seat || !canAttach(room, seat)) {
    return undefined;
  }

  const seats = room.seats.map((s) =>
    s === seat ? { ...s, claimed: true, ticket: null, socket } : s
  );

  const { game } = room;
  const { player } = seat;

  const returning =
    player === null || game.players.some((p) => p.name === player);

  const players = returning
    ? game.players.map((p) => (p.name === player ? { ...p, online: true } : p))
    : [...game.players, { name: player, online: true, points: 0, finds: 0 }];

  return {
    ...room,
    seats,
    game: { ...game, players },
    expires: seat.claimed ? room.expires : idle(now),
  };
};

export const charge = (seat: Member, now: DateTime.Utc) =>
  DateTime.isGreaterThanOrEqualTo(
    now,
    DateTime.add(seat.window, { seconds: 1 })
  )
    ? { ...seat, window: now, count: 1 }
    : { ...seat, count: seat.count + 1 };

export const depart = (room: RoomData, seat: Member): RoomData => {
  const { game } = room;

  if (expired(game)) {
    return { ...room, seats: [] };
  }

  if (lobby(game)) {
    return {
      ...room,
      seats: room.seats.filter((s) => s !== seat),
      game: {
        ...game,
        players: game.players.filter((p) => p.name !== seat.player),
      },
    };
  }

  return {
    ...room,
    seats: room.seats.map((s) =>
      s === seat ? { ...s, socket: null, credential: "", ticket: null } : s
    ),
  };
};

export const resetRoster = (room: RoomData): RoomData => {
  const seats = room.seats.filter(
    (seat) => seat.claimed && seat.credential !== ""
  );

  const players = room.game.players.filter((player) =>
    seats.some((seat) => seat.player === player.name)
  );

  return { ...room, seats, game: { ...room.game, players } };
};
