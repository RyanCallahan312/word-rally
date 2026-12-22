import path from "node:path";
import { fileURLToPath } from "node:url";

import { BunRuntime, BunServices } from "@effect/platform-bun";
import {
  Cause,
  Console,
  Effect,
  FileSystem,
  Option,
  Path,
  Result,
  Runtime,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { nodeChildEnv, resolveNodeBinary } from "./node-runtime.ts";

const node = resolveNodeBinary();

const resolveCli = () => {
  const manifest = import.meta.resolve("mutant-cafe/package.json");

  return fileURLToPath(new URL("dist/bin.js", manifest));
};

const repoRoot = path.resolve(import.meta.dirname, "..");

const Package = Schema.Literals(["core", "web", "infra", "puzzle-compiler"]);

type PackageName = typeof Package.Type;

const packageDir: Record<PackageName, string> = {
  core: "packages/core",
  web: "apps/web",
  infra: "packages/infra",
  "puzzle-compiler": "packages/puzzle-compiler",
};

class ContractMutationFailed extends Schema.TaggedError<
  ContractMutationFailed,
  { readonly brand: unique symbol }
>()("ContractMutationFailed", { code: Schema.Int, pkg: Package }) {
  override get message() {
    return `mutant-cafe failed in ${packageDir[this.pkg]} (exit ${this.code})`;
  }

  override get [Runtime.errorExitCode]() {
    return this.code;
  }
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const readFlagValue = (
  args: readonly string[],
  flag: string
): string | undefined => {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === flag) {
      return args[index + 1];
    }

    if (arg?.startsWith(`${flag}=`) === true) {
      return arg.slice(flag.length + 1);
    }
  }

  return undefined;
};

