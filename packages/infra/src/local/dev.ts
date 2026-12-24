import { layerRuntime } from "@alchemy.run/cloudflare-runtime/core";
import {
  Credentials,
  OAuthRefreshError,
} from "@distilled.cloud/cloudflare/Credentials";
import { BunSocket } from "@effect/platform-bun";
import * as Alchemist from "alchemy/Alchemist";
import {
  Cause,
  Console,
  Effect,
  FileSystem,
  Layer,
  Path,
  Schema,
  Stream,
} from "effect";
import { FetchHttpClient } from "effect/http";

import { changes } from "#local/changes";
import { verifyGame } from "#local/integration";
import { devPort, loopback } from "#local/session";
import { lanAddress } from "#local/site";
import { accountId, serve } from "#local/stack";
import { runScript } from "#platform/platform";

export const Mode = Schema.Literals([
  "dev",
  "lan",
  "test",
  "verify",
  "bombadil",
  "e2e",
]);

const testing = Schema.is(Mode.pick(["test", "verify", "bombadil", "e2e"]));

// Why: Alchemy and its child processes consult these variables directly.
export const useDirectories = (env: NodeJS.ProcessEnv, name: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const directory = env["ALCHEMY_DIR"];
      const home = env["ALCHEMY_HOME"];
      env["ALCHEMY_DIR"] = `.cache/${name}`;
      env["ALCHEMY_HOME"] = `.cache/${name}/home`;

      return { directory, home };
    }),
    ({ directory, home }) =>
      Effect.sync(() => {
        if (directory === undefined) {
          delete env["ALCHEMY_DIR"];
        } else {
          env["ALCHEMY_DIR"] = directory;
        }

        if (home === undefined) {
          delete env["ALCHEMY_HOME"];
        } else {
          env["ALCHEMY_HOME"] = home;
        }
      })
  );

const browser = (script: string, origin: string) =>
  runScript(["--cwd", "../../apps/web", script, origin]).pipe(
    Effect.timeout("4 minutes")
  );

const run = Effect.fn("Local.run")(function* runLocal(
  mode: typeof Mode.Type,
  name: string
) {
  const test = testing(mode);

  const host = Schema.is(Mode.pick(["lan"]))(mode)
    ? yield* lanAddress()
    : loopback;

  const { origin, restart, reload } = yield* serve(
    host,
    test ? 0 : devPort,
    name
  );

  if (Schema.is(Mode.pick(["bombadil"]))(mode)) {
    yield* browser("test/bombadil/runner.ts", origin);

    return;
  }

  if (Schema.is(Mode.pick(["e2e"]))(mode)) {
    yield* runScript(["--cwd", "../..", "test:e2e", origin]).pipe(
      Effect.timeout("4 minutes")
    );

    return;
  }

  if (test) {
    yield* verifyGame(origin, restart);

    if (Schema.is(Mode.pick(["verify"]))(mode)) {
      yield* Effect.forEach(
        ["test/e2e.ts", "test/campaign.ts", "test/matrix.ts"],
        (script) => browser(script, origin),
        { concurrency: 3, discard: true }
      );
    }

    return;
  }

  yield* Console.log(
    "Watching Gateway, GameRoom, core and web sources. Press Ctrl+C to stop."
  );
  yield* changes.pipe(
    Stream.runForEach(() =>
      runScript(["--cwd", "../core", "build"]).pipe(
        Effect.andThen(runScript(["--cwd", "../../apps/web", "build"])),
        Effect.andThen(reload),
        // Why: Alchemy can report bundle errors as defects. Keep watching for a fix.
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) => Console.error(Cause.pretty(cause))
        )
      )
    )
  );
});

export const launch = Effect.fn("Local.launch")(function* launch(
  environment: NodeJS.ProcessEnv,
  mode: typeof Mode.Type
) {
  const test = testing(mode);
  const name = test ? "word-rally-test" : "word-rally-dev";
  yield* useDirectories(environment, name);

  const alchemy = yield* Layer.build(Alchemist.layer());

  yield* Effect.gen(function* start() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.resolve(".cache", name);

    const directory = test
      ? yield* fs.makeTempDirectoryScoped({ directory: root, prefix: "run-" })
      : root;

    const runtime = yield* Layer.build(
      layerRuntime({ api: { accountId }, storage: { directory } }).pipe(
        Layer.provideMerge(
          Layer.merge(
            FetchHttpClient.layer,
            BunSocket.layerWebSocketConstructor
          )
        )
      )
    ).pipe(
      // Safety: The runtime also supports remote bindings. Refuse any cloud credential lookup.
      Effect.provideService(
        Credentials,
        Effect.fail(
          new OAuthRefreshError({
            message: "Remote bindings are disabled for local play.",
          })
        )
      )
    );

    yield* run(mode, name).pipe(Effect.scoped, Effect.provide(runtime));
  }).pipe(Effect.scoped, Effect.provide(alchemy));
}, Effect.scoped);
