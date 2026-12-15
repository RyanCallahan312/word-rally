import { BunServices } from "@effect/platform-bun";
import { it, layer } from "@effect/vitest";
import { ConfigProvider, Deferred, Effect, Fiber, Redacted } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";

import { CommandError, readCommand } from "../src/platform/command.ts";
import {
  dockerEnvironment,
  DockerUnavailable,
} from "../src/platform/docker.ts";
import { container, Podman, PodmanError } from "../src/platform/podman.ts";

const token = Redacted.make("test");
const engine = "e".repeat(64);
const node = "a".repeat(64);

it.effect(
  "interrupting a command closes its scope before the caller exits",
  () =>
    Effect.gen(function* cancelCommand() {
      const started = yield* Deferred.make<undefined>();
      let released = 0;

      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* start() {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              released += 1;
            })
          );
          yield* Deferred.succeed(started, undefined);

          return yield* Effect.never;
        })
      );

      const fiber = yield* readCommand("git", ["branch"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild
      );

      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(released).toBe(1);
    })
);

it.live("rejects failed commands even when they write stdout", () =>
  Effect.gen(function* failedCommand() {
    const error = yield* readCommand(
      process.execPath,
      [
        "-e",
        "process.stdout.write('out-fixture'); process.stderr.write(process.env.TOKEN); process.exitCode = 7;",
      ],
      { TOKEN: Redacted.make("err-fixture") }
    ).pipe(Effect.flip);

    expect(error.exitCode).toBe(7);
    expect(JSON.stringify(error)).not.toContain("fixture");
  }).pipe(Effect.provide(BunServices.layer))
);

it.effect(
  "failed startup releases only containers acquired by this process",
  () =>
    Effect.gen(function* failedStartup() {
      const calls: string[][] = [];

      const conflict = new PodmanError({
        operation: "create",
        message: "name in use",
      });

      const podman = Podman.of({
        run: (operation, args) => {
          calls.push([operation, ...args]);

          return args[0] === "node"
            ? Effect.fail(conflict)
            : Effect.succeed(engine);
        },
      });

      const error = yield* Effect.gen(function* start() {
        yield* container(token, "engine");
        yield* container(token, "node");
      }).pipe(
        Effect.provideService(Podman, podman),
        Effect.scoped,
        Effect.flip
      );

      expect(error).toBe(conflict);
      expect(calls.map((call) => [call[0], call.at(-1)])).toEqual([
        ["create", "engine"],
        ["create", "node"],
        ["rm", engine],
      ]);
    })
);

it.effect("stops the node before releasing its engine network", () =>
  Effect.gen(function* shutdown() {
    const removed: string[] = [];

    const podman = Podman.of({
      run: (operation, args) => {
        if (operation === "rm") {
          removed.push(args.at(-1) ?? "");
        }

        return Effect.succeed(args[0] === "engine" ? engine : node);
      },
    });

    yield* Effect.gen(function* start() {
      yield* container(token, "engine");
      yield* container(token, "node");
    }).pipe(Effect.provideService(Podman, podman), Effect.scoped);

    expect(removed).toEqual([node, engine]);
  })
);

it.effect("never passes an invalid create response to Podman removal", () =>
  Effect.gen(function* rejectName() {
    const calls: string[] = [];

    const podman = Podman.of({
      run: (operation) => {
        calls.push(operation);

        return Effect.succeed("--all");
      },
    });

    const failure = yield* container(token, "engine").pipe(
      Effect.provideService(Podman, podman),
      Effect.scoped,
      Effect.flip
    );

    expect(failure.operation).toBe("create");
    expect(calls).toEqual(["create"]);
  })
);

layer(BunServices.layer)((test) => {
  test.effect(
    "preserves selected Docker hosts and contexts without probing the machine",
    () =>
      Effect.gen(function* selected() {
        for (const settings of [
          { DOCKER_HOST: "tcp://localhost" },
          { DOCKER_CONTEXT: "active" },
        ]) {
          const commands: string[][] = [];

          const result = yield* dockerEnvironment((command, args) => {
            commands.push([command, ...args]);

            return Effect.fail(
              new CommandError({ command, message: "Unexpected command" })
            );
          }).pipe(
            Effect.provide(
              ConfigProvider.layer(ConfigProvider.fromUnknown(settings))
            )
          );

          expect(commands).toEqual([]);
          expect(result).toEqual({});
        }
      })
  );

  test.effect(
    "only selects a Podman pipe verified by the Docker CLI as Linux",
    () =>
      Effect.gen(function* selectPipe() {
        const commands: string[][] = [];

        const probe = (os: string) =>
          dockerEnvironment((command, args) => {
            commands.push([command, ...args]);

            if (command === "podman") {
              return Effect.succeed("\\\\.\\pipe\\podman-machine-default");
            }

            return args[0] === "--host"
              ? Effect.succeed(os)
              : Effect.fail(
                  new CommandError({ command, message: "Docker is stopped" })
                );
          });

        expect(yield* probe("linux")).toEqual({
          DOCKER_HOST: "npipe:////./pipe/podman-machine-default",
          DOCKER_BUILDKIT: "0",
        });
        expect(commands.map((args) => args[0])).toEqual([
          "docker",
          "podman",
          "docker",
        ]);
        expect(yield* Effect.flip(probe("windows"))).toBeInstanceOf(
          DockerUnavailable
        );
      }).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({})))
      )
  );
});
