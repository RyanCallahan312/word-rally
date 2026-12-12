import * as Game from "@starter/core/game";
import { Admission, Failure, Nickname } from "@starter/core/protocol";
import type { AdmissionData, FailureData } from "@starter/core/protocol";
import { DateTime, Schema } from "effect";

const Ticket = Schema.Struct({
  digest: Schema.String,
  until: Schema.DateTimeUtcFromMillis,
});

const Seat = Schema.Struct({
  player: Schema.NullOr(Nickname),
  credential: Schema.String,
  ticket: Schema.NullOr(Ticket),
  socket: Schema.NullOr(Schema.String),
  claimed: Schema.Boolean,
  window: Schema.DateTimeUtcFromMillis,
  count: Schema.Int,
});

export type Member = typeof Seat.Type;

export const Room = Schema.Struct({
  version: Schema.Literal(1),
  game: Game.GameState,
  revision: Schema.Int,
  seats: Schema.Array(Seat),
  expires: Schema.DateTimeUtcFromMillis,
  window: Schema.DateTimeUtcFromMillis,
  attempts: Schema.Int,
});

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

export const reconcile = (
  room: RoomData,
  now: DateTime.Utc,
  live: readonly string[]
): RoomData => {
  const seats = room.seats
    .map((seat) => ({
      ...seat,
      ticket:
        seat.ticket && DateTime.isGreaterThanOrEqualTo(now, seat.ticket.until)
          ? null
          : seat.ticket,
      socket: seat.socket && live.includes(seat.socket) ? seat.socket : null,
    }))
    .filter((seat) => seat.claimed || seat.ticket);

  if (
    DateTime.isGreaterThanOrEqualTo(now, room.expires) ||
    !seats.some((seat) => seat.player === null)
  ) {
    return { ...room, seats: [], game: Game.expire(room.game) };
  }

  const game = Game.advance(room.game, now);

  const players = game.players.map((player) => ({
    ...player,
    online: seats.some(
      (seat) => seat.player === player.name && seat.socket !== null
    ),
  }));

  return { ...room, seats, game: { ...game, players } };
};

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
};

const seatFor = (
  room: RoomData,
  request: AdmissionData,
  credential: string,
  now: DateTime.Utc
): Member | FailureData => {
  if (Admission.guards.Resume(request)) {
    return (
      room.seats.find((seat) => seat.credential === credential) ?? "Expired"
    );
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
    ticket: null,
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
) => {
  const seat = room.seats.find((s) => s.ticket?.digest === digest);

  if (!seat || (!seat.claimed && !lobby(room.game))) {
    return;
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
  const seats = room.seats.filter((seat) => seat.claimed && seat.credential);

  const players = room.game.players.filter((player) =>
    seats.some((seat) => seat.player === player.name)
  );

  return { ...room, seats, game: { ...room.game, players } };
};
