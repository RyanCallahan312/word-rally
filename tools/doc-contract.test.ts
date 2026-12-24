import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, test } from "@effect/vitest";
import * as Schema from "effect/Schema";

const repoRoot = path.resolve(import.meta.dirname, "..");

const PackageJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    catalogs: Schema.optional(
      Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String))
    ),
    devDependencies: Schema.optional(
      Schema.Record(Schema.String, Schema.String)
    ),
    name: Schema.String,
    packageManager: Schema.optional(Schema.String),
    scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  })
);

const TurboJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    tasks: Schema.Record(Schema.String, Schema.Struct({})),
  })
);

const extractTurboRunTasks = (command: string): readonly string[] => {
  const tasks: string[] = [];

  for (const segment of command.split(/&&|\|\||;/u)) {
    const tokens = segment.trim().split(/\s+/u);

    if (tokens[0] !== "turbo" || tokens[1] !== "run") {
      continue;
    }

    for (const token of tokens.slice(2)) {
      if (token !== "" && !token.startsWith("-")) {
        tasks.push(token);
      }
    }
  }

  return tasks;
};

const TsBase = Schema.fromJsonString(
  Schema.Struct({
    compilerOptions: Schema.Struct({
      plugins: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          ignoreEffectSuggestionsInTscExitCode: Schema.optional(Schema.Boolean),
          allowedExperimentalApis: Schema.optional(Schema.Array(Schema.String)),
          allowedUnstableApis: Schema.optional(Schema.Array(Schema.String)),
        })
      ),
    }),
  })
);

const readPackage = (file: string) =>
  Schema.decodeSync(PackageJsonSchema)(readFileSync(file, "utf-8"));

