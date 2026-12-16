import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, test } from "@effect/vitest";
import * as Schema from "effect/Schema";

const repoRoot = path.resolve(import.meta.dirname, "..");
const packages = ["core", "puzzle-compiler"] as const;

const ManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    devDependencies: Schema.optional(
      Schema.Record(Schema.String, Schema.String)
    ),
    exports: Schema.Record(Schema.String, Schema.String),
    name: Schema.String,
    optionalDependencies: Schema.optional(
      Schema.Record(Schema.String, Schema.String)
    ),
    peerDependencies: Schema.optional(
      Schema.Record(Schema.String, Schema.String)
    ),
  })
);

interface CommandOutput {
  readonly stderr: string;
  readonly stdout: string;
}

const runChecked = (
  command: string,
  args: readonly string[],
  cwd: string
): CommandOutput => {
  const result = spawnSync(command, [...args], {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (result.error) {
    throw result.error;
  }

  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} exited ${String(result.status)}:\n${result.stdout}${result.stderr}`
  );

  return { stderr: result.stderr, stdout: result.stdout };
};

describe("package artifact and runtime contract", () => {
  test.each(packages)(
    "%s packed tarball includes every export target and leaks no protocol ranges",
    (pkg) => {
      const packageRoot = path.join(repoRoot, "packages", pkg);
      const scratch = mkdtempSync(path.join(tmpdir(), "effect-starter-pack-"));

      try {
        const tarball = path.join(scratch, `${pkg}.tgz`);
        runChecked(
          "bun",
          ["pm", "pack", "--ignore-scripts", "--filename", tarball],
          packageRoot
        );
        assert.ok(existsSync(tarball), "bun pm pack must produce tarball");

        const listing = runChecked("tar", ["-tzf", tarball], scratch).stdout;

        const entries = new Set(
          listing
            .split(/\r?\n/u)
            .map((entry) => entry.trim())
            .filter(Boolean)
        );

        const packedManifestText = runChecked(
          "tar",
          ["-xOf", tarball, "package/package.json"],
          scratch
        ).stdout;

        const manifest = Schema.decodeSync(ManifestSchema)(packedManifestText);

        assert.ok(Object.keys(manifest.exports).length > 0);
        assert.ok(
          !Object.keys(manifest.exports).some((name) =>
            name.includes("test-support")
          )
        );

        for (const [subpath, target] of Object.entries(manifest.exports)) {
          assert.match(
            target,
            /^\.\//u,
            `export ${subpath} target must be relative: ${target}`
          );
          const archiveEntry = `package/${target.slice(2)}`;
          assert.ok(
            entries.has(archiveEntry),
            `packed tarball is missing export target ${archiveEntry} for ${subpath}`
          );
        }

        for (const group of [
          manifest.dependencies,
          manifest.peerDependencies,
          manifest.optionalDependencies,
        ]) {
          for (const [dep, range] of Object.entries(group ?? {})) {
            assert.notEqual(dep, "@word-rally/test-support");
            assert.ok(
              !range.startsWith("catalog:") && !range.startsWith("workspace:"),
              `packed manifest leaked protocol version for ${dep}: ${range}`
            );
          }
        }
      } finally {
        rmSync(scratch, { force: true, recursive: true });
      }
    }
  );

  test.each(packages)(
    "%s built entrypoint loads cleanly in fresh isolated Bun with zero noise",
    (pkg) => {
      const packageRoot = path.join(repoRoot, "packages", pkg);

      const distEntry = path.join(
        packageRoot,
        pkg === "core" ? "dist/game/campaign.js" : "dist/solver.js"
      );

      assert.ok(
        existsSync(distEntry),
        `${distEntry} must exist before running package contract`
      );

      const url = pathToFileURL(distEntry).href;

      const checks =
        pkg === "core"
          ? [
              'const wire = await import("@word-rally/core/protocol");',
              'const {points} = await import("@word-rally/core/scoring");',
              'const {catalog} = await import("@word-rally/core/catalog");',
              'if (!mod.advance || points("PLANT") !== 7 || !catalog.length || !wire.Command || "catalog" in wire) throw new Error("Invalid game exports");',
            ]
          : [
              'const {cli} = await import("@word-rally/puzzle-compiler/cli");',
              'if (!cli || mod.defaultPlan().length !== 5) throw new Error("Invalid compiler exports");',
            ];

      const script = [
        `const mod = await import(${JSON.stringify(url)});`,
        ...checks,
      ].join(" ");

      const result = spawnSync(process.execPath, ["--eval", script], {
        cwd: packageRoot,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      });

      if (result.error) {
        throw result.error;
      }

      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.stdout, "", "isolated import must emit no stdout");
      assert.equal(result.stderr, "", "isolated import must emit no stderr");
    }
  );

  test("workspace packages and adapters resolve the same single Effect installation", () => {
    const fromRoot = createRequire(path.join(repoRoot, "package.json"));

    const fromPlatformBun = createRequire(
      fromRoot.resolve("@effect/platform-bun/package.json")
    );

    const rootEffect = realpathSync(fromRoot.resolve("effect/package.json"));

    const platformEffect = realpathSync(
      fromPlatformBun.resolve("effect/package.json")
    );

    for (const pkg of packages) {
      const fromPackage = createRequire(
        path.join(repoRoot, "packages", pkg, "package.json")
      );

      assert.equal(
        realpathSync(fromPackage.resolve("effect/package.json")),
        rootEffect
      );
    }

    assert.equal(platformEffect, rootEffect);

    const rootVersion = Schema.decodeSync(
      Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
    )(readFileSync(rootEffect, "utf-8")).version;

    assert.ok(rootVersion.length > 0);
  });
});
