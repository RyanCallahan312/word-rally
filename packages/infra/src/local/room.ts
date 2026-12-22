import { BunRuntime } from "@effect/platform-bun";
import { Console, Effect } from "effect";
import { FetchHttpClient } from "effect/http";

import { devPort, health, loopback } from "#local/session";

const origin = `http://${loopback}:${devPort}`;

BunRuntime.runMain(
  health(origin).pipe(
    Effect.andThen(Console.log(`Gateway and GameRoom ready at ${origin}`)),
    Effect.provide(FetchHttpClient.layer)
  )
);
