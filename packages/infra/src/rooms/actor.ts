import * as Rivet from "@alchemy.run/rivet";
import * as Game from "@starter/core/game";
import {
  Admission,
  Code,
  Failure,
  Grant,
  Receipt,
  admitJson,
  commandJson,
  messageJson,
} from "@starter/core/protocol";
import type {
  AdmissionData,
  CommandData,
  FailureData,
  GrantData,
  ReceiptData,
} from "@starter/core/protocol";
import {
  Config,
  DateTime,
  Effect,
  Equal,
  Layer,
  Result,
  Schema,
  Semaphore,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { hash, proof } from "./broker.ts";
import { journal, play } from "./play.ts";
import {
  Room,
  alarmFor,
  attach,
  empty,
  expired,
  reconcile,
  reserve,
} from "./seats.ts";
import type { RoomData } from "./seats.ts";

const cryptoLayer = Layer.merge(
  Digest.layerWebCrypto,
  SecureRandom.layerWebCrypto
);

const socketId = (socket: Rivet.WebSocket) =>
  socket.deserializeAttachment<string>();

const rejected = (failure: FailureData) => ({ reply: failure });

const admission = (
  request: AdmissionData,
  credential: string,
  ticket: string
) => ({ request, credential, ticket });

const first = (socket: string, digest: string) => ({ socket, digest });
const input = (socket: string, command: CommandData) => ({ socket, command });

type Operation =
  | ReturnType<typeof admission>
  | ReturnType<typeof first>
  | ReturnType<typeof input>
  | undefined;

type Reply = FailureData | ReceiptData | GrantData | undefined;

const answered = (room: RoomData, reply?: Reply) => ({ room, reply });

const initialize = Effect.fnUntraced(function* initialize(
  operation: ReturnType<typeof admission>,
  room: RoomData,
  now: DateTime.Utc,
  code: typeof Code.Type
) {
  const { request, credential, ticket } = operation;

  if (expired(room.game) && !Admission.guards.Create(request)) {
    return answered(room, "Unknown room");
  }

  const random = yield* SecureRandom.SecureRandom;

  const current = expired(room.game)
    ? empty(yield* random.uuidV4(), now)
    : room;

  const reserved = reserve(
    current,
    request,
    yield* hash(credential),
    yield* hash(ticket),
    now
  );

  const reply = Schema.is(Failure)(reserved.reply)
    ? reserved.reply
    : Grant.make({ ...reserved.reply, code, credential, ticket });

  return answered(reserved.room, reply);
});

const apply = Effect.fnUntraced(function* apply(
  storage: Rivet.DurableObjectStorage,
  room: RoomData,
  operation: Operation,
  now: DateTime.Utc,
  code: typeof Code.Type
) {
  if (!operation) {
    return answered(room);
  }

  if ("request" in operation) {
    return yield* initialize(operation, room, now, code);
  }

  if (expired(room.game)) {
    return answered(room, "Expired");
  }

  if ("digest" in operation) {
    const next = attach(room, operation.digest, operation.socket, now);

    return next ? answered(next) : answered(room, "Unauthorized");
  }

  const seat = room.seats.find((s) => s.socket === operation.socket);

  if (!seat) {
    return answered(room, "Unauthorized");
  }

  const random = yield* SecureRandom.SecureRandom;

  return yield* play(
    journal(storage),
    room,
    seat,
    operation.command,
    now,
    yield* random.uuidV4()
  );
});

const encode = Schema.encodeEffect(messageJson);

const push = Effect.fnUntraced(function* push(
  peers: readonly Rivet.WebSocket[],
  room: RoomData,
  now: DateTime.Utc,
  changed: boolean,
  sender?: Rivet.WebSocket
) {
  const frame = yield* encode(
    Game.snapshot(room.game, room.revision, now)
  ).pipe(Effect.orDie);

  for (const peer of peers) {
    const key = socketId(peer);

    if (!key) {
      continue;
    }

    if (expired(room.game)) {
      yield* peer.send(frame);
      yield* peer.close(1000, "Expired");
    } else if (!room.seats.some((s) => s.socket === key)) {
      yield* peer.close(4001, "Replaced");
    } else if (changed || peer === sender) {
      yield* peer.send(frame);
    }
  }
});

export const actor = Effect.gen(function* actor() {
  const state = yield* Rivet.DurableObjectState;
  const { storage } = state;

  const broker = yield* Config.Redacted("RIVET_TOKEN").pipe(
    Effect.flatMap(proof),
    Effect.provide(Digest.layerWebCrypto),
    Effect.orDie
  );

  const lock = yield* Semaphore.make(1);

  const commit = Effect.fnUntraced(
    function* commit(
      operation: Operation,
      sender: Rivet.WebSocket | undefined
    ) {
      if (!Schema.is(Code)(state.id.name)) {
        return "Invalid input" as const;
      }

      const code = state.id.name;
      const peers = yield* state.getWebSockets();
      const live = peers.flatMap((peer) => socketId(peer) ?? []);

      const result = yield* storage.transaction(
        Effect.gen(function* write() {
          const raw = yield* storage.get<unknown>("room");

          const previous =
            raw === undefined
              ? undefined
              : yield* Schema.decodeUnknownEffect(Room)(raw).pipe(Effect.orDie);

          const now = yield* DateTime.now;

          if (
            !previous &&
            !(
              operation &&
              "request" in operation &&
              Admission.guards.Create(operation.request)
            )
          ) {
            return rejected("Unknown room");
          }

          const base = previous
            ? reconcile(previous, now, live)
            : empty("new", now);

          const room = previous
            ? base
            : { ...base, game: Game.expire(base.game) };

          const reconciled = {
            ...room,
            revision:
              room.revision + Number(!Equal.equals(previous?.game, room.game)),
          };

          const output = yield* apply(
            storage,
            reconciled,
            operation,
            now,
            code
          );

          const changed = !Equal.equals(previous?.game, output.room.game);

          const revision = Math.max(
            output.room.revision,
            (previous?.revision ?? 0) + Number(changed)
          );

          const saved = { ...output.room, revision };

          if (expired(saved.game)) {
            yield* storage.deleteAlarm();
            yield* storage.deleteAll();
          } else {
            yield* storage.put(
              "room",
              yield* Schema.encodeEffect(Room)(saved).pipe(Effect.orDie)
            );
            const wake = alarmFor(saved);

            if (wake !== (yield* storage.getAlarm())) {
              yield* storage.setAlarm(wake);
            }
          }

          return { room: saved, now, changed, reply: output.reply };
        })
      );

      if (sender && Schema.is(Receipt)(result.reply)) {
        yield* sender.send(yield* encode(result.reply).pipe(Effect.orDie));
      }

      if (sender && operation && "digest" in operation && !result.reply) {
        sender.serializeAttachment(operation.socket);
      }

      if (sender && Schema.is(Failure)(result.reply)) {
        yield* sender.close(4003, "Admission denied");
      }

      if ("room" in result) {
        yield* push(
          peers,
          result.room,
          result.now,
          result.changed,
          operation && "digest" in operation ? sender : undefined
        );
      }

      return result.reply;
    },
    (task) => task.pipe(lock.withPermits(1), Effect.provide(cryptoLayer))
  );

  const admit = Effect.fn("GameRoom.admit")(function* admit(
    secret: string,
    raw: AdmissionData
  ) {
    if (secret !== broker) {
      return "Unauthorized" as const;
    }

    const request = Schema.decodeResult(Admission)(raw);

    if (Result.isFailure(request)) {
      return "Invalid input" as const;
    }

    const random = yield* SecureRandom.SecureRandom;

    const credential = Admission.guards.Resume(request.success)
      ? request.success.credential
      : yield* random.uuidV4();

    const reply = yield* commit(
      admission(request.success, credential, yield* random.uuidV4()),
      undefined
    );

    return Schema.is(Grant)(reply) || Schema.is(Failure)(reply)
      ? reply
      : ("Try again" as const);
  }, Effect.provide(SecureRandom.layerWebCrypto));

  const fetch = Effect.gen(function* upgrade() {
    const request = yield* HttpServerRequest.HttpServerRequest;

    if (
      request.url !== "/socket" ||
      !Schema.is(Schema.Literal("websocket"))(
        request.headers["upgrade"]?.toLowerCase()
      )
    ) {
      return HttpServerResponse.empty({ status: 404 });
    }

    const [response, socket] = yield* Rivet.upgrade();
    yield* state.waitUntil(
      Effect.sleep("5 seconds").pipe(
        Effect.andThen(() =>
          socketId(socket)
            ? Effect.void
            : socket.close(4003, "Admission timeout")
        )
      )
    );

    return response;
  });

  const webSocketMessage = Effect.fnUntraced(function* message(
    socket: Rivet.WebSocket,
    data: string | Uint8Array
  ) {
    if (!Schema.is(Schema.String)(data) || data.length > 1024) {
      return yield* socket.close(1009);
    }

    const id = socketId(socket);

    if (id) {
      const parsed = Schema.decodeResult(commandJson)(data);

      if (Result.isFailure(parsed)) {
        return yield* socket.close(1008);
      }

      yield* commit(input(id, parsed.success), socket);
    } else {
      const parsed = Schema.decodeResult(admitJson)(data);

      if (Result.isFailure(parsed)) {
        return yield* socket.close(4003);
      }

      const random = yield* SecureRandom.SecureRandom;
      yield* commit(
        first(yield* random.uuidV4(), yield* hash(parsed.success.ticket)),
        socket
      );
    }
  }, Effect.provide(cryptoLayer));

  const refresh = () => commit(undefined, undefined).pipe(Effect.asVoid);

  return {
    admit,
    fetch,
    webSocketMessage,
    webSocketClose: refresh,
    webSocketError: refresh,
    alarm: refresh,
  };
});
