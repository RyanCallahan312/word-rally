# Word Rally Agent Context

## Skill Loading

Before substantial edits, run `bun run intent list` at the workspace root. Load the most specific dependency skill with `bun run intent load <package>#<skill>`. Report missing Intent dependencies instead of downloading a replacement.

## Environment & Tooling

- Install dependencies with `bun install --frozen-lockfile`. Invoke project scripts and installed binaries from the repository root with `bun run` rather than `bun x` or hardcoded `node_modules/.bin` paths.
- In a fresh worktree with an unchanged `bun.lock`, run `bun run worktree:warm` before builds or tests to link main-checkout `node_modules` instead of cold-installing. Remove shared links before changing dependencies.
- Prefer installed `node_modules/effect` source and declarations over upstream examples when APIs differ. Public APIs exported by installed `effect` and `@effect/*` packages—including APIs marked unstable—are permitted by the shared TypeScript config across app code, tests, tools, and skill examples. The compiler also permits experimental `effect/ui` APIs. Use source-rooted `#` imports inside `src/` and public package exports across workspaces.
- For Effect code, use [`.agents/skills/effect-ts/SKILL.md`](.agents/skills/effect-ts/SKILL.md). For testing, mutation, oracle, browser, or visual theme QA, use [`.agents/skills/testing/SKILL.md`](.agents/skills/testing/SKILL.md). For `packages/infra/.env.schema` or Varlock edits, load `bun run intent load varlock#varlock`.
- Avoid running regexes over `apps/web/dist/theme-*.css`: inlined 400–530 KB base64 WebP data URIs trigger multi-minute backtracking hangs. Inspect source CSS under `apps/web/artwork/experiments/` instead.

## Before the First Edit

Model domain concepts with Effect Schema. Identify the owning slice, writer and resource scope. Trace the normal entry point and use its existing capabilities. Choose the smallest test that observes the promise. For lifecycle or authority changes, record the entry point, owner, cancellation protocol, vulnerable sequence and proof case in the plan or handoff.

## Verification & Completion Criteria

Type-aware Oxlint uses `tsrs-lint` from `tsrs`. Warnings, unused disables and diagnostic suppressions fail verification.

Work from the narrowest check outward:

- Format/lint touched files: `bun run oxfmt <path>` and `bun run oxlint <path>`.
- Run a single Vitest file or case: `bun run --cwd packages/core test -- test/<path> [-t "<title>"]` (substitute package name as needed).
- Tooling/lint/config changes: `bun run check:tools` and `bun run test:tools`.
- Standard completion gate: `bun run check` (`lint`, `typecheck`, `check:tools`, `check:effect-skill`, `boundaries`, `test`, and `test:tools`).
- Additional behavioral checks: `ORACLE_SEED=42 bun run test:oracles`, `bun run oracle:gaps:changed` (daemon by default; `--no-daemon` for a one-off run; committed diff against `origin/main...HEAD`; pass `--base <ref>` for another base), and `bun run test:ui:bombadil` (disposable local room stack).
- `@tanstack/oracles` (`bun run oracle:gaps --daemon`) exclusively mutation-tests oracle-owned `src/` files. Stryker (`bun run test:mutation` / `bun run verify`) targets only non-oracle sources in `stryker.config.ts` and runs `*.test.ts` suites. Remove a target from Stryker when an oracle takes ownership.
- `bun run verify` mutates diff-affected scopes by default; `bun run verify --all` mutates every Stryker scope. `bun run test:mutation` parallelizes scopes and `bun run test:oracles` parallelizes packages. Run heavy suites one at a time.
- Do not add GitHub Actions workflows (`.github/workflows/`); all verification, mutation checks, and deployments run locally.

**Zero-diagnostic invariant:** Lint, formatting, typecheck, builds, and tests exit `0` with zero errors, warnings, hints, Vitest stderr, skipped tests, or unexpected Effect `Warn`/`Error`/`Fatal` logs. `ignoreEffectSuggestionsInTscExitCode: false` causes Effect language-service suggestions to fail `tsrs`. Capture intentional logged warnings via `createLogCapture` / `expectWarnings` from `@word-rally/test-support/logs`. Fix causes rather than silencing diagnostics with disable comments, ignores, or relaxed configs.

Shared test utilities for every package live in `@word-rally/test-support/{logs,sync,memory-fs,env,schema-coverage}`.

## Oracle-Owned Code (`@tanstack/oracles`)

Use the `.agents/skills/oracles-*` skills (`oracles-explore`, `oracles-design`, `oracles-review`, `oracles-evaluate-review`) when working on oracle files (`{apps,packages}/*/test/**/*.oracle.ts`) or oracle-owned `src/` files. Repo-specific constraints:

- Work oracle-first: reproduce confirmed bugs as a failing law/history on unchanged production before fixing production; propose new or changed laws for maintainer approval before adopting them.
- Fix failing oracle baselines first. Batch sources per package: `bun run oracle:gaps --package <apps|packages>/<pkg> --config vitest.oracle.config.ts --source src/a.ts,src/b.ts --seed 42 --daemon`. Add `--gaps-of <prev-dir>` for focused retries. Never overlap non-daemon checks against the same store.
- Run gap checks in the background to a unique non-`/tmp` log through `oracle-gaps: done` (stop only by recorded PID). Check the exit code and `results.json`.
- Lint oracle files with `bun run lint` / `bun run oxlint` and typecheck with `bun run typecheck` (this repo uses `tsrs` + Oxlint rather than ESLint, and Vitest strips types without checking them).
- Production `src/` files cannot use `process.env.NODE_ENV` state probes (`anti-slop/no-dev-env-branch`, `processEnvInEffect`); use `reached(...)` or `observe("reach", ...)` instead.
