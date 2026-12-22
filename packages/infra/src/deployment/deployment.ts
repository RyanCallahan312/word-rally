import { Stack } from "alchemy";
import { Stage } from "alchemy/Stage";
import { localState } from "alchemy/State";
import { Config, ConfigProvider, Effect, Predicate } from "effect";

import { checkHostname, cloudflare, Gateway } from "#cloudflare/cloudflare";
import { stackName, targetFor } from "#deployment/target";
import { GameRoom } from "#rooms/rooms";

export const preflight = checkHostname;

export const deploymentStack = (check: typeof preflight) =>
  Stack(
    stackName,
    { providers: cloudflare, state: localState() },
    Effect.gen(function* deploy() {
      const target = yield* targetFor(yield* Stage);
      yield* check(target);
      yield* Gateway;

      return {
        stage: target.stage,
        url: target.url,
        worker: target.worker,
        room: GameRoom.LogicalId,
      };
    }).pipe(
      // Compat: Alchemy only accepts ConfigError during stack compilation.
      Effect.mapError((cause) =>
        Predicate.isTagged(cause, "ConfigError")
          ? cause
          : new Config.ConfigError(
              new ConfigProvider.SourceError({ message: cause.message, cause })
            )
      )
    )
  );
