import { fileURLToPath } from "node:url";

import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Runtime, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { nodeChildEnv, resolveNodeBinary } from "./node-runtime.ts";

const node = resolveNodeBinary();

const manifest = import.meta
  .resolve("@systemfsoftware/stryker-js/package.json");

const cli = fileURLToPath(new URL("dist/main.mjs", manifest));

// Why: Keep each package and infra slice isolated so mutation suites stay local
// to their owning tests and report independent scores.
const Scope = Schema.Literals([
  "core",
  "web",
  "infra/rooms",
  "infra/cloudflare",
  "infra/rivet",
  "infra/deployment",
  "infra/local",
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

const run = Effect.fn("Mutation.run")(function* run(scope: typeof Scope.Type) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const child = ChildProcess.make(node, [cli, "run", ...args], {
    env: nodeChildEnv({
      ALLOW_LOCAL_MUTATION: "1",
      WORD_RALLY_MUTATION_SCOPE: scope,
    }),
    extendEnv: true,
    stdout: "inherit",
    stderr: "inherit",
  });

  const code = yield* spawner.exitCode(child);

  if (code !== 0) {
    return yield* new MutationFailed({ code, scope });
  }
});

BunRuntime.runMain(
  Effect.forEach(scopes, run, {
    concurrency: 1,
    discard: true,
  }).pipe(Effect.provide(BunServices.layer))
);
