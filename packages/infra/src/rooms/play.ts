import type * as Rivet from "@alchemy.run/rivet";
import { catalog } from "@starter/core/catalog";
import * as Game from "@starter/core/game";
import { Command, Receipt, commandJson } from "@starter/core/protocol";
import type { CommandData, OutcomeData } from "@starter/core/protocol";
import { levels } from "@starter/core/puzzle";
import type { DateTime } from "effect";
import { Effect, Equal, Random, Schema } from "effect";
import type { Digest } from "effect/crypto";

import { hash } from "./broker.ts";
import { Room, charge, depart, idle, resetRoster } from "./seats.ts";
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
const Turn = Schema.Struct({ room: Room, reply: Receipt });

export class IngressFull extends Schema.TaggedError<
  IngressFull,
  { readonly brand: unique symbol }
>()("IngressFull", {}) {}

const actionsPerSecond = 10;
const denialsPerSecond = 2;

export type RoomStorage = Pick<
  Rivet.DurableObjectStorage,
  "transaction" | "put" | "deleteAll" | "setAlarm" | "getAlarm" | "deleteAlarm"
> & {
  readonly get: (key: string) => Effect.Effect<unknown>;
};

export const journal = (storage: RoomStorage) => ({
  read: (key: string) => storage.get(key),
  record: (key: string, entry: typeof History.Type) => storage.put(key, entry),
});

type Journal = ReturnType<typeof journal>;

export const play: (
  storage: Journal,
  room: RoomData,
  member: Member,
  command: CommandData,
  now: DateTime.Utc,
  newCampaign: string
) => Effect.Effect<
  typeof Turn.Type,
  Game.PlanningError | Schema.SchemaError | IngressFull,
  Digest.Digest
> = Effect.fn("GameRoom.play")(
  function* play(storage, room, member, command, now, newCampaign) {
    const key = `receipt/${member.credential}/${command.id}`;
    const stored = yield* storage.read(key);
    const seat = charge(member, now);

    // Invariant: a returned receipt is replayable. Refuse excess new IDs before creating a receipt.
    if (
      stored === undefined &&
      seat.count > actionsPerSecond + denialsPerSecond
    ) {
      return yield* new IngressFull({});
    }

    const fingerprint = yield* hash(
      yield* Schema.encodeEffect(commandJson)(command)
    );

    const previous =
      stored === undefined
        ? undefined
        : yield* Schema.decodeUnknownEffect(History)(stored);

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

    const seats = room.seats.map((s) => (s === member ? seat : s));

    if (seat.count > actionsPerSecond) {
      const reply = denied("Slow down");
      yield* storage.record(key, { fingerprint, receipt: reply });

      return { room: { ...room, seats }, reply };
    }

    const deck =
      member.player === null &&
      Command.guards.StartCampaign(command) &&
      room.game.campaign === command.campaign &&
      Game.GameState.guards.Lobby(room.game)
        ? yield* deal
        : [];

    const decision = yield* Game.decide(
      room.game,
      seat.player,
      command,
      now,
      deck,
      newCampaign
    );

    const current = {
      ...room,
      seats,
      game: decision.state,
      expires: idle(now),
    };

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
  }
);
