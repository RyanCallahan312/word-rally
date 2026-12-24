import * as Cloudflare from "@alchemy.run/cloudflare";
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
import type { RuntimeContext } from "alchemy/RuntimeContext";
import {
  Context,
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

import { hash } from "#rooms/broker";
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

export type Peer = Pick<
  Cloudflare.WebSocket,
  "send" | "close" | "serializeAttachment"
> &
  Readonly<Record<"ws", Pick<Cloudflare.WebSocket["ws"], "readyState">>> & {
    readonly deserializeAttachment: () => string | null;
  };

const socketId = (socket: Peer) => socket.deserializeAttachment();

const hasSocket = (socket: Peer) => {
  const id = socketId(socket);

  return id !== null && id !== "";
};

const isOpen = (socket: Peer) => socket.ws.readyState === 1;

const rejected = (failure: FailureData) => ({ reply: failure });

const admission = (
  code: typeof Code.Type,
  request: AdmissionData,
  credential: string,
  ticket: string
) => ({ code, request, credential, ticket });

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
  now: DateTime.Utc
) {
  const { code, request, credential, ticket } = operation;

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
  now: DateTime.Utc
) {
  if (!operation) {
    return answered(room);
  }

  if ("request" in operation) {
    return yield* initialize(operation, room, now);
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

    if (!(key !== null && key !== "" && isOpen(peer))) {
      continue;
    }

    if (expired(room.game)) {
      yield* peer.send(frame);
      yield* peer.close(1000, "Expired");
    } else if (!room.seats.some((s) => s.socket === key)) {
      yield* peer.close(4001, "Replaced");
    } else if (changed || peer.ws === sender?.ws) {
      yield* peer.send(frame);
    }
  }
});

// Compat: workerd forbids deleteAll in a transaction; reclaim must roll back with the new room.
const clearReceipts = Effect.fnUntraced(function* clearReceipts(
  storage: RoomStorage
) {
  const limit = 128;

  while (true) {
    const rows = yield* storage.list({ prefix: "receipt/", limit });

    if (rows.size) {
      yield* storage.delete([...rows.keys()]);
    }

    if (rows.size < limit) {
      return;
    }
  }
});