const slugifyHeading = (heading: string): string =>
  heading
    .trim()
    .toLowerCase()
    .replaceAll(/`(?<inner>[^`]+)`/gu, "$<inner>")
    .replaceAll(/[^\p{L}\p{N}\s-]/gu, "")
    .replaceAll(/\s+/gu, "-");

const collectHeadings = (markdown: string): ReadonlySet<string> => {
  const headings = new Set<string>();
  const counts = new Map<string, number>();
  let inFence = false;

  for (const line of markdown.split(/\r?\n/u)) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      inFence = !inFence;
      continue;
    }

    if (inFence) {
      continue;
    }

    const match = /^#{1,6}\s+(?<heading>.+?)\s*#*$/u.exec(line);
    const heading = match?.groups?.["heading"];

    if (heading === undefined) {
      continue;
    }

    const base = slugifyHeading(heading);
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    headings.add(count === 0 ? base : `${base}-${count}`);
  }

  return headings;
};

const extractMarkdownLinks = (
  markdown: string
): readonly { readonly line: number; readonly target: string }[] => {
  const links: { readonly line: number; readonly target: string }[] = [];
  let inFence = false;

  for (const [index, line] of markdown.split(/\r?\n/u).entries()) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      inFence = !inFence;
      continue;
    }

    if (inFence) {
      continue;
    }

    for (const match of line.matchAll(
      /!?\[[^\]]*\]\((?<target>[^)\s]+)(?:\s+"[^"]*")?\)/gu
    )) {
      const target = match.groups?.["target"];

      if (target !== undefined) {
        links.push({ line: index + 1, target });
      }
    }
  }

  return links;
};

describe("repository doc and metadata contracts", () => {
  const rootManifest = readPackage(path.join(repoRoot, "package.json"));

  const catalogPin = (name: string): string => {
    const spec = rootManifest.devDependencies?.[name];

    assert.ok(
      spec !== undefined && spec !== "",
      `root devDependencies must declare ${name}`
    );

    const version: string | undefined = spec.startsWith("catalog:")
      ? rootManifest.catalogs?.[spec.slice("catalog:".length)]?.[name]
      : spec;

    assert.ok(
      version !== undefined && version !== "",
      `Cannot resolve ${name} from ${spec}`
    );

    return `${name}@${version}`;
  };

  const workspacePackages = ["apps", "packages"].flatMap((dir) =>
    readdirSync(path.join(repoRoot, dir), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) =>
        readPackage(path.join(repoRoot, dir, entry.name, "package.json"))
      )
  );

  test("every turbo.json task resolves to a root or workspace script", () => {
    const turbo = Schema.decodeSync(TurboJsonSchema)(
      readFileSync(path.join(repoRoot, "turbo.json"), "utf-8")
    );

    const rootScripts = new Set(Object.keys(rootManifest.scripts ?? {}));

    const workspaceScripts = new Set(
      workspacePackages.flatMap((pkg) =>
        Object.keys(pkg.scripts ?? {}).flatMap((script) => [
          script,
          `${pkg.name}#${script}`,
        ])
      )
    );

    for (const task of Object.keys(turbo.tasks)) {
      if (task.startsWith("//#")) {
        const script = task.slice("//#".length);
        assert.ok(
          rootScripts.has(script),
          `turbo.json root task "${task}" is missing from root package.json scripts`
        );
      } else {
        assert.ok(
          workspaceScripts.has(task),
          `turbo.json task "${task}" is missing from workspace package scripts`
        );
      }
    }

    for (const [name, command] of Object.entries(rootManifest.scripts ?? {})) {
      for (const task of extractTurboRunTasks(command)) {
        const script = task.replace(/^\/\/#/u, "");

        const root =
          rootScripts.has(script) && Object.hasOwn(turbo.tasks, `//#${script}`);

        assert.ok(
          root ||
            (!task.startsWith("//#") &&
              workspaceScripts.has(task) &&
              Object.hasOwn(turbo.tasks, task)),
          `Root script "${name}" invokes missing Turbo task "${task}"`
        );
      }
    }
  });

  const collectMarkdownFiles = (dir: string): readonly string[] => {
    const absDir = path.join(repoRoot, dir);

    if (!existsSync(absDir)) {
      return [];
    }

    return readdirSync(absDir, { withFileTypes: true }).flatMap((entry) => {
      const rel = path.posix.join(dir, entry.name);

      if (entry.isDirectory()) {
        return collectMarkdownFiles(rel);
      }

      return entry.name.endsWith(".md") ? [rel] : [];
    });
  };

  const trackedDocs = () => [
    "README.md",
    "AGENTS.md",
    ...collectMarkdownFiles(".agents/skills/testing"),
  ];

  test("documented bun run commands resolve to real scripts or installed bins", () => {
    const docs = trackedDocs();
    const rootScripts = new Set(Object.keys(rootManifest.scripts ?? {}));
    const binDir = path.join(repoRoot, "node_modules/.bin");
    const bins = new Set(existsSync(binDir) ? readdirSync(binDir) : []);

    for (const doc of docs) {
      const text = readFileSync(path.join(repoRoot, doc), "utf-8");

      for (const match of text.matchAll(
        /\bbun run (?<script>[A-Za-z0-9:._-]+)/gu
      )) {
        const script = match.groups?.["script"];

        if (script === undefined || script.startsWith("-")) {
          continue;
        }

        assert.ok(
          rootScripts.has(script) ||
            bins.has(script) ||
            (process.platform === "win32" &&
              (bins.has(`${script}.exe`) || bins.has(`${script}.cmd`))),
          `${doc} references "bun run ${script}", which is not in root scripts or node_modules/.bin`
        );
      }
    }
  });

  test("relative Markdown links and heading anchors in root and testing skill docs resolve", () => {
    const docs = trackedDocs();

    const headingCache = new Map<string, ReadonlySet<string>>();

    const headingsOf = (file: string) => {
      const cached = headingCache.get(file);

      if (cached) {
        return cached;
      }

      const computed = collectHeadings(readFileSync(file, "utf-8"));
      headingCache.set(file, computed);

      return computed;
    };

    for (const doc of docs) {
      const docPath = path.join(repoRoot, doc);
      const text = readFileSync(docPath, "utf-8");

      for (const { line, target } of extractMarkdownLinks(text)) {
        if (/^(?:https?:|mailto:|tel:)/u.test(target)) {
          continue;
        }

        const [filePart = "", anchorPart] = target.split("#", 2);

        const resolved =
          filePart === ""
            ? docPath
            : path.resolve(path.dirname(docPath), filePart);

        const relative = path.relative(repoRoot, resolved);

        assert.ok(
          !relative.startsWith("..") && !path.isAbsolute(relative),
          `${doc}:${line} link escapes repository root: ${target}`
        );
        assert.ok(
          existsSync(resolved),
          `${doc}:${line} broken relative link: ${target}`
        );

        if (anchorPart !== undefined && anchorPart !== "") {
          const headings = headingsOf(resolved);
          assert.ok(
            headings.has(anchorPart),
            `${doc}:${line} missing anchor "#${anchorPart}" in ${relative}`
          );
        }
      }
    }
  });

  test("compiler, skills and agent policies agree on diagnostics and imports", () => {
    const config = Schema.decodeSync(TsBase)(
      readFileSync(path.join(repoRoot, "tsconfig.base.json"), "utf-8")
    );

    const plugin = config.compilerOptions.plugins.find(
      (entry) => entry.name === "@effect/language-service"
    );

    assert.equal(plugin?.ignoreEffectSuggestionsInTscExitCode, false);
    assert.deepEqual(plugin?.allowedExperimentalApis, ["effect/ui"]);
    assert.deepEqual(plugin?.allowedUnstableApis, ["effect", "@effect"]);

    for (const doc of ["AGENTS.md", ".agents/skills/effect-ts/SKILL.md"]) {
      const policy = readFileSync(path.join(repoRoot, doc), "utf-8");
      assert.match(policy, /ignoreEffectSuggestionsInTscExitCode: false/u);
      assert.doesNotMatch(policy, /suggestions exit `?0`?/iu);
      assert.match(policy, /source-rooted `#` imports/u);
      assert.doesNotMatch(policy, /Do not introduce\s+`#`\s+aliases/iu);
    }
  });

  test("Effect skill documentation matches the workspace pins", () => {
    const skill = path.join(repoRoot, ".agents/skills/effect-ts");

    const versions = readFileSync(
      path.join(skill, "references/installed-version.md"),
      "utf-8"
    );

    const overview = readFileSync(path.join(skill, "SKILL.md"), "utf-8");

    const testing = readFileSync(
      path.join(repoRoot, ".agents/skills/testing/SKILL.md"),
      "utf-8"
    );

    const bun = rootManifest.packageManager;
    assert.ok(
      bun !== undefined && bun.startsWith("bun@") && versions.includes(bun)
    );
    assert.ok(
      readFileSync(path.join(repoRoot, "mise.toml"), "utf-8").includes(
        `bun = "${bun.slice(4)}"`
      )
    );
    assert.equal(
      rootManifest.catalogs?.["typescript"]?.["@types/bun"],
      bun.slice(4)
    );
    assert.equal(rootManifest.devDependencies?.["oxlint-tsgolint"], undefined);

    for (const catalog of Object.values(rootManifest.catalogs ?? {})) {
      assert.equal(catalog["oxlint-tsgolint"], undefined);
    }

    assert.match(versions, /`tsrs-lint` from `tsrs@/u);
    assert.match(testing, /`tsrs-lint` from `tsrs`/u);

    for (const name of [
      "effect",
      "@effect/vitest",
      "@effect/platform-bun",
      "@effect/tsgo",
      "tsrs",
      "oxlint",
      "oxfmt",
      "oxc-parser",
      "ultracite",
      "@rc312/oxlint-rules",
      "vitest",
    ]) {
      const pin = catalogPin(name);
      assert.ok(
        versions.includes(pin),
        `installed-version.md should reference ${pin}`
      );

      if (name === "effect") {
        assert.ok(overview.includes(pin), `SKILL.md should reference ${pin}`);
      }
    }
  });
});
