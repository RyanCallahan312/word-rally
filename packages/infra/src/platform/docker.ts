import { Config, Effect, Redacted, Schema } from "effect";

import { readCommand } from "#platform/command";

export class DockerUnavailable extends Schema.TaggedError<
  DockerUnavailable,
  { readonly brand: unique symbol }
>()("DockerUnavailable", {
  cause: Schema.Redacted(Schema.Unknown),
}) {
  override readonly message =
    "Start a Linux Docker engine or run podman machine start.";
}

const unavailable = (cause?: unknown) =>
  new DockerUnavailable({ cause: Redacted.make(cause) });

const Linux = Schema.Literal("linux");

const dockerConfig = Config.all({
  host: Config.String("DOCKER_HOST").pipe(Config.withDefault("")),
  context: Config.String("DOCKER_CONTEXT").pipe(Config.withDefault("")),
});

// Why: Rivet invokes Docker. Respect the caller's engine before trying Podman.
export const dockerEnvironment = Effect.fn("Docker.environment")(
  function* dockerEnvironment(read: typeof readCommand = readCommand) {
    const { host, context } = yield* dockerConfig;

    if (host || context) {
      return {};
    }

    const version = ["version", "--format", "{{.Server.Os}}"];

    const daemon = yield* read("docker", version).pipe(
      Effect.orElseSucceed(() => "")
    );

    if (Schema.is(Linux)(daemon)) {
      return {};
    }

    const pipe = yield* read("podman", [
      "machine",
      "inspect",
      "--format",
      "{{.ConnectionInfo.PodmanPipe.Path}}",
    ]).pipe(Effect.mapError(unavailable));

    if (!pipe) {
      return yield* unavailable();
    }

    const socket = `npipe://${pipe.replaceAll("\\", "/")}`;

    yield* read("docker", ["--host", socket, ...version]).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Linux)),
      Effect.mapError(unavailable)
    );

    // Compat: The built image must be visible to Rivet's subsequent docker image save.
    return { DOCKER_HOST: socket, DOCKER_BUILDKIT: "0" };
  }
);
