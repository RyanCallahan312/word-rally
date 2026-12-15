import { LocalMachine } from "@typeonce/effect-machine";
import {
  Admit,
  Command as Action,
  Message,
  Phase,
  admitJson,
  commandJson,
  messageJson,
} from "@word-rally/core/protocol";
import type {
  CommandData,
  ConnectionData,
  MessageData,
} from "@word-rally/core/protocol";
import {
  Clock,
  Context,
  Effect,
  Layer,
  Option,
  Predicate,
  Ref,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { HttpClient, HttpClientRequest, Url } from "effect/http";
import { KeyValueStore } from "effect/persistence";
import { Socket } from "effect/socket";
import { Command, Query, UiSchema } from "effect/ui";

import { Entry, Offline, Seat, request, unavailable } from "#room/admission";
import type { RequestData } from "#room/admission";
import { Events, Link, Signal, connection } from "#room/connection";
import type { Input } from "#room/connection";

export { Signal } from "#room/connection";

const sessionKey = "word-rally.room.v1";
const playing = Schema.is(Phase.pick(["Playing"]));
const closed = Schema.is(Phase.pick(["Expired"]));
const ended = Signal.is("End");
const running = Schema.is(Schema.Literal("active"));

const backoff = Schedule.min([
  Schedule.exponential("500 millis"),
  Schedule.spaced("6 seconds"),
]).pipe(
  Schedule.setInputType<Offline>(),
  Schedule.while(({ input }) => input.retryable),
  Schedule.upTo({ duration: "30 minutes" }),
  Schedule.tap(() => Query.reconnecting)
);

const latest = (
  revision: number,
  message: MessageData
): readonly [number, readonly MessageData[]] => {
  if (Message.guards.CommandResult(message)) {
    return [revision, [message]];
  }

  return message.revision > revision
    ? [message.revision, [message]]
    : [revision, []];
};

const connectionFailure = (
  failure: Offline | Socket.SocketError | Schema.SchemaError
) => {
  if (Schema.is(Offline)(failure)) {
    return failure;
  }

  return Socket.isSocketError(failure) &&
    Schema.is(Socket.SocketCloseError)(failure.reason) &&
    failure.reason.code === 4001
    ? new Offline({ reason: "Seat opened elsewhere", retryable: false })
    : unavailable(true);
};

const decodeMessage = Schema.decodeEffect(messageJson);

const writeCommand = (output: Socket.Writer) => (action: CommandData) =>
  Schema.encodeEffect(commandJson)(action).pipe(
    Effect.flatMap((data) => output.write(data)),
    Effect.mapError(connectionFailure)
  );

const start = (receive: Stream.Stream<Input, Offline>, output: Socket.Writer) =>
  LocalMachine.start(connection(receive, writeCommand(output))).pipe(
    Effect.orDie
  );

const bind = (
  output: Socket.Writer,
  ref: Effect.Success<ReturnType<typeof start>>,
  { board, time }: typeof Signal.cases.Board.Type
) => ({
  output,
  send: Effect.fnUntraced(function* send(action: CommandData) {
    if (
      action.campaign !== board.campaign ||
      ("round" in action && action.round !== board.round)
    ) {
      return yield* new Offline({ reason: "Round closed", retryable: false });
    }

    if (!Action.guards.SubmitGuess(action)) {
      if (!Link.matches(yield* ref.state, "Socket.Online")) {
        return yield* unavailable(false);
      }

      return yield* ref
        .send(Events.Control({ action }))
        .pipe(Effect.mapError(() => unavailable(false)));
    }

    if (
      !playing(board.phase) ||
      (yield* Clock.currentTimeMillis) >= time + board.end - board.now
    ) {
      return yield* new Offline({ reason: "Round closed", retryable: false });
    }

    // Why: Direct writes bypass ref.send. A failed machine can retain its last online state.
    const current = yield* ref.snapshot;

    if (
      !running(current.status) ||
      !Link.matches(current.state, "Socket.Online")
    ) {
      return yield* unavailable(false);
    }

    yield* writeCommand(output)(action);
  }),
});

const make = Effect.fnUntraced(function* make(origin: string) {
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl(origin))
  );

  const open = yield* Socket.WebSocketConstructor;
  const writer = yield* Ref.make(Option.none<ReturnType<typeof bind>>());

  const seats = KeyValueStore.toSchemaStore(
    yield* KeyValueStore.KeyValueStore,
    Seat
  );

  const saved = yield* seats.get(sessionKey).pipe(
    Effect.orElseSucceed(() => Option.none<typeof Seat.Type>()),
    Effect.flatMap(Ref.make)
  );

  const canResume = (code: string) =>
    Ref.get(saved).pipe(
      Effect.map(Option.exists((seat) => !code || seat.code === code))
    );

  // Invariant: a late close can only clear the exact grant this watch owns.
  const forget = (owned: Option.Option<typeof Seat.Type>) =>
    Ref.modify(saved, (current) =>
      current === owned ? [true, Option.none()] : [false, current]
    ).pipe(
      Effect.flatMap((cleared) =>
        cleared ? seats.remove(sessionKey) : Effect.void
      ),
      Effect.ignore
    );

  const connect = Effect.fnUntraced(function* connect(
    grant: ConnectionData,
    owned: Option.Option<typeof Seat.Type>
  ) {
    const url = yield* Url.fromString(
      grant.url,
      origin.replace("http", "ws")
    ).pipe(
      Effect.fromResult,
      Effect.mapError(() => unavailable(false))
    );

    // Invariant: each socket consumes a one-use ticket. Only a new admission can reconnect.
    const socket = yield* Socket.fromWebSocket(
      Effect.acquireRelease(
        Effect.try({
          try: () => open(url.href, [...grant.protocols]),
          catch: (cause) =>
            new Socket.SocketError({
              reason: new Socket.SocketOpenError({ kind: "Unknown", cause }),
            }),
        }),
        (peer) => Effect.sync(() => peer.close(1000))
      ),
      { openTimeout: "12 seconds", disableReconnects: true }
    );

    const read = yield* Socket.readerString(socket);
    const output = yield* socket.writer;
    yield* Effect.addFinalizer(() =>
      Ref.update(
        writer,
        Option.filter((current) => current.output !== output)
      )
    );
    yield* output.write(
      yield* Schema.encodeEffect(admitJson)(
        Admit.make({ ticket: grant.ticket })
      )
    );

    const interpret = Effect.fnUntraced(function* interpret(
      message: MessageData
    ) {
      if (Message.guards.CommandResult(message)) {
        return Signal.Answer({ receipt: message });
      }

      if (closed(message.phase)) {
        return Signal.End({ reason: "Room closed" });
      }

      return Signal.Board({
        board: message,
        code: grant.code,
        player: grant.player,
        time: yield* Clock.currentTimeMillis,
      });
    });

    const receive = Stream.fromPull(Effect.succeed(read)).pipe(
      Stream.mapEffect((text) => decodeMessage(text)),
      Stream.mapAccum(() => -1, latest),
      Stream.mapEffect(interpret),
      Stream.mapError(connectionFailure)
    );

    const ref = yield* start(receive, output);

    return ref.changes.pipe(
      Stream.mapEffect((snapshot) =>
        Effect.gen(function* change() {
          if ("cause" in snapshot) {
            return yield* Effect.failCause(snapshot.cause).pipe(Effect.orDie);
          }

          const lost = Link.get(snapshot.state, "Disconnected");

          if (Option.isSome(lost)) {
            return yield* lost.value.failure;
          }

          const end = Link.get(snapshot.state, "Ended");

          if (Option.isSome(end)) {
            if (end.value.forget) {
              yield* forget(owned);
            }

            return Signal.End({ reason: end.value.reason });
          }

          return snapshot.state.value.frame;
        })
      ),
      Stream.filter(Predicate.isNotNull),
      Stream.changes,
      Stream.tap((signal) =>
        Signal.is("Board")(signal)
          ? Ref.set(writer, Option.some(bind(output, ref, signal)))
          : Effect.void
      ),
      Stream.takeUntil(ended)
    );
  });

  const attempt = Effect.fnUntraced(function* attempt(
    entry: RequestData,
    active: typeof saved
  ) {
    const grant = yield* request(client, entry, yield* Ref.get(active));

    const next = Seat.make({
      code: grant.code,
      credential: grant.credential,
    });

    // Why: retain the live seat for reconnects even when this browser blocks storage.
    const owned = Option.some(next);
    yield* Ref.set(active, owned);
    yield* Ref.set(saved, owned);
    yield* seats.set(sessionKey, next).pipe(Effect.ignore);

    return yield* connect(grant, owned);
  });

  const frames = Effect.fnUntraced(function* frames(entry: RequestData) {
    // Invariant: fresh admissions cannot resume or evict another room's seat.
    const active = yield* Ref.make(
      Entry.guards.Restore(entry)
        ? yield* Ref.get(saved)
        : Option.none<typeof Seat.Type>()
    );

    const clear = Ref.get(active).pipe(Effect.flatMap(forget));

    return Stream.unwrap(attempt(entry, active)).pipe(
      Stream.mapError(connectionFailure),
      Stream.retry(backoff),
      Stream.catch(({ reason, retryable }) =>
        Stream.fromEffect(
          Effect.as(retryable ? Effect.void : clear, Signal.End({ reason }))
        )
      )
    );
  });

  // Why: the query needs an initial value to mark as waiting before the first board.
  const watch = (entry: RequestData) =>
    Stream.concat(
      Stream.succeed(Signal.Connecting()),
      Stream.unwrap(frames(entry))
    ).pipe(Stream.withSpan("Room.frames"));

  const send = Effect.fn("Room.send")(function* send(action: CommandData) {
    const active = yield* Ref.get(writer).pipe(
      Effect.flatMap(Effect.fromOption(() => unavailable(false)))
    );

    yield* active.send(action);
  });

  return { canResume, watch, send };
});

class Session extends Context.Service<
  Session,
  Effect.Success<ReturnType<typeof make>>
>()("web/Session") {
  static readonly make = make;

  static readonly layer = (origin: string) =>
    Layer.effect(this, this.make(origin));
}

export const canResume = (code: string) =>
  Session.use((session) => session.canResume(code));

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
  Sent: {
    id: Schema.String,
    ok: Schema.Boolean,
    reason: Schema.optional(Schema.String),
  },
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
              onFailure: ({ reason }) =>
                Sent.Sent({ id: action.id, ok: false, reason }),
              onSuccess: () => Sent.Sent({ id: action.id, ok: true }),
            })
          )
    )
  );
}

export const services = (origin: string) =>
  Layer.merge(Frames.layer, Send.layer).pipe(
    Layer.provideMerge(Session.layer(origin))
  );
