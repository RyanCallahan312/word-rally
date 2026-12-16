import * as Rivet from "@alchemy.run/rivet";
import * as Game from "@word-rally/core/game";
import {
  Admission,
  Code,
  Failure,
  Grant,
  Receipt,
  admitJson,
  commandJson,
  messageJson,
} from "@word-rally/core/protocol";
import type {
  AdmissionData,
  CommandData,
  FailureData,
  GrantData,
  ReceiptData,
} from "@word-rally/core/protocol";
import {
  Config,
  DateTime,
  Deferred,
  Effect,
  Equal,
  Exit,
  HashSet,
  Layer,
  Ref,
  Result,
  Schema,
  Semaphore,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { hash, proof } from "#rooms/broker";
import { journal, play } from "#rooms/play";
import type { RoomStorage } from "#rooms/play";
import {
  Room,
  alarmFor,
  attach,
  empty,
  expired,
  reconcile,
  reserve,
} from "#rooms/seats";
import type { RoomData } from "#rooms/seats";

const cryptoLayer = Layer.merge(
  Digest.layerWebCrypto,
  SecureRandom.layerWebCrypto
);

type Peer = Pick<Rivet.WebSocket, "send" | "close" | "serializeAttachment"> & {
  readonly deserializeAttachment: () => string | null;
};

const socketId = (socket: Peer) => socket.deserializeAttachment();

const rejected = (failure: FailureData) => ({ reply: failure });

const admission = (
  request: AdmissionData,
  credential: string,
  ticket: string
) => ({ request, credential, ticket });

const first = (sender: Peer, socket: string, digest: string) => ({
  sender,
  socket,
  digest,
});

const input = (sender: Peer, socket: string, command: CommandData) => ({
  sender,
  socket,
  command,
});

type Operation =
  | (ReturnType<typeof admission> & { readonly sender?: never })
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
  storage: RoomStorage,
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
  ).pipe(
    Effect.catchTag("IngressFull", () =>
      Effect.succeed(answered(room, "Too many attempts"))
    )
  );
});

const encode = Schema.encodeEffect(messageJson);

