import {
  Admission,
  AdmissionResponse,
  Admit,
  Code,
  Command as Action,
  Connection,
  Failure,
  Message,
  Receipt,
  Snapshot,
  admitJson,
  commandJson,
  messageJson,
} from "@starter/core/protocol";
import type { CommandData, ConnectionData } from "@starter/core/protocol";
import type { Cause } from "effect";
import {
  Clock,
  Context,
  Effect,
  Layer,
  Queue,
  Ref,
  Result,
  Schema,
  Stream,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { Socket } from "effect/socket";
import { Command, Query, UiSchema } from "effect/ui";

export const Entry = Schema.Struct({
  code: Schema.String,
  name: Schema.String,
  restore: Schema.Boolean,
  index: Schema.Int,
});

type RequestData = typeof Entry.Type;

export const Signal = UiSchema.TaggedEnum({
  Board: {
    board: Snapshot,
    code: Code,
    player: Schema.NullOr(Schema.String),
    time: Schema.Int,
  },
  Answer: { receipt: Receipt },
  Retry: { attempt: Schema.Int },
  End: { reason: Schema.String },
});

const sessionKey = "word-rally.room.v1";
const Seat = Schema.Struct({ code: Code, credential: Schema.NonEmptyString });
const seatJson = Schema.fromJsonString(Seat);

export const loadSeat = (storage: Storage) => {
  const raw = storage.getItem(sessionKey);
  const parsed = Schema.decodeUnknownResult(seatJson)(raw);

  return Result.isSuccess(parsed) ? parsed.success : undefined;
};

class Offline extends Schema.TaggedError<
  Offline,
  { readonly brand: unique symbol }
>()("Offline", { reason: Schema.String }) {}

const transient = () => new Offline({ reason: "Could not reach the room" });

const entryAction = (entry: RequestData, seat?: typeof Seat.Type) => {
  if (seat) {
    return Admission.cases.Resume.make({ credential: seat.credential });
  }

  return entry.code
    ? Admission.cases.Join.make({ name: entry.name })
    : Admission.cases.Create.make({});
};

const request = Effect.fn("Room.admission")(
  function* request(
    origin: string,
    entry: RequestData,
    seat?: typeof Seat.Type
  ) {
    const code = seat?.code ?? entry.code;
    const path = code ? `/api/rooms/${code}/admissions` : "/api/rooms";

    const body = entryAction(entry, seat);

    const req = yield* HttpClientRequest.post(origin + path).pipe(
      HttpClientRequest.bodyJson(body)
    );

    const grant = yield* HttpClient.execute(req).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(AdmissionResponse)),
      Effect.timeout("20 seconds")
    );

    if (!Schema.is(Connection)(grant)) {
      return yield* new Offline({ reason: grant });
    }

    return grant;
  },
  (task) =>
    task.pipe(
      Effect.mapError((cause) =>
        cause instanceof Offline ? cause : transient()
      )
    )
);

const ended = Schema.is(
  Failure.pick(["Expired", "Unknown room", "Unauthorized"])
);

const left = Schema.is(Schema.Literal("Left"));
const closed = Schema.is(Schema.Literal("Expired"));

