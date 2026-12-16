import { globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

// Match oracle-gaps without executing test modules or treating assertions as declarations.
const fromOracle = createRequire(
  createRequire(import.meta.url).resolve("@tanstack/oracles/package.json")
);

interface CompilerOptions {
  readonly noEmit?: boolean;
}

const {
  cliTypeScript,
}: {
  cliTypeScript: () => {
    sys: object;
    getParsedCommandLineOfConfigFile: (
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
    createProgram: (
      files: string[],
      options: CompilerOptions
    ) => {
      getSourceFiles: () => { fileName: string; isDeclarationFile: boolean }[];
    };
  };
} = fromOracle("./oracle-gaps/analysis.mjs");

const compiler = cliTypeScript();

const {
  ownership,
  readOwns,
}: {
  ownership: (
    ts: typeof compiler,
    program: ReturnType<typeof compiler.createProgram>,
    pkg: string,
    entries: Map<string, string[]>
  ) => { ownsAny: (source: string) => boolean };
  readOwns: (
    ts: typeof compiler,
    path: string,
    text: string
  ) => {
    entries: string[];
    problem?: string;
  };
} = fromOracle("./oracle-gaps/owners.mjs");

export const diffArgs = (args: readonly string[]) => {
  const [flag, ref] = args;

  if (
    args.length !== 0 &&
    (args.length !== 2 || flag !== "--base" || !ref || ref.startsWith("-"))
  ) {
    throw new Error("Usage: oracle:gaps:changed [--base <ref>]");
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
        ? owners?.ownsAny(source)
        : updatedOwners?.ownsAny(source)
    ) {
      sources.push(name);
    }
  }

  return sources;
};

export const gapCommands = (
  files: readonly string[],
  oracles: Iterable<readonly [string, string]> = declarations()
) => {
  const changed = new Set(files.map(slash));
  const packages = new Map<string, Map<string, string[]>>();

  for (const [name, text] of oracles) {
    const file = slash(name);
    const [pkg] = file.split("/test/");

    if (!pkg || ![...changed].some((item) => item.startsWith(`${pkg}/`))) {
      continue;
    }

    const result = readOwns(compiler, file, text);

    if (result.problem) {
      throw new Error(`${file}: ${result.problem}`);
    }

    const entries = packages.get(pkg) ?? new Map<string, string[]>();
    entries.set(file, result.entries.map(slash));
    packages.set(pkg, entries);
  }

  return [...packages]
    .flatMap(([pkg, entries]) => packageSources(pkg, entries, changed))
    .toSorted()
    .map((file) => {
      const pkg = file.slice(0, file.indexOf("/src/"));

      return [
        "run",
        "oracle:gaps",
        "--package",
        pkg,
        "--config",
        "vitest.oracle.config.ts",
        "--source",
        file.slice(pkg.length + 1),
        "--seed",
        "42",
      ];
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
  const diff = Bun.spawnSync(diffArgs(Bun.argv.slice(2)), {
    cwd: repoRoot,
    stderr: "inherit",
  });

  if (!diff.success) {
    throw new Error("Failed to determine changed sources");
  }

  const commands = gapCommands(diff.stdout.toString().split("\0"));

  process.stdout.write(
    `oracle:gaps:changed: ${commands.length} owned sources\n`
  );

  for (const args of commands) {
    const result = Bun.spawnSync([process.execPath, ...args], {
      cwd: repoRoot,
      stdout: "inherit",
      stderr: "inherit",
    });

    if (!result.success) {
      throw new Error(`Failed: bun ${args.join(" ")}`);
    }
  }
}