export const makeActor = Effect.fnUntraced(function* makeActor(
  storage: RoomStorage,
  sockets: Effect.Effect<readonly Peer[], never, RuntimeContext>
) {
  const lock = yield* Semaphore.make(1);
  const crypto = yield* Effect.scoped(Layer.build(cryptoLayer));

  // Invariant: Restore on wake and keep queued frames bound through registry removal until close.
  const attached = yield* Ref.make(
    HashSet.fromIterable(
      (yield* sockets).flatMap((peer) => socketId(peer) ?? [])
    )
  );

  const commit = Effect.fnUntraced(
    function* commit(operation: Operation, closing?: Peer) {
      // Why: Changing attachments before taking the lock would invalidate earlier queued frames.
      if (closing) {
        const closed = socketId(closing);
        yield* Ref.update(
          attached,
          HashSet.filter((id) => id !== closed)
        );
      }

      const peers = (yield* sockets).filter((peer) => peer.ws !== closing?.ws);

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

        const output = yield* apply(storage, reconciled, operation, now);

        const changed = !Equal.equals(previous?.game, output.room.game);

        const revision = Math.max(
          output.room.revision,
          (previous?.revision ?? 0) + Number(changed)
        );

        const saved = { ...output.room, revision };

        if (expired(saved.game)) {
          yield* storage.deleteAlarm();
          yield* storage.delete(["room"]);
        } else {
          // Why: A new host can reclaim the code before the expired room's alarm runs.
          if (previous && expired(room.game)) {
            yield* clearReceipts(storage);
          }

          yield* storage.put("room", yield* Schema.encodeEffect(Room)(saved));
          const wake = alarmFor(saved);

          if (wake !== (yield* storage.getAlarm())) {
            yield* storage.setAlarm(wake);
          }
        }

        return { room: saved, now, changed, reply: output.reply };
      });

      // Invariant: SQLite must commit the room, receipts and alarm before publication.
      const result = yield* storage.transaction(write).pipe(Effect.orDie);

      if ("room" in result && expired(result.room.game)) {
        yield* storage.deleteAll();
      }

      const sender = operation?.sender;

      if (sender && isOpen(sender) && Schema.is(Receipt)(result.reply)) {
        yield* sender.send(yield* encode(result.reply).pipe(Effect.orDie));
      }

      if (operation && "digest" in operation && result.reply === undefined) {
        operation.sender.serializeAttachment(operation.socket);
        yield* Ref.update(attached, HashSet.add(operation.socket));
      }

      let recipients = peers;

      if (sender && Schema.is(Failure)(result.reply)) {
        yield* Schema.is(Schema.Literal("Too many attempts"))(result.reply)
          ? sender.close(1013, "Too many commands")
          : sender.close(4003, "Admission denied");

        // Why: The registry snapshot predates the close, including on idle expiry.
        recipients = peers.filter((peer) => peer.ws !== sender.ws);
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
    (task) => task.pipe(lock.withPermits(1), Effect.provide(crypto))
  );

  const admit = Effect.fn("GameRoom.admit")(function* admit(
    code: string,
    raw: AdmissionData
  ) {
    const request = Schema.decodeResult(Admission)(raw);

    if (!Schema.is(Code)(code) || Result.isFailure(request)) {
      return "Invalid input" as const;
    }

    const random = yield* SecureRandom.SecureRandom;

    const credential = Admission.guards.Resume(request.success)
      ? request.success.credential
      : yield* random.uuidV4();

    const reply = yield* commit(
      admission(code, request.success, credential, yield* random.uuidV4())
    );

    return Schema.is(Grant)(reply) || Schema.is(Failure)(reply)
      ? reply
      : ("Try again" as const);
  }, Effect.provide(crypto));

  const webSocketMessage = Effect.fnUntraced(function* message(
    socket: Peer,
    data: string | ArrayBuffer | Uint8Array
  ) {
    if (!Schema.is(Schema.String)(data) || data.length > 1024) {
      yield* socket.close(1009, "Expected a short text frame");

      return;
    }

    const id = socketId(socket);

    if (id !== null && id !== "") {
      const parsed = Schema.decodeResult(commandJson)(data);

      if (Result.isFailure(parsed)) {
        yield* socket.close(1008, "Invalid command");

        return;
      }

      yield* commit(input(socket, id, parsed.success));
    } else {
      const parsed = Schema.decodeResult(admitJson)(data);

      if (Result.isFailure(parsed)) {
        yield* socket.close(4003, "Invalid ticket");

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
  }, Effect.provide(crypto));

  const refresh = () => commit(undefined).pipe(Effect.asVoid);

  const webSocketClose = (socket: Peer) =>
    commit(undefined, socket).pipe(Effect.asVoid);

  const canUpgrade = lock.withPermit(
    Effect.gen(function* canUpgrade() {
      const raw = yield* storage.get("room");

      if (raw === undefined) {
        return false;
      }

      const room = yield* Schema.decodeUnknownEffect(Room)(raw);
      const current = yield* reconcile(room, yield* DateTime.now, []);

      return !expired(current.game);
    }).pipe(Effect.orDie)
  );

  return {
    canUpgrade,
    admit,
    webSocketMessage,
    webSocketClose,
    webSocketError: webSocketClose,
    alarm: refresh,
  };
});

export const SocketUpgrade = Context.Reference<
  Effect.Effect<
    readonly [HttpServerResponse.HttpServerResponse, Peer],
    never,
    Cloudflare.DurableObjectState | RuntimeContext
  >
>("Rooms.SocketUpgrade", { defaultValue: () => Cloudflare.upgrade() });

export const actor = Effect.gen(function* actor() {
  const state = yield* Cloudflare.DurableObjectState;

  const { canUpgrade, ...handlers } = yield* makeActor(
    state.storage,
    state.getWebSockets()
  );

  // Invariant: A timeout cannot close a socket midway through its admission transaction.
  // Alchemy wraps the same native socket anew for each callback.
  const pending = new WeakMap<
    Peer["ws"],
    (
      task: Effect.Effect<void, never, RuntimeContext>
    ) => Effect.Effect<boolean, never, RuntimeContext>
  >();

  const fetch = Effect.gen(function* upgrade() {
    const request = yield* HttpServerRequest.HttpServerRequest;

    if (
      !Schema.is(Schema.Literal("GET"))(request.method) ||
      request.url !== "/socket" ||
      !Schema.is(Schema.Literal("websocket"))(
        request.headers["upgrade"]?.toLowerCase()
      )
    ) {
      return HttpServerResponse.empty({ status: 404 });
    }

    if (!(yield* canUpgrade)) {
      return HttpServerResponse.jsonUnsafe("Unknown room", {
        status: 404,
        headers: { "cache-control": "no-store" },
      });
    }

    const upgradeSocket = yield* SocketUpgrade;
    const [response, socket] = yield* upgradeSocket;
    const done = yield* Deferred.make<undefined>();
    const lock = yield* Semaphore.make(1);

    const settle = (task: Effect.Effect<void, never, RuntimeContext>) =>
      lock.withPermit(
        Effect.gen(function* settleAdmission() {
          if (!pending.has(socket.ws)) {
            return false;
          }

          // Invariant: Once published, the attachment survives interrupted board delivery.
          yield* task.pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* retireDeadline() {
                if (Exit.isSuccess(exit) || hasSocket(socket)) {
                  pending.delete(socket.ws);
                  yield* Deferred.succeed(done, undefined);
                }
              })
            )
          );

          return true;
        })
      );

    pending.set(socket.ws, settle);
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
    data: string | ArrayBuffer | Uint8Array
  ) {
    const task = handlers.webSocketMessage(socket, data);

    const settle = pending.get(socket.ws);

    if (settle && (yield* settle(task))) {
      return;
    }

    // Why: A pipelined frame may have waited behind the successful ticket.
    if (hasSocket(socket)) {
      yield* task;
    }
  });

  const disconnect = Effect.fnUntraced(function* disconnect(socket: Peer) {
    const settle = pending.get(socket.ws);

    if (settle) {
      yield* settle(Effect.void);
    }

    yield* handlers.webSocketClose(socket);
  });

  // Compat: This Worker's compatibility date predates automatic close replies.
  const webSocketClose = (socket: Peer) =>
    disconnect(socket).pipe(
      Effect.ensuring(socket.close(1000, "Disconnected"))
    );

  return {
    ...handlers,
    fetch,
    webSocketMessage,
    webSocketClose,
    webSocketError: disconnect,
  };
}).pipe(Effect.withSpan("Rooms.actor"));