const hasFlag = (
  args: readonly string[],
  ...flags: readonly string[]
): boolean =>
  args.some((arg) =>
    flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`))
  );

const normalizeFile = (file: string) =>
  file.replaceAll("\\", "/").replace(/^\.\//u, "");

const parsePackageFromPath = (
  filePath: string
): { readonly pkg: PackageName; readonly relative: string } | undefined => {
  const normalized = normalizeFile(filePath);

  const match =
    /^(?<parent>apps|packages)\/(?<name>[^/]+)\/(?<rest>.+)$/su.exec(
      normalized
    );

  const parent = match?.groups?.["parent"];
  const name = match?.groups?.["name"];
  const rest = match?.groups?.["rest"];

  if (
    parent !== undefined &&
    name !== undefined &&
    rest !== undefined &&
    Schema.is(Package)(name) &&
    packageDir[name] === `${parent}/${name}`
  ) {
    return { pkg: name, relative: rest };
  }

  return undefined;
};

const rewriteFileArgs = (
  args: readonly string[],
  pkg: PackageName,
  summaryFile: string
): readonly string[] => {
  const prefix = `${packageDir[pkg]}/`;
  const rewritten: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";

    if (
      arg === "--advisory-packages" ||
      arg.startsWith("--advisory-packages=")
    ) {
      const names =
        arg === "--advisory-packages"
          ? args[index + 1]
          : arg.slice("--advisory-packages=".length);

      if (arg === "--advisory-packages") {
        index += 1;
      }

      if (
        names?.split(",").includes(pkg) === true &&
        !hasFlag(args, "--advisory")
      ) {
        rewritten.push("--advisory");
      }

      continue;
    }

    if (arg === "--file" && args[index + 1] !== undefined) {
      const next = normalizeFile(args[index + 1] ?? "");
      rewritten.push(
        "--file",
        next.startsWith(prefix) ? next.slice(prefix.length) : next
      );
      index += 1;
      continue;
    }

    if (arg.startsWith("--file=")) {
      const value = normalizeFile(arg.slice("--file=".length));
      rewritten.push(
        `--file=${value.startsWith(prefix) ? value.slice(prefix.length) : value}`
      );
      continue;
    }

    if (arg === "--summary-md" && args[index + 1] !== undefined) {
      rewritten.push("--summary-md", summaryFile);
      index += 1;
      continue;
    }

    if (arg.startsWith("--summary-md=")) {
      rewritten.push(`--summary-md=${summaryFile}`);
      continue;
    }

    rewritten.push(arg);
  }

  return rewritten;
};

export const packagesFromDiff = (output: string) => {
  const touched = new Set<PackageName>();

  for (const line of output.split("\0")) {
    const parsed = parsePackageFromPath(line);

    if (parsed && parsed.relative.startsWith("src/")) {
      touched.add(parsed.pkg);
    }
  }

  return Package.literals.filter((pkg) => touched.has(pkg));
};

const changedPackagesInDiff = Effect.fn("Contracts.changedPackagesInDiff")(
  function* changedPackagesInDiff(range: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const command = ChildProcess.make(
      "git",
      ["diff", "--name-only", "-z", range],
      {
        cwd: repoRoot,
      }
    );

    const output = yield* spawner.string(command).pipe(Effect.option);

    if (Option.isNone(output)) {
      return Option.none<readonly PackageName[]>();
    }

    return Option.some(packagesFromDiff(output.value));
  }
);

const summaryMarker = "<!-- mutant-cafe-summary -->";

// mutant-cafe 0.2 wraps the array in a versioned report. The wrapper's
// list contract is one flat array, including when no package was selected.
const Mutants = Schema.Array(Schema.Unknown);

const decodeList = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([
      Mutants,
      Schema.Struct({
        schemaVersion: Schema.Literal(2),
        tool: Schema.Literal("mutant.cafe"),
        mutants: Mutants,
      }),
    ])
  )
);

const runPackage = Effect.fn("Contracts.runPackage")(function* runPackage(
  pkg: PackageName,
  args: readonly string[],
  multiPackage: boolean,
  cli: string,
  jsonList: boolean,
  marker: string
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const pkgDir = paths.join(repoRoot, packageDir[pkg]);
  const cacheDir = paths.join(pkgDir, ".cache");

  yield* fs.makeDirectory(cacheDir, { recursive: true });

  const tempDir = yield* fs.makeTempDirectoryScoped({
    directory: cacheDir,
    prefix: "mutant-tsconfig-",
  });

  const tsconfigPath = paths.join(tempDir, "tsconfig.json");

  // Why: Workspace packages inherit composite=true and noUnused* checks, which
  // conflict with mutant-cafe's non-incremental compilation and body stubs.
  const tsconfigContents = yield* encodeJson({
    extends: "../../tsconfig.test.json",
    compilerOptions: {
      rootDir: "../..",
      composite: false,
      incremental: false,
      noUnusedLocals: false,
      noUnusedParameters: false,
    },
    include: ["../../src", "../../test/**/*.ts"],
  });

  yield* fs.writeFileString(tsconfigPath, tsconfigContents);

  const summaryFile = paths.join(tempDir, "summary.md");

  const forwarded = [...rewriteFileArgs(args, pkg, summaryFile)];

  if (!hasFlag(forwarded, "--tsconfig")) {
    forwarded.push("--tsconfig", tsconfigPath);
  }

  if (!hasFlag(forwarded, "--output", "-o")) {
    const outputDir = multiPackage
      ? paths.join(repoRoot, "mutants.out", pkg)
      : paths.join(repoRoot, "mutants.out");

    forwarded.push("--output", outputDir);
  }

  const child = ChildProcess.make(node, [cli, ...forwarded], {
    cwd: pkgDir,
    env: nodeChildEnv(),
    extendEnv: true,
    stdout: jsonList ? "pipe" : "inherit",
    stderr: "inherit",
  });

  const handle = yield* spawner.spawn(child);

  const stdout = jsonList
    ? yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString)
    : "";

  const code = yield* handle.exitCode;

  const text = (yield* fs.exists(summaryFile))
    ? yield* fs.readFileString(summaryFile)
    : "";

  const body = (
    text.startsWith(marker)
      ? text.slice(marker.length)
      : text.replace(/^<!-- mutant\.cafe -->/u, "")
  ).trim();

  if (!jsonList || (code !== 0 && !stdout.trim())) {
    return { code, body, entries: [] };
  }

  const list = yield* Effect.result(decodeList(stdout));

  if (Result.isFailure(list)) {
    yield* Console.error(
      `Invalid mutant-cafe JSON in ${packageDir[pkg]}: ${list.failure.message}`
    );

    return { code: code === 0 ? 1 : code, body, entries: [] };
  }

  const entries =
    "mutants" in list.success ? list.success.mutants : list.success;

  return { code, body, entries };
}, Effect.scoped);

const selectPackages = Effect.fn("Contracts.selectPackages")(
  function* selectPackages(rawArgs: readonly string[]) {
    const [first, ...rest] = rawArgs;
    const explicitPackage = Schema.is(Package)(first) ? first : undefined;
    const args = explicitPackage ? rest : rawArgs;

    const fileFlag = readFlagValue(args, "--file");

    const packageFromFile =
      fileFlag !== undefined && fileFlag !== ""
        ? parsePackageFromPath(fileFlag)
        : undefined;

    const diffRange = readFlagValue(args, "--in-diff-range");

    let selectedPackages: readonly PackageName[];

    if (explicitPackage) {
      selectedPackages = [explicitPackage];
    } else if (packageFromFile) {
      selectedPackages = [packageFromFile.pkg];
    } else if (diffRange !== undefined && diffRange !== "") {
      const changed = yield* changedPackagesInDiff(diffRange);
      selectedPackages = Option.getOrElse(changed, () => Package.literals);
    } else {
      selectedPackages = Package.literals;
    }

    return { args, diffRange, selectedPackages };
  }
);

export const main = Effect.fn("Contracts.main")(function* main(
  rawArgs: readonly string[],
  cli: string = resolveCli(),
  write: (text: string) => void = (text: string) => {
    process.stdout.write(text);
  }
) {
  const { args, diffRange, selectedPackages } = yield* selectPackages(rawArgs);

  const jsonList =
    hasFlag(args, "--list") && readFlagValue(args, "--format") === "json";

  const output = readFlagValue(args, "--summary-md");
  const marker = readFlagValue(args, "--summary-marker") ?? summaryMarker;
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;

  const destination =
    output !== undefined && output !== ""
      ? paths.resolve(repoRoot, output)
      : undefined;

  if (destination !== undefined) {
    yield* fs.makeDirectory(paths.dirname(destination), { recursive: true });
    yield* fs.remove(destination, { force: true });
  }

  const sections = [marker];
  const entries: unknown[] = [];

  let failure:
    | Effect.Error<ReturnType<typeof runPackage>>
    | ContractMutationFailed
    | undefined;

  for (const pkg of selectedPackages) {
    const result = yield* Effect.result(
      runPackage(pkg, args, selectedPackages.length > 1, cli, jsonList, marker)
    );

    if (Result.isFailure(result)) {
      failure ??= result.failure;
      continue;
    }

    const { code, body } = result.success;

    if (code !== 0) {
      failure ??= new ContractMutationFailed({ code, pkg });
    }

    if (body) {
      sections.push(`## ${packageDir[pkg]}\n\n${body}`);
    }

    for (const entry of result.success.entries) {
      entries.push(entry);
    }
  }

  if (destination !== undefined && sections.length > 1) {
    yield* fs.writeFileString(destination, `${sections.join("\n\n")}\n`);
  }

  if (jsonList) {
    const json = yield* encodeJson(entries);

    yield* Effect.sync(() => {
      write(`${json}\n`);
    });
  } else if (selectedPackages.length === 0) {
    yield* Effect.sync(() => {
      write(
        `No changed package sources in ${diffRange ?? "diff"}; skipping mutant-cafe.\n`
      );
    });
  }

  yield* failure ?? Effect.void;
});

if (import.meta.main) {
  BunRuntime.runMain(
    main(Bun.argv.slice(2)).pipe(
      Effect.provide(BunServices.layer),
      // Keep stdout parseable on failure, including partial JSON lists.
      Effect.tapCause((cause) => Console.error(Cause.pretty(cause)))
    ),
    { disableErrorReporting: true }
  );
}
