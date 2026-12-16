import assert from "node:assert/strict";
import path from "node:path";

import { it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { SyntaxKind } from "typescript/unstable/ast";
import type { Statement } from "typescript/unstable/ast";
import {
  isImportDeclaration,
  isExportDeclaration,
  isStringLiteralLikeNode,
} from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/async";
import type { Project } from "typescript/unstable/async";

const root = path.resolve(import.meta.dirname, "..");
const src = path.join(root, "src");
const config = path.join(root, "tsconfig.json");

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
};

const resolveLocal = (from: string, specifier: string) => {
  if (specifier.startsWith("#")) {
    const target = specifier.slice(1);

    return target.endsWith(".ts") ? target : `${target}.ts`;
  }

  if (specifier.startsWith(".")) {
    return path.posix.join(path.posix.dirname(from), specifier);
  }
};

const checkBoundary = (from: string, to: string) => {
  const [owner] = from.split("/");
  const [dependency] = to.split("/");

  if (owner === dependency || to === "deployment/target.ts") {
    return;
  }

  if (from === "cloudflare/admission.ts" && to === "rooms/broker.ts") {
    return;
  }

  if (owner === "local" && to === "cloudflare/gateway.ts") {
    return;
  }

  assert.ok(
    (owner === "deployment" || owner === "local") &&
      to === `${dependency}/${dependency}.ts`,
    `${from} imports ${to} across a slice boundary`
  );
};

const checkGraph = async ({ program }: Project) => {
  const graph = new Map<string, string[]>();
  const names = await program.getSourceFileNames();
  const prefix = `${src.replaceAll(path.sep, "/")}/`;

  const files = names.filter((file) =>
    file.replaceAll(path.sep, "/").startsWith(prefix)
  );

  const sources = await Promise.all(
    files.map((file) => program.getSourceFile(file))
  );

  for (const source of sources) {
    assert.ok(source);
    const from = path.relative(src, source.fileName).replaceAll(path.sep, "/");
    const dependencies: string[] = [];

    for (const statement of source.statements) {
      const specifier = runtimeImport(statement);

      if (!specifier) {
        continue;
      }

      if (from === "deployment/target.ts") {
        assert.match(specifier, /^effect(?:\/|$)/u);
      }

      const to = resolveLocal(from, specifier);

      if (to !== undefined) {
        checkBoundary(from, to);
        dependencies.push(to);
      }
    }

    graph.set(from, dependencies);
  }

  assert.ok(graph.has("deployment/target.ts"));
  assert.ok(graph.has("cloudflare/gateway.ts"));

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

it.effect("keeps runtime imports acyclic and inside slice boundaries", () =>
  Effect.gen(function* checkArchitecture() {
    const api = yield* Effect.acquireRelease(
      Effect.sync(() => new API({ cwd: root })),
      (client) =>
        Effect.tryPromise(() => client.close()).pipe(
          Effect.result,
          Effect.map(Result.getOrThrow)
        )
    );

    const snapshot = yield* Effect.acquireRelease(
      Effect.tryPromise(() => api.updateSnapshot({ openProjects: [config] })),
      (current) =>
        Effect.tryPromise(() => current.dispose()).pipe(
          Effect.result,
          Effect.map(Result.getOrThrow)
        )
    );

    const project = snapshot.getProject(config);
    assert.ok(project);
    yield* Effect.tryPromise(() => checkGraph(project));
  })
);
