import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, Result, Runtime, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { targets } from "../stryker.config.ts";
import { nodeChildEnv, resolveNodeBinary } from "./node-runtime.ts";

// Why: Keep each package and infra slice isolated so mutation suites stay local
// to their owning tests and report independent scores.
const Scope = Schema.Literals([
  "core",
  "web",
  "infra/rooms",
  "infra/deployment",
  "infra/local",
  "infra/platform",
  "puzzle-compiler",
]);

const isScope = Schema.is(Schema.Union([Scope, Schema.Literal("infra")]));

// A shared suite can guard more than one slice. Keep these names aligned
// with vitest.mutation.config.ts; unknown infra inputs fan out conservatively.
const infraTests = {
  "infra/rooms": ["actor.upgrade", "alchemy"],
  "infra/deployment": ["alchemy", "deployment", "release"],
  "infra/local": ["changes", "local"],
  "infra/platform": ["local", "platform"],
};

const infra = Scope.literals.filter(
  (scope): scope is keyof typeof infraTests => scope in infraTests
);

const affected = (file: string): readonly (typeof Scope.Type)[] => {
  if (
    file.endsWith(".oracle.ts") ||
    (file.includes("/src/") &&
      !targets.some((glob) => path.matchesGlob(file, glob)))
  ) {
    return [];
  }

  if (file.startsWith("packages/core/src/")) {
    return ["core", "web", "infra/rooms", "puzzle-compiler"];
  }

  if (file.startsWith("packages/core/")) {
    return ["core"];
  }

  if (file.startsWith("apps/web/")) {
    return ["web"];
  }

  if (file.startsWith("packages/puzzle-compiler/")) {
    return ["puzzle-compiler"];
  }

  if (file.startsWith("packages/infra/")) {
    const name = file
      .replace(/^packages\/infra\/test\//u, "")
      .replace(/\.test\.ts$/u, "");

    const matches = infra.filter(
      (scope) =>
        file.startsWith(`packages/${scope.replace("/", "/src/")}/`) ||
        infraTests[scope].includes(name)
    );

    return matches.length || file.endsWith(".test.ts") ? matches : infra;
  }

  return file.startsWith("packages/test-support/") ||
    file.startsWith("tools/") ||
    file.startsWith("patches/") ||
    [
      "stryker.config.ts",
      "package.json",
      "bun.lock",
      "tsconfig.base.json",
    ].includes(file)
    ? Scope.literals
    : [];
};

const gitPaths = (...args: string[]) => {
  const result = Bun.spawnSync(["git", ...args], { stderr: "inherit" });

  if (!result.success) {
    throw new Error(`Failed: git ${args.join(" ")}`);
  }

  return result.stdout.toString().split("\0").filter(Boolean);
};

const changedFiles = (base: string) => [
  ...gitPaths(
    "diff",
    "--name-only",
    "-z",
    "--diff-filter=ACMRT",
    `${base}...HEAD`,
    "--"
  ),
  ...gitPaths("diff", "--name-only", "-z", "HEAD", "--"),
  ...gitPaths("ls-files", "-z", "--others", "--exclude-standard"),
];

export const mutationPlan = (
  argv: readonly string[],
  changes: (base: string) => readonly string[] = changedFiles
) => {
  const rest = [...argv];
  const args: string[] = [];
  let scope = isScope(rest[0]) ? rest.shift() : undefined;
  let base = "origin/main";
  let changed = false;
  let all = false;

  while (rest.length) {
    const arg = rest.shift();

    if (arg === "--changed") {
      changed = true;
    } else if (arg === "--all") {
      all = true;
    } else if (arg === "--scope" || arg === "--base") {
      const value = rest.shift();

      if (value === undefined || value === "" || value.startsWith("-")) {
        throw new Error(`Expected a value for ${arg}`);
      }

      if (arg === "--base") {
        base = value;
      } else if (isScope(value)) {
        scope = value;
      } else {
        throw new Error(`Unknown mutation scope: ${value}`);
      }
    } else if (arg !== undefined) {
      args.push(arg);
    }
  }

  if (scope !== undefined) {
    const prefix = scope;

    return {
      args,
      scopes: Scope.literals.filter((name) => name.startsWith(prefix)),
    };
  }

  if (!changed || all) {
    return { args, scopes: Scope.literals };
  }

  // --since can fall back to a full run with a warning on manifest edits.
  // Select entire scopes here, including working-tree and untracked paths.
  const selected = new Set(
    changes(base).flatMap((file) => affected(file.replaceAll("\\", "/")))
  );

  return { args, scopes: Scope.literals.filter((name) => selected.has(name)) };
};

class MutationFailed extends Schema.TaggedError<
  MutationFailed,
  { readonly brand: unique symbol }
>()("MutationFailed", { code: Schema.Int, scope: Scope }) {
  override get message() {
    return `Stryker failed in ${this.scope} (exit ${this.code})`;
  }

  override get [Runtime.errorExitCode]() {
    return this.code;
  }
}

if (import.meta.main) {
  const { args, scopes } = mutationPlan(Bun.argv.slice(2));

  if (scopes.length === 0) {
    process.stdout.write("mutation: no affected scopes\n");
  } else {
    const node = resolveNodeBinary();

    const manifest = import.meta
      .resolve("@systemfsoftware/stryker-js/package.json");

    const cli = fileURLToPath(new URL("dist/main.mjs", manifest));
    const cores = availableParallelism();

    const concurrency = Math.min(
      3,
      scopes.length,
      Math.max(1, Math.floor(cores / 2))
    );

    const workers =
      process.env["WORD_RALLY_MUTATION_WORKERS"] ??
      (concurrency > 1
        ? String(Math.min(6, Math.floor(cores / concurrency)))
        : undefined);

    const run = Effect.fn("Mutation.run")(function* run(
      scope: typeof Scope.Type
    ) {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const child = ChildProcess.make(node, [cli, "run", ...args], {
        env: nodeChildEnv({
          ALLOW_LOCAL_MUTATION: "1",
          WORD_RALLY_MUTATION_SCOPE: scope,
          WORD_RALLY_MUTATION_WORKERS: workers,
        }),
        extendEnv: true,
        stdout: "inherit",
        stderr: "inherit",
      });

      const code = yield* spawner.exitCode(child);
      yield* Console.error(`mutation: ${scope} exited ${code}`);

      yield* code === 0 ? Effect.void : new MutationFailed({ code, scope });
    });

    const main = Effect.gen(function* main() {
      const results = yield* Effect.forEach(
        scopes,
        (scope) => Effect.result(run(scope)),
        { concurrency }
      );

      const failure = results.find(Result.isFailure);

      yield* failure === undefined ? Effect.void : failure.failure;
    });

    BunRuntime.runMain(main.pipe(Effect.provide(BunServices.layer)));
  }
}
