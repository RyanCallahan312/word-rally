import type { RuleTester } from "oxlint/plugins-dev";

type Rule = Parameters<RuleTester["run"]>[1];

type Visitor = ReturnType<NonNullable<Rule["create"]>>;

type Call = Parameters<NonNullable<Visitor["CallExpression"]>>[0];

type AstNode = Call["parent"];

const keyName = (key: AstNode, computed = false): string | null | undefined => {
  if (key.type === "Identifier" && !computed) {
    return key.name;
  }

  if (key.type === "Literal") {
    return String(key.value);
  }

  if (key.type === "TemplateLiteral" && key.expressions.length === 0) {
    return key.quasis[0]?.value.cooked;
  }

  return undefined;
};

const forbiddenMembers = (
  owner: string,
  names: readonly string[],
  message: string
): Rule => ({
  create(context) {
    const owners = new Set([owner]);

    const report = (node: AstNode, name: string | null | undefined) => {
      if (name !== undefined && name !== null && names.includes(name)) {
        context.report({
          node,
          message: `${message} instead of ${owner}.${name} in tests.`,
        });
      }
    };

    return {
      ImportDeclaration(node) {
        const source = node.source.value;

        if (
          owner === "Effect"
            ? source !== "effect" && source !== "effect/Effect"
            : source !== "vitest" && source !== "@effect/vitest"
        ) {
          return;
        }

        for (const spec of node.specifiers) {
          if (
            spec.type === "ImportNamespaceSpecifier" &&
            source === "effect/Effect"
          ) {
            owners.add(spec.local.name);
          }

          if (spec.type !== "ImportSpecifier" || spec.importKind === "type") {
            continue;
          }

          const name = keyName(spec.imported);

          if (name === owner) {
            owners.add(spec.local.name);
          }

          if (owner === "Effect") {
            report(spec, name);
          }
        }
      },
      VariableDeclarator(node) {
        if (node.init?.type !== "Identifier" || !owners.has(node.init.name)) {
          return;
        }

        if (node.id.type === "Identifier") {
          owners.add(node.id.name);
        }

        if (node.id.type !== "ObjectPattern") {
          return;
        }

        for (const field of node.id.properties) {
          if (field.type === "Property") {
            report(field, keyName(field.key, field.computed));
          }
        }
      },
      MemberExpression(node) {
        if (node.object.type === "Identifier" && owners.has(node.object.name)) {
          report(node, keyName(node.property, node.computed));
        }
      },
    };
  },
});

const registration = (
  call: Call
): { readonly property: boolean; readonly scoped: boolean } | undefined => {
  let target = call.callee;
  let property = false;

  while (
    target.type === "MemberExpression" ||
    target.type === "CallExpression"
  ) {
    if (target.type === "CallExpression") {
      target = target.callee;
      continue;
    }

    const name = keyName(target.property, target.computed);

    if (name === "effect" || name === "live") {
      if (
        target.object.type !== "Identifier" ||
        !["it", "test"].includes(target.object.name)
      ) {
        return undefined;
      }

      return { property, scoped: true };
    }

    if (name === "prop") {
      property = true;
    } else if (
      name === undefined ||
      name === null ||
      !["only", "skip", "fails", "each"].includes(name)
    ) {
      return undefined;
    }

    target = target.object;
  }

  if (target.type !== "Identifier") {
    return undefined;
  }

  if (["effect", "live"].includes(target.name)) {
    return { property, scoped: true };
  }

  if (
    target.name === "prop" ||
    (property && ["it", "test"].includes(target.name))
  ) {
    return { property: true, scoped: false };
  }

  return undefined;
};

const isScope = (node: AstNode) =>
  node.type === "MemberExpression" &&
  node.object.type === "Identifier" &&
  node.object.name === "Effect" &&
  ["scoped", "scopedWith"].includes(
    keyName(node.property, node.computed) ?? ""
  );