const push = Effect.fnUntraced(function* push(
  peers: readonly Peer[],
  room: RoomData,
  now: DateTime.Utc,
  changed: boolean,
  sender?: Peer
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

export const makeActor = Effect.fnUntraced(function* makeActor(
  name: string,
  storage: RoomStorage,
  sockets: Effect.Effect<readonly Peer[]>
) {
  const broker = yield* Config.Redacted("RIVET_TOKEN").pipe(
    Effect.flatMap(proof),
    Effect.provide(Digest.layerWebCrypto),
    Effect.orDie
  );

  const lock = yield* Semaphore.make(1);

  // Why: Rivet removes a peer from the registry before delivering its queued frames and close in order.
  const attached = yield* Ref.make(HashSet.empty<string>());

  const commit = Effect.fnUntraced(
    function* commit(operation: Operation, closing?: Peer) {
      if (!Schema.is(Code)(name)) {
        return "Invalid input" as const;
      }

      const code = name;

      // Why: Changing attachments before taking the lock would invalidate earlier queued frames.
      if (closing) {
        const closed = socketId(closing);
        yield* Ref.update(
          attached,
          HashSet.filter((id) => id !== closed)
        );
      }

      const peers = yield* sockets;

      const live = [
        ...peers.flatMap((peer) => socketId(peer) ?? []),
        ...(yield* Ref.get(attached)),
      ];

      if (operation && "command" in operation) {
        live.push(operation.socket);
      }

      const write = Effect.gen(function* write() {
        const raw = yield* storage.get("room");

        const previous =
          raw === undefined
            ? undefined
            : yield* Schema.decodeUnknownEffect(Room)(raw);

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

        const room = yield* reconcile(previous ?? empty("new", now), now, live);

        const reconciled = {
          ...room,
          revision:
            room.revision + Number(!Equal.equals(previous?.game, room.game)),
        };

        const output = yield* apply(storage, reconciled, operation, now, code);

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
          // Why: A new host can reclaim the code before the expired room's alarm runs.
          if (previous && expired(room.game)) {
            yield* storage.deleteAll();
          }

          yield* storage.put("room", yield* Schema.encodeEffect(Room)(saved));
          const wake = alarmFor(saved);

          if (wake !== (yield* storage.getAlarm())) {
            yield* storage.setAlarm(wake);
          }
        }

        return { room: saved, now, changed, reply: output.reply };
      });

      // Invariant: Rivet must roll back a failed plan before any reply or broadcast.
      const result = yield* storage.transaction(write).pipe(Effect.orDie);

      const sender = operation?.sender;

      if (sender && Schema.is(Receipt)(result.reply)) {
        yield* sender.send(yield* encode(result.reply).pipe(Effect.orDie));
      }

      if (operation && "digest" in operation && !result.reply) {
        operation.sender.serializeAttachment(operation.socket);
        yield* Ref.update(attached, HashSet.add(operation.socket));
      }

      let recipients = peers;

      if (sender && Schema.is(Failure)(result.reply)) {
        yield* Schema.is(Schema.Literal("Too many attempts"))(result.reply)
          ? sender.close(1013, "Too many commands")
          : sender.close(4003, "Admission denied");

        // Why: The registry snapshot predates the close, including on idle expiry.
        recipients = peers.filter((peer) => peer !== sender);
      }

      if ("room" in result) {
        yield* Ref.update(
          attached,
          HashSet.filter((id) =>
            result.room.seats.some((seat) => seat.socket === id)
          )
        );
        yield* push(
          recipients,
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
      admission(request.success, credential, yield* random.uuidV4())
    );

    return Schema.is(Grant)(reply) || Schema.is(Failure)(reply)
      ? reply
      : ("Try again" as const);
  }, Effect.provide(SecureRandom.layerWebCrypto));

  const webSocketMessage = Effect.fnUntraced(function* message(
    socket: Peer,
    data: string | Uint8Array
  ) {
    if (!Schema.is(Schema.String)(data) || data.length > 1024) {
      yield* socket.close(1009);

      return;
    }

    const id = socketId(socket);

    if (id) {
      const parsed = Schema.decodeResult(commandJson)(data);

      if (Result.isFailure(parsed)) {
        yield* socket.close(1008);

        return;
      }

      yield* commit(input(socket, id, parsed.success));
    } else {
      const parsed = Schema.decodeResult(admitJson)(data);

      if (Result.isFailure(parsed)) {
        yield* socket.close(4003);

        return;
      }

      const random = yield* SecureRandom.SecureRandom;
      yield* commit(
        first(
          socket,
          yield* random.uuidV4(),
          yield* hash(parsed.success.ticket)
        )
      );
    }
  }, Effect.provide(cryptoLayer));

  const refresh = () => commit(undefined).pipe(Effect.asVoid);

  const webSocketClose = (socket: Peer) =>
    commit(undefined, socket).pipe(Effect.asVoid);

  return {
    admit,
    webSocketMessage,
    webSocketClose,
    webSocketError: refresh,
    alarm: refresh,
  };
});

export const actor = Effect.gen(function* actor() {
  const state = yield* Rivet.DurableObjectState;

  const handlers = yield* makeActor(
    state.id.name,
    state.storage,
    state.getWebSockets()
  );

  // Invariant: A timeout cannot close a socket midway through its admission transaction.
  const pending = new WeakMap<
    Peer,
    (task: Effect.Effect<void>) => Effect.Effect<true | undefined>
  >();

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
    const done = yield* Deferred.make<undefined>();
    const lock = yield* Semaphore.make(1);

    const settle = (task: Effect.Effect<void>) =>
      lock.withPermit(
        Effect.gen(function* settleAdmission() {
          if (!pending.has(socket)) {
            return;
          }

          // Invariant: Once published, the attachment survives interrupted board delivery.
          yield* task.pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* retireDeadline() {
                if (Exit.isSuccess(exit) || socketId(socket)) {
                  pending.delete(socket);
                  yield* Deferred.succeed(done, undefined);
                }
              })
            )
          );

          return true as const;
        })
      );

    pending.set(socket, settle);
    yield* state.waitUntil(
      Deferred.await(done).pipe(
        Effect.timeoutOrElse({
          duration: "5 seconds",
          orElse: () => settle(socket.close(4003, "Admission timeout")),
        })
      )
    );

    return response;
  });

  const webSocketMessage = Effect.fnUntraced(function* onMessage(
    socket: Peer,
    data: string | Uint8Array
  ) {
    const task = handlers.webSocketMessage(socket, data);

    const settle = pending.get(socket);

    if (settle && (yield* settle(task))) {
      return;
    }

    // Why: A pipelined frame may have waited behind the successful ticket.
    if (socketId(socket)) {
      yield* task;
    }
  });

  const webSocketClose = Effect.fnUntraced(function* onClose(socket: Peer) {
    const settle = pending.get(socket);

    if (settle) {
      yield* settle(Effect.void);
    }

    yield* handlers.webSocketClose(socket);
  });

  return { ...handlers, fetch, webSocketMessage, webSocketClose };
}).pipe(Effect.withSpan("Rooms.actor"));
