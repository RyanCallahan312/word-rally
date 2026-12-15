import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BunRuntime, BunServices } from "@effect/platform-bun";
import stryker from "@stryker-mutator/core/package.json" with { type: "json" };
import { Effect, FileSystem, Path, Runtime, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import config from "../stryker.config.json" with { type: "json" };

// The root bunfig puts a temporary Node alias on PATH. Stryker needs actual
// Node workers. Keep the normal Bun runtime for every other project command.
const searchPath = process.env["PATH"]
  ?.split(path.delimiter)
  .filter((dir) => !path.basename(dir).startsWith("bun-node-"))
  .join(path.delimiter);

const node = searchPath && Bun.which("node", { PATH: searchPath });

if (!node) {
  throw new Error("Install Node.js 22 or newer to run Stryker.");
}

const manifest = import.meta.resolve("@stryker-mutator/core/package.json");
const cli = fileURLToPath(new URL(stryker.bin.stryker, manifest));

// Why: Static schema mutations reload a test suite. Keep that suite local
// to its owner and enforce the threshold independently in every package.
const Scope = Schema.Literals([
  "core",
  "web",
  "infra/rooms",
  "infra/cloudflare",
  "infra/rivet",
  "infra/deployment",
  "puzzle-compiler",
]);

const [first, ...rest] = Bun.argv.slice(2);

const selected =
  Schema.is(Schema.Literal("infra"))(first) || Schema.is(Scope)(first);

const scopes = selected
  ? Scope.literals.filter((scope) => scope.startsWith(first))
  : Scope.literals;

const args = selected ? rest : Bun.argv.slice(2);

class MutationFailed extends Schema.TaggedError<
  MutationFailed,
  { readonly brand: unique symbol }
>()("MutationFailed", { code: Schema.Int, scope: Scope }) {
  override get [Runtime.errorExitCode]() {
    return this.code;
  }
}

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const scopeConcurrency = scopes.length > 1 ? 2 : 1;

const workerConcurrency = Math.max(
  4,
  Math.min(16, Math.floor(availableParallelism() / scopeConcurrency))
);

const run = Effect.fn("Mutation.run")(function* run(scope: typeof Scope.Type) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const directory = yield* fs.makeTempDirectoryScoped({
    directory: ".cache",
    prefix: "mutation-",
  });

  const folder = `coverage/mutation/${scope}`;
  const file = paths.join(directory, "stryker.json");

  const prefix = `packages/${scope.replace("/", "/src/")}/`;
  const mutate = config.mutate.filter((glob) => glob.startsWith(prefix));

  if (!mutate.length) {
    return yield* new MutationFailed({ code: 1, scope });
  }

  const contents = yield* encode({
    ...config,
    concurrency: workerConcurrency,
    mutate,
    tempDirName: paths.join(directory, "stryker"),
    incrementalFile: `.cache/mutations-${scope.replace("/", "-")}.json`,
    htmlReporter: { fileName: `${folder}/index.html` },
    jsonReporter: { fileName: `${folder}/report.json` },
  });

  yield* fs.writeFileString(file, contents);

  const child = ChildProcess.make(node, [cli, "run", file, ...args], {
    env: { PATH: searchPath, WORD_RALLY_MUTATION_SCOPE: scope },
    extendEnv: true,
    stdout: "inherit",
    stderr: "inherit",
  });

  const code = yield* spawner.exitCode(child);

  if (code !== 0) {
    return yield* new MutationFailed({ code, scope });
  }
}, Effect.scoped);

BunRuntime.runMain(
  Effect.gen(function* main() {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(".cache", { recursive: true });
    yield* Effect.forEach(scopes, run, {
      concurrency: scopeConcurrency,
      discard: true,
    });
  }).pipe(Effect.provide(BunServices.layer))
);