const noRedundantScope: Rule = {
  create(context) {
    const callbacks = new Set<AstNode>();

    const check = (result: AstNode) => {
      if (result.type !== "CallExpression") {
        return;
      }

      const target = result.callee;

      const pipe =
        target.type === "MemberExpression"
          ? keyName(target.property, target.computed) === "pipe"
          : keyName(target) === "pipe";

      if (pipe && target.type === "MemberExpression") {
        check(target.object);
      }

      for (const stage of pipe ? result.arguments : [target]) {
        const scope = stage.type === "CallExpression" ? stage.callee : stage;

        if (isScope(scope)) {
          context.report({
            node: scope,
            message:
              "Return the effect directly; effect and live tests already provide a test scope.",
          });
        }
      }
    };

    return {
      CallExpression(node) {
        const test = registration(node);

        if (test?.scoped !== true) {
          return;
        }

        const callback = node.arguments.at(test.property ? 2 : 1);

        if (
          callback?.type !== "ArrowFunctionExpression" &&
          callback?.type !== "FunctionExpression"
        ) {
          return;
        }

        callbacks.add(callback);

        if (callback.body) {
          check(callback.body);
        }
      },
      ReturnStatement(node) {
        let { parent } = node;

        while (
          parent.type !== "Program" &&
          parent.type !== "FunctionDeclaration" &&
          parent.type !== "FunctionExpression" &&
          parent.type !== "ArrowFunctionExpression"
        ) {
          ({ parent } = parent);
        }

        if (callbacks.has(parent) && node.argument) {
          check(node.argument);
        }
      },
    };
  },
};

const hasSeed = (
  options: AstNode | undefined,
  path: readonly string[]
): boolean => {
  if (
    !options ||
    (options.type === "Identifier" && options.name === "undefined") ||
    (options.type === "UnaryExpression" && options.operator === "void") ||
    (options.type === "Literal" && options.value === null)
  ) {
    return false;
  }

  if (
    options.type === "TSAsExpression" ||
    options.type === "TSSatisfiesExpression"
  ) {
    return hasSeed(options.expression, path);
  }

  if (!path.length) {
    return true;
  }

  if (options.type !== "ObjectExpression") {
    return options.type !== "Literal";
  }

  const field = options.properties.findLast(
    (entry) =>
      entry.type === "SpreadElement" ||
      keyName(entry.key, entry.computed) === path[0]
  );

  return (
    field?.type === "SpreadElement" || hasSeed(field?.value, path.slice(1))
  );
};

const requirePropertySeed: Rule = {
  create(context) {
    const helpers = new Set<string>();

    return {
      ImportDeclaration(node) {
        if (node.source.value !== "@word-rally/test-support/schema-coverage") {
          return;
        }

        for (const spec of node.specifiers) {
          if (
            spec.type === "ImportSpecifier" &&
            keyName(spec.imported) === "checkProperty"
          ) {
            helpers.add(spec.local.name);
          }
        }
      },
      CallExpression(node) {
        const helper =
          node.callee.type === "Identifier" && helpers.has(node.callee.name);

        if (!helper && registration(node)?.property !== true) {
          return;
        }

        if (
          !hasSeed(
            node.arguments.at(helper ? 2 : 3),
            helper ? ["seed"] : ["arbitrary", "seed"]
          )
        ) {
          context.report({
            node,
            message: helper
              ? "Pass { seed } as the third checkProperty argument."
              : "Pass { arbitrary: { seed } } as the fourth property test argument.",
          });
        }
      },
    };
  },
};

interface Plugin {
  meta: { name: string };
  rules: Record<string, Rule>;
}

const plugin: Plugin = {
  meta: { name: "package-tests" },
  rules: {
    "no-manual-runner": forbiddenMembers(
      "Effect",
      ["runPromise", "runSync", "runPromiseExit", "runFork"],
      "Use it.effect"
    ),
    "no-redundant-scope": noRedundantScope,
    "no-vitest-patching": forbiddenMembers(
      "vi",
      [
        "stubGlobal",
        "stubEnv",
        "spyOn",
        "mock",
        "doMock",
        "useFakeTimers",
        "setSystemTime",
      ],
      "Inject test dependencies"
    ),
    "require-property-seed": requirePropertySeed,
  },
};

export default plugin;
