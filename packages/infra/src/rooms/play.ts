import type * as Cloudflare from "@alchemy.run/cloudflare";
import { catalog } from "@word-rally/core/catalog";
import * as Game from "@word-rally/core/game";
import { Command, Receipt, commandJson } from "@word-rally/core/protocol";
import type {
  CommandData,
  OutcomeData,
  ReceiptData,
} from "@word-rally/core/protocol";
import { Puzzle, difficulty, levels } from "@word-rally/core/puzzle";
import type { PieceData, PuzzleData } from "@word-rally/core/puzzle";
import { RuntimeContext } from "alchemy/RuntimeContext";
import type { DateTime } from "effect";
import {
  Array as Arr,
  Effect,
  Equal,
  HashSet,
  Option,
  Random,
  Schema,
  Struct,
  pipe,
} from "effect";
import type { Digest } from "effect/crypto";

import { hash } from "#rooms/broker";
import { charge, depart, idle, resetRoster } from "#rooms/seats";
import type { Member, Room, RoomData } from "#rooms/seats";

const alphabet: readonly string[] = Arr.fromIterable(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
);

const pools = Schema.decodeUnknownSync(
  Schema.Array(Schema.NonEmptyArray(Puzzle))
)(
  pipe(
    levels,
    Arr.map((_, index) =>
      pipe(
        catalog,
        Arr.filter((puzzle) => puzzle.level === index + 1)
      )
    )
  )
);

const pickHidden = Effect.fnUntraced(function* pickHidden(
  playable: readonly PieceData[],
  count: number
) {
  if (count <= 0) {
    return HashSet.empty<number>();
  }

  const shuffled = yield* Random.shuffle(
    pipe(
      playable,
      Arr.map((tile, index) => ({ index, face: tile.face }))
    )
  );

  const distinct = Arr.dedupeWith(shuffled, (a, b) => a.face === b.face);

  return pipe(
    Arr.appendAll(distinct, shuffled),
    Arr.dedupeWith((a, b) => a.index === b.index),
    Arr.take(count),
    Arr.map(Struct.get("index")),
    HashSet.fromIterable
  );
});

const pickDecoys = Effect.fnUntraced(function* pickDecoys(
  playable: readonly PieceData[],
  count: number
) {
  if (count <= 0) {
    return Arr.empty<PieceData>();
  }

  const used = HashSet.fromIterable(
    pipe(playable, Arr.map(Struct.get("face")))
  );

  const unused = pipe(
    alphabet,
    Arr.filter((face) => !HashSet.has(used, face))
  );

  return pipe(
    yield* Random.shuffle(unused),
    Arr.take(count),
    Arr.map((face): PieceData => ({ face, hidden: false, decoy: true }))
  );
});

export const randomizePuzzle: (
  puzzle: PuzzleData
) => Effect.Effect<PuzzleData, Schema.SchemaError> = Effect.fnUntraced(
  function* randomizePuzzle(puzzle) {
    const rule = difficulty(puzzle.level);

    if (Option.isNone(rule)) {
      return yield* Schema.decodeEffect(Puzzle)(puzzle);
    }

    const playable = pipe(
      puzzle.tiles,
      Arr.filter((tile) => !tile.decoy)
    );

    const hiddenIndices = yield* pickHidden(playable, rule.value.hidden);

    // Invariant: A valid rack already has space for at least the required decoys.
    const decoyCount = Math.min(
      rule.value.maxDecoys,
      rule.value.maxSize - playable.length
    );

    const decoys = yield* pickDecoys(playable, decoyCount);

    const tiles = yield* Random.shuffle([
      ...pipe(
        playable,
        Arr.map((tile, i) => ({
          face: tile.face,
          decoy: false,
          hidden: HashSet.has(hiddenIndices, i),
        }))
      ),
      ...decoys,
    ]);

    return yield* Schema.decodeEffect(Puzzle)({ ...puzzle, tiles });
  }
);

export const deal = Effect.forEach(
  pools,
  (pool) => Random.choice(pool).pipe(Effect.flatMap(randomizePuzzle)),
  { concurrency: 1 }
);

const History = Schema.Struct({ fingerprint: Schema.String, receipt: Receipt });

export class IngressFull extends Schema.TaggedError<
  IngressFull,
  { readonly brand: unique symbol }
>()("IngressFull", {}) {}

const actionsPerSecond = 10;
const denialsPerSecond = 2;

// Why: Narrow the overloaded KV and transaction APIs to the operations a room uses.
type Stored<A> = Effect.Effect<A, never, RuntimeContext>;

export type RoomStorage = Pick<
  Cloudflare.DurableObjectStorage,
  "deleteAll" | "setAlarm" | "getAlarm" | "deleteAlarm"
> & {
  readonly get: (key: string) => Stored<unknown>;
  readonly put: (
    key: string,
    data: typeof Room.Encoded | typeof History.Type
  ) => Stored<void>;
  readonly list: (
    options: Parameters<Cloudflare.DurableObjectStorage["list"]>[0]
  ) => Stored<Map<string, unknown>>;
  readonly delete: (keys: string[]) => Stored<number>;
  readonly transaction: <A, E, R>(
    body: Effect.Effect<A, E, R>
  ) => Effect.Effect<
    A,
    E | Cloudflare.DurableObjectStorageError,
    R | RuntimeContext
  >;
};

export const journal = (storage: RoomStorage) => ({
  read: (key: string) =>
    storage.get(key).pipe(Effect.provide(RuntimeContext.phantom)),
  record: (key: string, entry: typeof History.Type) =>
    storage.put(key, entry).pipe(Effect.provide(RuntimeContext.phantom)),
});

type Journal = ReturnType<typeof journal>;

const turn = (room: RoomData, reply: ReceiptData) => ({ room, reply }) as const;

export const play: (
  storage: Journal,
  room: RoomData,
  member: Member,
  command: CommandData,
  now: DateTime.Utc,
  newCampaign: string
) => Effect.Effect<
  ReturnType<typeof turn>,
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
        revision: room.revision,
        outcome,
        points: 0,
        finder: null,
      });

    if (previous) {
      return turn(
        room,
        previous.fingerprint === fingerprint
          ? previous.receipt
          : denied("Conflict")
      );
    }

    const seats = room.seats.map((s) => (s === member ? seat : s));

    if (seat.count > actionsPerSecond) {
      const reply = denied("Slow down");
      yield* storage.record(key, { fingerprint, receipt: reply });

      return turn({ ...room, seats }, reply);
    }

    const deck =
      member.player === null &&
      Command.guards.StartCampaign(command) &&
      room.game.campaign === command.campaign &&
      Game.GameState.guards.Lobby(room.game) &&
      room.game.players.some((player) => player.online)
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

    return turn({ ...next, revision }, reply);
  }
);
