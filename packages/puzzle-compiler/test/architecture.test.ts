import assert from "node:assert/strict";
import path from "node:path";

import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { SyntaxKind } from "tsrs/ast";
import type { Statement } from "tsrs/ast";
import {
  isExportDeclaration,
  isImportDeclaration,
  isStringLiteralLikeNode,
} from "tsrs/ast/is";
import { API } from "tsrs/async";
import type { Project } from "tsrs/async";

const root = path.resolve(import.meta.dirname, "..");
const src = path.join(root, "src");
const config = path.join(root, "tsconfig.json");

const pureModules = new Set([
  "schema.ts",
  "lexicon.ts",
  "solver.ts",
  "review.ts",
  "emit.ts",
]);

const runtimeImport = (statement: Statement) => {
  if (
    (isImportDeclaration(statement) &&
      statement.importClause?.phaseModifier !== SyntaxKind.TypeKeyword) ||
    (isExportDeclaration(statement) && !statement.isTypeOnly)
  ) {
    const specifier = statement.moduleSpecifier;

    if (specifier && isStringLiteralLikeNode(specifier)) {
      return specifier.text;
    }
  }

  return null;
};

const resolveLocal = (from: string, specifier: string) => {
  if (specifier.startsWith("#")) {
    const target = specifier.slice(1);

    return target.endsWith(".ts") ? target : `${target}.ts`;
  }

  if (specifier.startsWith(".")) {
    return path.posix.join(path.posix.dirname(from), specifier);
  }

  return null;
};

const checkBoundary = (from: string, specifier: string, to: string | null) => {
  if (from === "schema.ts") {
    assert.ok(
      to === null,
      `schema.ts must not import local runtime module ${to ?? ""}`
    );
  }

  if (pureModules.has(from)) {
    assert.ok(
      !specifier.startsWith("@effect/platform"),
      `Pure module ${from} must not import ${specifier}`
    );

    if (to !== null) {
      assert.ok(
        pureModules.has(to),
        `Pure module ${from} must not depend on boundary module ${to}`
      );
    }
  }

  if (from === "workspace.ts") {
    assert.ok(
      !specifier.startsWith("@effect/platform-bun"),
      `workspace.ts must stay platform-agnostic (found ${specifier})`
    );
    assert.notEqual(to, "cli.ts", "workspace.ts must not import cli.ts");
  }
};

const checkGraph = async ({ program }: Project) => {
  const graph = new Map<string, string[]>();
  const names = await program.getSourceFileNames();
  const prefix = `${src.replaceAll(path.sep, "/")}/`;

  const files = names.filter((file) =>
    file.replaceAll(path.sep, "/").startsWith(prefix)
  );

  const sources = await Promise.all(
    files.map(async (file) => await program.getSourceFile(file))
  );

  for (const source of sources) {
    assert.ok(source);
    const from = path.relative(src, source.fileName).replaceAll(path.sep, "/");
    const dependencies: string[] = [];

    for (const statement of source.statements) {
      const specifier = runtimeImport(statement);

      if (specifier === null || specifier === "") {
        continue;
      }

      const to = resolveLocal(from, specifier);
      checkBoundary(from, specifier, to);

      if (to !== null) {
        dependencies.push(to);
      }
    }

    graph.set(from, dependencies);
  }

  assert.ok(graph.has("schema.ts"));
  assert.ok(graph.has("workspace.ts"));
  assert.ok(graph.has("cli.ts"));

  const done = new Set<string>();

  const visit = (file: string, chain: readonly string[]) => {
    if (done.has(file)) {
      return;
    }

    assert.ok(!chain.includes(file), [...chain, file].join(" -> "));
    const dependencies = graph.get(file);
    assert.ok(dependencies, file);

    for (const dependency of dependencies) {
      visit(dependency, [...chain, file]);
    }

    done.add(file);
  };

  for (const file of graph.keys()) {
    visit(file, []);
  }
};

class TypeScriptApiError extends Schema.TaggedError<
  TypeScriptApiError,
  { readonly brand: unique symbol }
>()("TypeScriptApiError", { cause: Schema.Defect() }) {}

const fromApi = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new TypeScriptApiError({ cause }),
  });

it.effect("keeps runtime imports acyclic and inside pure/boundary layers", () =>
  Effect.gen(function* checkImports() {
    const api = yield* Effect.acquireRelease(
      Effect.sync(() => new API({ cwd: root })),
      (instance) =>
        fromApi(async () => {
          await instance.close();
        }).pipe(Effect.orDie)
    );

    const snapshot = yield* Effect.acquireRelease(
      fromApi(async () => await api.createSnapshot({ openProjects: [config] })),
      (current) =>
        fromApi(async () => {
          await current.dispose();
        }).pipe(Effect.orDie)
    );

    const project = snapshot.getConfiguredProject(config);
    assert.ok(project);
    yield* fromApi(async () => {
      await checkGraph(project);
    });
  })
);
