import { LocalMachine } from "@typeonce/effect-machine";
import { Effect, Option, Predicate, Schema, Stream } from "effect";

import { unavailable } from "#room/admission";
import type { Offline } from "#room/admission";
import { Events, Link, connection } from "#room/connection";
import type { Control, Input } from "#room/connection";
import { Signal } from "#room/signal";

const running = Schema.is(Schema.Literal("active"));

export const openLink = Effect.fnUntraced(function* openLink(
  receive: Stream.Stream<Input, Offline>,
  write: (action: typeof Control.Type) => Effect.Effect<void, Offline>,
  onForget: Effect.Effect<void>
) {
  const ref = yield* LocalMachine.start(connection(receive, write)).pipe(
    Effect.orDie
  );

  const sendControl = Effect.fnUntraced(function* sendControl(
    action: typeof Control.Type
  ) {
    if (!Link.matches(yield* ref.state, "Socket.Online")) {
      return yield* unavailable(false);
    }

    return yield* ref
      .send(Events.Control({ action }))
      .pipe(Effect.mapError(() => unavailable(false)));
  });

  // Why: Direct writes bypass ref.send. A failed machine can retain its last online state.
  const isOnline = ref.snapshot.pipe(
    Effect.map(
      (current) =>
        running(current.status) && Link.matches(current.state, "Socket.Online")
    )
  );

  const changes = ref.changes.pipe(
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
            yield* onForget;
          }

          return Signal.End({ reason: end.value.reason });
        }

        return snapshot.state.value.frame;
      })
    ),
    Stream.filter(Predicate.isNotNull),
    Stream.changes
  );

  return { sendControl, isOnline, changes };
});
