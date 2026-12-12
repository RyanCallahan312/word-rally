import type * as Rivet from "@alchemy.run/rivet";
import { catalog } from "@starter/core/catalog";
import * as Game from "@starter/core/game";
import { Command, Receipt, commandJson } from "@starter/core/protocol";
import type { CommandData, OutcomeData } from "@starter/core/protocol";
import { levels } from "@starter/core/puzzle";
import type { DateTime } from "effect";
import { Effect, Equal, Random, Schema } from "effect";

import { hash } from "./broker.ts";
import { charge, depart, idle, resetRoster } from "./seats.ts";
import type { Member, RoomData } from "./seats.ts";

const deal = Effect.forEach(
  levels,
  (_, index) =>
    Effect.gen(function* select() {
      const puzzle = yield* Random.choice(
        catalog.filter((p) => p.level === index + 1)
      ).pipe(Effect.orDie);

      return { ...puzzle, tiles: yield* Random.shuffle(puzzle.tiles) };
    }),
  { concurrency: 1 }
);

const History = Schema.Struct({ fingerprint: Schema.String, receipt: Receipt });

export const journal = (storage: Rivet.DurableObjectStorage) => ({
  read: (key: string) => storage.get<unknown>(key),
  record: (key: string, entry: typeof History.Type) => storage.put(key, entry),
});

type Journal = ReturnType<typeof journal>;

export const play = Effect.fn("GameRoom.play")(function* play(
  storage: Journal,
  room: RoomData,
  member: Member,
  command: CommandData,
  now: DateTime.Utc,
  newCampaign: string
) {
  const key = `receipt/${member.credential}/${command.id}`;

  const fingerprint = yield* Schema.encodeEffect(commandJson)(command).pipe(
    Effect.orDie,
    Effect.flatMap(hash)
  );

  const stored = yield* storage.read(key);

  const previous =
    stored === undefined
      ? undefined
      : yield* Schema.decodeUnknownEffect(History)(stored).pipe(Effect.orDie);

  const denied = (outcome: OutcomeData) =>
    Receipt.make({
      id: command.id,
      version: 1,
      revision: room.revision,
      outcome,
      points: 0,
      finder: null,
    });

  if (previous) {
    return {
      room,
      reply:
        previous.fingerprint === fingerprint
          ? previous.receipt
          : denied("Conflict"),
    };
  }

  const seat = charge(member, now);
  const seats = room.seats.map((s) => (s === member ? seat : s));

  if (seat.count > 10) {
    return { room: { ...room, seats }, reply: denied("Slow down") };
  }

  const deck =
    member.player === null &&
    Command.guards.StartCampaign(command) &&
    Game.GameState.guards.Lobby(room.game)
      ? yield* deal
      : [];

  const decision = Game.decide(
    room.game,
    seat.player,
    command,
    now,
    deck,
    newCampaign
  );

  const current = { ...room, seats, game: decision.state, expires: idle(now) };

  const remaining =
    Command.guards.Leave(command) &&
    Schema.is(Schema.Literal("Left"))(decision.outcome)
      ? depart(current, seat)
      : current;

  const next =
    room.game.campaign === decision.state.campaign
      ? remaining
      : resetRoster(remaining);

  const revision = Equal.equals(room.game, next.game)
    ? room.revision
    : room.revision + 1;

  const reply = Game.receipt(command.id, revision, decision);
  yield* storage.record(key, { fingerprint, receipt: reply });

  return { room: { ...next, revision }, reply };
});
