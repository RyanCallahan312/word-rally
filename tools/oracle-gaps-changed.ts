import { globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

interface CompilerOptions {
  readonly noEmit?: boolean;
}

interface OracleCompiler {
  readonly sys: object;
  readonly getParsedCommandLineOfConfigFile: (
    file: string,
    options: CompilerOptions,
    host: {
      onUnRecoverableConfigFileDiagnostic: (error: {
        messageText: unknown;
      }) => void;
    }
  ) =>
    | {
        fileNames: string[];
        options: CompilerOptions;
        errors: { messageText: unknown }[];
      }
    | undefined;
  readonly createProgram: (
    files: string[],
    options: CompilerOptions
  ) => {
    getSourceFiles: () => { fileName: string; isDeclarationFile: boolean }[];
  };
}

interface OracleModules {
  readonly "./oracle-gaps/analysis.mjs": {
    readonly cliTypeScript: () => OracleCompiler;
  };
  readonly "./oracle-gaps/owners.mjs": {
    readonly ownership: (
      ts: OracleCompiler,
      program: ReturnType<OracleCompiler["createProgram"]>,
      pkg: string,
      entries: Map<string, string[]>
    ) => { ownsAny: (source: string) => boolean };
  };
  readonly "./oracle-gaps/declarations.mjs": {
    readonly declarationsOf: (
      path: string,
      text: string,
      ts: OracleCompiler
    ) => {
      entries: string[];
      problem?: string;
    };
  };
}

// Match oracle-gaps without executing test modules or treating assertions as declarations.
const fromOracle: <Specifier extends keyof OracleModules>(
  specifier: Specifier
) => OracleModules[Specifier] = createRequire(
  createRequire(import.meta.url).resolve("@tanstack/oracles/package.json")
);

const { cliTypeScript } = fromOracle("./oracle-gaps/analysis.mjs");

const compiler = cliTypeScript();

const { ownership } = fromOracle("./oracle-gaps/owners.mjs");

const { declarationsOf } = fromOracle("./oracle-gaps/declarations.mjs");

export const diffArgs = (args: readonly string[]) => {
  const options = args.filter((arg) => arg !== "--no-daemon");
  const [flag, ref] = options;

  if (
    options.length !== 0 &&
    (options.length !== 2 ||
      flag !== "--base" ||
      ref === undefined ||
      ref === "" ||
      ref.startsWith("-"))
  ) {
    throw new Error("Usage: oracle:gaps:changed [--base <ref>] [--no-daemon]");
  }

  return [
    "git",
    "diff",
    "--name-only",
    "-z",
    "--diff-filter=ACMRT",
    `${ref ?? "origin/main"}...HEAD`,
    "--",
    "apps/*/src/**",
    "apps/*/test/*.oracle.ts",
    "packages/*/src/**",
    "packages/*/test/*.oracle.ts",
  ];
};

const slash = (file: string) =>
  path.posix.normalize(file.replaceAll("\\", "/"));

const repoRoot = slash(path.resolve(import.meta.dirname, ".."));

const packageSources = (
  pkg: string,
  entries: Map<string, string[]>,
  changed: Set<string>
) => {
  const dir = slash(path.resolve(repoRoot, pkg));

  const config = compiler.getParsedCommandLineOfConfigFile(
    `${dir}/tsconfig.test.json`,
    {},
    {
      ...compiler.sys,
      onUnRecoverableConfigFileDiagnostic(diagnostic) {
        throw new Error(String(diagnostic.messageText));
      },
    }
  );

  if (!config || config.errors.length) {
    throw new Error(
      `${pkg}: ${
        config?.errors.map((error) => String(error.messageText)).join("\n") ??
        "missing test config"
      }`
    );
  }

  const program = compiler.createProgram(config.fileNames, config.options);
  const updated = new Map([...entries].filter(([file]) => changed.has(file)));

  const owners = [...changed].some((file) => file.startsWith(`${pkg}/src/`))
    ? ownership(compiler, program, dir, entries)
    : undefined;

  const updatedOwners =
    updated.size > 0 ? ownership(compiler, program, dir, updated) : undefined;

  const sources = [];

  for (const file of program.getSourceFiles()) {
    const source = slash(path.relative(dir, file.fileName));

    if (file.isDeclarationFile || !source.startsWith("src/")) {
      continue;
    }

    const name = `${pkg}/${source}`;

    if (
      changed.has(name)
        ? owners?.ownsAny(source) === true
        : updatedOwners?.ownsAny(source) === true
    ) {
      sources.push(source);
    }
  }

  return sources;
};

export const gapCommands = (
  files: readonly string[],
  oracles: Iterable<readonly [string, string]> = declarations(),
  daemon = true
) => {
  const changed = new Set(files.map(slash));
  const packages = new Map<string, Map<string, string[]>>();

  for (const [name, text] of oracles) {
    const file = slash(name);
    const [pkg] = file.split("/test/");

    if (
      pkg === undefined ||
      pkg === "" ||
      ![...changed].some((item) => item.startsWith(`${pkg}/`))
    ) {
      continue;
    }

    const result = declarationsOf(file, text, compiler);

    if (result.problem !== undefined && result.problem !== "") {
      throw new Error(`${file}: ${result.problem}`);
    }

    const entries = packages.get(pkg) ?? new Map<string, string[]>();
    entries.set(file, result.entries.map(slash));
    packages.set(pkg, entries);
  }

  return [...packages]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .flatMap(([pkg, entries]) => {
      const sources = packageSources(pkg, entries, changed).toSorted();

      if (sources.length === 0) {
        return [];
      }

      const command = [
        "run",
        "oracle:gaps",
        "--package",
        pkg,
        "--config",
        "vitest.oracle.config.ts",
        "--source",
        sources.join(","),
        "--seed",
        "42",
      ];

      if (daemon) {
        command.push("--daemon");
      }

      return [command];
    });
};

const declarations = function* declarations() {
  for (const pattern of [
    "apps/*/test/**/*.oracle.ts",
    "packages/*/test/**/*.oracle.ts",
  ]) {
    for (const file of globSync(pattern, {
      cwd: repoRoot,
    })) {
      yield [
        file,
        readFileSync(path.resolve(repoRoot, file), "utf-8"),
      ] as const;
    }
  }
};

if (import.meta.main) {
  const flags = Bun.argv.slice(2);

  const diff = Bun.spawnSync(diffArgs(flags), {
    cwd: repoRoot,
    stderr: "inherit",
  });

  if (!diff.success) {
    throw new Error("Failed to determine changed sources");
  }

  const commands = gapCommands(
    diff.stdout.toString().split("\0"),
    undefined,
    !flags.includes("--no-daemon")
  );

  process.stdout.write(
    `oracle:gaps:changed: ${commands.length} affected packages\n`
  );

  const codes = await Promise.all(
    commands.map(
      async (args) =>
        await Bun.spawn([process.execPath, ...args], {
          cwd: repoRoot,
          stdout: "inherit",
          stderr: "inherit",
        }).exited
    )
  );

  const failed = commands.filter((_, index) => codes[index] !== 0);

  if (failed.length > 0) {
    throw new Error(
      failed.map((args) => `Failed: bun ${args.join(" ")}`).join("\n")
    );
  }
}
