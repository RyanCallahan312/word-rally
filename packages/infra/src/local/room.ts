import { BunFileSystem, BunRuntime } from "@effect/platform-bun";
import { Console, Effect, Schema } from "effect";

import { LocalError, readSession } from "#local/session";
import { probe } from "#local/stack";

const code = Bun.argv.at(2)?.toUpperCase();

const RoomCode = Schema.String.check(Schema.isPattern(/^[A-Z]{4}$/u)).pipe(
  Schema.brand("RoomCode")
);

const check = Effect.gen(function* queryRoom() {
  const room = yield* Schema.decodeUnknownEffect(RoomCode)(code).pipe(
    Effect.catchTag("SchemaError", () =>
      Effect.fail(new LocalError({ message: "Usage: bun run dev:room ABCD" }))
    )
  );

  const local = yield* readSession();
  const info = yield* probe(local, room).pipe(Effect.timeout("15 seconds"));

  yield* Console.log(info);
});

BunRuntime.runMain(check.pipe(Effect.provide(BunFileSystem.layer)));
