import { BunServices } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { expect } from "vitest";

import { main, packagesFromDiff } from "./contracts.ts";

const fixture = Effect.gen(function* fixture() {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  const output = paths.join(dir, "reports", "combined.md");
  const cli = paths.join(dir, "cli.cjs");
  yield* fs.writeFileString(
    cli,
    String.raw`
const args = process.argv.slice(2);
const pkg = require("node:path").basename(process.cwd());
const flag = key => args.find(arg => arg.startsWith(key + "="))?.slice(key.length + 1)
  ?? (args.includes(key) ? args[args.indexOf(key) + 1] : undefined);
if (args.includes("--fail-list") && pkg === "core") {
  process.exitCode = 4;
} else if (args.includes("--list")) {
  const mutants = [{pkg, file: flag("--file"), advisory: args.includes("--advisory"), leaked: flag("--advisory-packages")}];
  process.stdout.write(JSON.stringify(pkg === "web"
    ? {schemaVersion: 2, tool: "mutant.cafe", mutants, notMutated: [], counts: {}}
    : mutants));
} else {
  const marker = flag("--summary-marker") ?? "<!-- mutant.cafe -->";
  require("node:fs").writeFileSync(flag("--summary-md"), marker + "\r\n" + pkg + " results\r\n");
  if (pkg === "core") process.exitCode = 4;
}
`
  );
  const stdout: string[] = [];

  const run = (...args: string[]) =>
    main(args, cli, (text: string) => {
      stdout.push(text);
    });

  return { fs, output, run, stdout };
});

it("selects packages from NUL-delimited paths with embedded newlines", () => {
  expect(
    packagesFromDiff(
      "notes\npackages/core/src/x.ts\0packages/web/src/a file\nb.ts\0packages/infra/test/x.ts\0packages/puzzle-compiler/src/é.ts\0"
    )
  ).toEqual(["web", "puzzle-compiler"]);
});

it.effect("strips dot and package prefixes for both file syntaxes", () =>
  Effect.gen(function* files() {
    const { run, stdout } = yield* fixture;
    yield* run("--list", "--format=json", "--file", "./packages/web/src/a.ts");
    yield* run(
      "--list",
      "--format=json",
      String.raw`--file=.\packages\core\src\b.ts`
    );
    expect(stdout).toEqual([
      '[{"pkg":"web","file":"src/a.ts","advisory":false}]\n',
      '[{"pkg":"core","file":"src/b.ts","advisory":false}]\n',
    ]);
  }).pipe(Effect.provide(BunServices.layer))
);

it.effect(
  "merges JSON arrays and translates advisory packages without leaking the wrapper flag",
  () =>
    Effect.gen(function* lists() {
      const { run, stdout } = yield* fixture;
      yield* run("--list", "--format", "json", "--advisory-packages=web,infra");
      expect(stdout).toEqual([
        '[{"pkg":"core","advisory":false},{"pkg":"web","advisory":true},{"pkg":"infra","advisory":true},{"pkg":"puzzle-compiler","advisory":false}]\n',
      ]);
    }).pipe(Effect.provide(BunServices.layer))
);

it.effect("keeps later list results after a failed package", () =>
  Effect.gen(function* partialList() {
    const { run, stdout } = yield* fixture;

    const failure = yield* Effect.flip(
      run("--list", "--format=json", "--fail-list")
    );

    expect(failure).toMatchObject({ code: 4, pkg: "core" });
    expect(stdout).toEqual([
      '[{"pkg":"web","advisory":false},{"pkg":"infra","advisory":false},{"pkg":"puzzle-compiler","advisory":false}]\n',
    ]);
  }).pipe(Effect.provide(BunServices.layer))
);

it.effect(
  "publishes all summaries before failing and respects one custom marker",
  () =>
    Effect.gen(function* summaries() {
      const { fs, output, run } = yield* fixture;

      const failure = yield* Effect.flip(
        run("--summary-md", output, "--summary-marker=<!-- custom -->")
      );

      expect(failure).toMatchObject({ code: 4, pkg: "core" });
      expect(yield* fs.readFileString(output)).toBe(
        "<!-- custom -->\n\n## packages/core\n\ncore results\n\n## packages/web\n\nweb results\n\n## packages/infra\n\ninfra results\n\n## packages/puzzle-compiler\n\npuzzle-compiler results\n"
      );
      yield* run("web", `--summary-md=${output}`);
      expect(yield* fs.readFileString(output)).toBe(
        "<!-- mutant-cafe-summary -->\n\n## packages/web\n\nweb results\n"
      );
      yield* run(
        "infra",
        "--summary-md",
        output,
        "--summary-marker",
        "<!-- single -->"
      );
      expect(yield* fs.readFileString(output)).toBe(
        "<!-- single -->\n\n## packages/infra\n\ninfra results\n"
      );
    }).pipe(Effect.provide(BunServices.layer))
);

it.effect("removes stale reports on empty selection or no result", () =>
  Effect.gen(function* stale() {
    const { fs, output, run, stdout } = yield* fixture;
    yield* run("web", "--summary-md", output);
    yield* run(
      "--in-diff-range",
      "HEAD..HEAD",
      "--list",
      "--format=json",
      "--summary-md",
      output
    );
    expect(stdout).toEqual(["[]\n"]);
    expect(yield* fs.exists(output)).toBe(false);
    yield* run("web", "--summary-md", output);
    yield* run("web", "--list", "--format=json", "--summary-md", output);
    expect(yield* fs.exists(output)).toBe(false);
  }).pipe(Effect.provide(BunServices.layer))
);