const make = Effect.fnUntraced(function* make(
  origin: string,
  storage: Storage
) {
  const writer = yield* Ref.make<Socket.Writer | undefined>(undefined);

  const watch = (entry: RequestData) =>
    Stream.unwrap(
      Effect.gen(function* subscribe() {
        const queue = yield* Queue.bounded<typeof Signal.Type, Cause.Done>(16);
        yield* Effect.gen(function* listen() {
          const finish = Effect.fnUntraced(function* finish(reason: string) {
            storage.removeItem(sessionKey);
            yield* Queue.offer(queue, Signal.End({ reason }));
            yield* Queue.end(queue);
          });

          let seat = entry.restore ? loadSeat(storage) : undefined;
          let attempts = 0;

          const session = Effect.fnUntraced(function* session(
            grant: ConnectionData
          ) {
            const url = new URL(grant.url, origin.replace("http", "ws"));

            const socket = yield* Socket.makeWebSocket(url.href, {
              protocols: [...grant.protocols],
              openTimeout: "12 seconds",
            });

            const reader = yield* socket.reader;
            const output = yield* socket.writer;
            yield* Effect.addFinalizer(() =>
              Ref.update(writer, (current) =>
                current === output ? undefined : current
              )
            );
            yield* output.write(
              yield* Schema.encodeEffect(admitJson)(
                Admit.make({ version: 1, ticket: grant.ticket })
              )
            );
            let revision = -1;

            while (true) {
              for (const frame of yield* reader.pull) {
                const text = Schema.is(Schema.String)(frame)
                  ? frame
                  : new TextDecoder().decode(frame);

                const message = yield* Schema.decodeEffect(messageJson)(text);

                if (Message.guards.CommandResult(message)) {
                  if (left(message.outcome)) {
                    return yield* finish("");
                  }

                  yield* Queue.offer(
                    queue,
                    Signal.Answer({ receipt: message })
                  );
                } else if (message.revision > revision) {
                  if (closed(message.phase)) {
                    return yield* finish("Room closed");
                  }

                  ({ revision } = message);
                  attempts = 0;
                  yield* Ref.set(writer, output);
                  yield* Queue.offer(
                    queue,
                    Signal.Board({
                      board: message,
                      code: grant.code,
                      player: grant.player,
                      time: yield* Clock.currentTimeMillis,
                    })
                  );
                }
              }
            }
          }, Effect.scoped);

          while (true) {
            const joined = yield* Effect.result(request(origin, entry, seat));

            if (Result.isSuccess(joined)) {
              const { success: grant } = joined;
              seat = Seat.make({
                code: grant.code,
                credential: grant.credential,
              });

              const saved = yield* Schema.encodeEffect(seatJson)(seat).pipe(
                Effect.orDie
              );

              storage.setItem(sessionKey, saved);
              const connected = yield* Effect.result(session(grant));

              if (Result.isSuccess(connected)) {
                return;
              }

              const { failure: error } = connected;

              if (
                Socket.isSocketError(error) &&
                error.reason instanceof Socket.SocketCloseError &&
                error.reason.code === 4001
              ) {
                return yield* finish("Seat opened elsewhere");
              }
            } else if (!seat || ended(joined.failure.reason)) {
              return yield* finish(joined.failure.reason);
            }

            attempts += 1;
            yield* Queue.offer(queue, Signal.Retry({ attempt: attempts }));
            yield* Effect.sleep(
              Math.min(6000, 250 * 2 ** Math.min(attempts, 5))
            );
          }
        }).pipe(Effect.forkScoped);

        return Stream.fromQueue(queue);
      })
    ).pipe(Stream.withSpan("Room.frames"));

  const send = Effect.fn("Room.send")(function* send(action: CommandData) {
    const active = yield* Ref.get(writer);

    if (!active) {
      return yield* transient();
    }

    const data = yield* Schema.encodeEffect(commandJson)(action);
    yield* active.write(data);
  });

  return { watch, send };
});

class Session extends Context.Service<
  Session,
  Effect.Success<ReturnType<typeof make>>
>()("web/Session") {}

export class Frames extends Query.StreamService<Frames>()("web/Frames", {
  args: Entry,
  success: Signal,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Session.useSync((session) => session.watch)
  );
}

export const Sent = UiSchema.TaggedEnum({
  Sent: { id: Schema.String, ok: Schema.Boolean },
});

export class Send extends Command.Service<Send>()("web/Send", {
  args: { action: Action },
  success: Sent,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Session.useSync(
      (session) =>
        ({ action }) =>
          session.send(action).pipe(
            Effect.match({
              onFailure: () => Sent.Sent({ id: action.id, ok: false }),
              onSuccess: () => Sent.Sent({ id: action.id, ok: true }),
            })
          )
    )
  );
}

export const services = (origin: string, storage: Storage) =>
  Layer.merge(Frames.layer, Send.layer).pipe(
    Layer.provide(Layer.effect(Session, make(origin, storage))),
    Layer.provide(
      Layer.merge(Socket.layerWebSocketConstructorGlobal, FetchHttpClient.layer)
    )
  );
