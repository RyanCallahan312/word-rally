import { BunRuntime } from "@effect/platform-bun";
import * as Alchemist from "alchemy/Alchemist";
import {
  Cause,
  Console,
  Effect,
  Layer,
  Redacted,
  Schema,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";

import gateway from "#cloudflare/gateway";
import { stackName } from "#deployment/target";
import { changes } from "#local/changes";
import { verifyGame } from "#local/integration";
import { devEndpoint, Local, LocalError, publishSession } from "#local/session";
import { site } from "#local/site";
import { bundle, namespace, prepare, probe, waitForRoom } from "#local/stack";
import { container, Podman, readCommand, runScript } from "#platform/platform";
import { GameRoom, poolName } from "#rooms/rooms";

const environment = process.env;

const Mode = Schema.Literals([
  "dev",
  "lan",
  "test",
  "verify",
  "bombadil",
  "e2e",
]);

const testing = Schema.is(Mode.pick(["test", "verify", "bombadil", "e2e"]));

const engine = "docker.io/rivetdev/engine:3.1.3";
const image = "localhost/word-rally-node:3.1.3";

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

const checkGateway = (connection: Local) =>
  Effect.tryPromise({
    try: async (signal) =>
      await gateway.fetch(new Request("https://localhost/health", { signal }), {
        TRANSPORT: "direct",
        RIVET_ACTOR: GameRoom.LogicalId,
        RIVET_ENDPOINT: connection.endpoint,
        RIVET_NAMESPACE: namespace,
        RIVET_POOL: poolName,
        RIVET_TOKEN: Redacted.value(connection.token),
      }),
    catch: () => new LocalError({ message: "Local gateway failed." }),
  }).pipe(
    Effect.filterOrFail(
      (response) => response.ok,
      () =>
        new LocalError({
          message: "Local gateway did not reach the PING actor.",
        })
    )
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
  const { run: podman } = yield* Podman;
  const random = yield* SecureRandom.SecureRandom;

  const connection = Local.make({
    endpoint: test ? "http://127.0.0.1:16420" : devEndpoint,
    token: Redacted.make(yield* random.uuidV4()),
  });

  const ready = probe(connection, "PING").pipe(
    waitForRoom,
    Effect.tap(() =>
      Console.log(`GameRoom PING ready at ${connection.endpoint}`)
    )
  );

  yield* Console.log("Preparing local Rivet with Podman…");
  yield* podman("build", ["--quiet", "--tag", image, "local"]);

  const { port } = new URL(connection.endpoint);

  const engineId = yield* container(
    connection.token,
    "--name",
    `${name}-engine`,
    "--publish",
    `127.0.0.1:${port}:6420`,
    "--volume",
    test ? "/var/lib/rivet" : "word-rally-data:/var/lib/rivet",
    "--env",
    "RIVET__AUTH__ADMIN_TOKEN",
    "--env",
    "RIVET__STORAGE__LOG_DIRECTORY=/var/lib/rivet",
    "--env",
    "RIVET__STORAGE__AUTO_PROVISION_PARTITIONS=true",
    "--env",
    "RIVET__OBJECT_STORAGE__PRIMARY__FILE_SYSTEM__PATH=/var/lib/rivet/objects",
    "--env",
    "RIVET__TELEMETRY__ENABLED=false",
    engine
  );

  yield* podman("start", [engineId]);
  yield* prepare(connection).pipe(Effect.timeout("60 seconds"));

  const node = yield* container(
    connection.token,
    "--name",
    `${name}-node`,
    "--network",
    `container:${engineId}`,
    "--env",
    "RIVET_TOKEN",
    "--env",
    `RIVET_ENDPOINT=${devEndpoint}`,
    "--env",
    `RIVET_NAMESPACE=${namespace}`,
    "--env",
    `RIVET_POOL=${poolName}`,
    "--env",
    `ALCHEMY_STACK_NAME=${stackName}`,
    "--env",
    "ALCHEMY_STAGE=local",
    "--env",
    "ALCHEMY_PHASE=runtime",
    image
  );

  const load = Effect.gen(function* copyNode() {
    const entry = yield* bundle;

    yield* podman("cp", [entry, `${node}:/app/node.mjs`]);
  });

  yield* load;
  yield* podman("start", [node]);
  yield* ready.pipe(
    Effect.tapError(() =>
      podman("logs", ["--tail", "20", node]).pipe(
        Effect.flatMap((logs) =>
          Console.error(
            logs.replaceAll(Redacted.value(connection.token), "<redacted>")
          )
        ),
        Effect.catch((error) => Console.error(error.message))
      )
    )
  );

  if (Schema.is(Mode.pick(["bombadil", "e2e"]))(mode)) {
    const relay = yield* site(connection, 16_352, false, true);

    return yield* Schema.is(Mode.pick(["bombadil"]))(mode)
      ? browser("test/bombadil/runner.ts", relay)
      : runScript(["--cwd", "../..", "test:e2e", relay]).pipe(
          Effect.timeout("4 minutes")
        );
  }

  const restart = podman("restart", ["--time", "5", node]).pipe(
    Effect.andThen(ready)
  );

  if (test) {
    yield* probe(connection, "TEST").pipe(Effect.timeout("15 seconds"));
    yield* checkGateway(connection);

    // Why: A second apply simulates restarting dev against a retained volume.
    yield* prepare(connection).pipe(Effect.timeout("60 seconds"));
    const direct = yield* site(connection, 16_351, false);
    const relay = yield* site(connection, 16_352, false, true);
    yield* verifyGame(direct, relay, restart);

    if (Schema.is(Mode.pick(["verify"]))(mode)) {
      yield* browser("test/e2e.ts", relay);
      yield* browser("test/campaign.ts", direct);
      yield* browser("test/matrix.ts", relay);
    }

    return;
  }

  yield* site(connection, 6351, Schema.is(Mode.pick(["lan"]))(mode));
  yield* publishSession(connection.token);

  yield* Console.log(
    "Watching actor and core sources. Try bun run dev:room ABCD in another terminal. Press Ctrl+C to stop."
  );

  yield* changes.pipe(
    Stream.runForEach(() =>
      readCommand("bun", ["run", "--cwd", "../core", "build"]).pipe(
        Effect.andThen(
          readCommand("bun", ["run", "--cwd", "../../apps/web", "build"])
        ),
        Effect.andThen(load),
        Effect.andThen(restart),
        // Why: Alchemy reports bundle errors as defects. Only interruption ends the watch.
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) => Console.error(Cause.pretty(cause))
        )
      )
    )
  );
});

const launch = Effect.fn("Local.launch")(function* launch(
  mode: typeof Mode.Type
) {
  const name = testing(mode) ? "word-rally-test" : "word-rally-dev";
  yield* useDirectories(environment, name);

  yield* run(mode, name).pipe(
    Effect.scoped,
    Effect.provide(Podman.layer.pipe(Layer.provideMerge(Alchemist.layer())))
  );
}, Effect.scoped);

export const verifyStack = launch("verify");

if (import.meta.main) {
  const mode = Mode.pick(["test", "bombadil", "e2e", "lan"]).literals.find(
    (candidate) => Bun.argv.includes(`--${candidate}`)
  );

  BunRuntime.runMain(launch(mode ?? "dev"));
}
