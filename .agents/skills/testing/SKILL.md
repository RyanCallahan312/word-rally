---
name: testing
description: Word Rally testing, mutation, oracle, browser E2E, and visual theme QA methodology. Use whenever designing, writing, debugging, or reviewing tests, reproducing bugs, triaging oracle gaps or Stryker/mutant-cafe survivors, running browser/visual theme QA, or choosing verification gates before handoff or deploy. Do not use for copy-only edits, pure Effect refactors with no test changes (use effect-ts), or unrelated infra provisioning.
---

# Word Rally Testing Methodology

Prove caller-visible behavior at the smallest layer capable of rejecting a plausible wrong implementation:

- **Independent expectations:** Derive expected outcomes from domain rules or a shared pure reference ledger, not production helpers or mirrored branches.
- **Reproduce before fixing:** Confirm a failing assertion on unchanged production first (an extended oracle history for oracle-owned code, a deterministic barrier for a race, or a targeted property/boundary check).
- **Keep bar:** Keep a test only when it guards a realistic regression that types, Effect Schemas, Oxlint (zero suppressions), and existing properties/oracles miss. Extend an existing property, oracle, or table before adding another example test, and avoid change-detector snapshots or tautological assertions for equivalent mutants.

## Proof-Layer Router

Read only the reference file matching your task:

| Promise or risk | Layer / Entry point | Reference |
| --- | --- | --- |
| Wire JSON, persistence, schema validation, stateless invariants | `TestSchema.Asserts`, `missingPaths`, `effect/Arbitrary` (`it.prop` / `it.effect.prop` / `checkProperty`) | [references/effect-native-and-concurrency.md](./references/effect-native-and-concurrency.md) |
| Statechart transitions, planner/runtime agreement | `@typeonce/effect-machine/testing` (`MachineTest`) | [references/effect-native-and-concurrency.md](./references/effect-native-and-concurrency.md) |
| Locks, admission races, retries, timers, cancellation | `Deferred` / `scopedGate` / `checkpoints` + `TestClock` + `sleepWitness` | [references/effect-native-and-concurrency.md](./references/effect-native-and-concurrency.md) |
| Mounted UI logic, focus, query cache, browser subscriptions, module boundaries | `effect/ui/testing`, `effect/ui/html/testing`, `architecture.test.ts` | [references/effect-native-and-concurrency.md](./references/effect-native-and-concurrency.md) |
| Stateful/order-dependent domain laws | `@tanstack/oracles` (`*.oracle.ts`) + `bun run oracle:gaps` | [references/oracles-and-mutation.md](./references/oracles-and-mutation.md) |
| Internal AST & Effect concurrency test strength | `stryker-js-effect` (`bun run mutate:local`, `bun run mutate:mcp`) | [references/oracles-and-mutation.md](./references/oracles-and-mutation.md) |
| Exported Effect error channels (`E`) & `Layer` wiring | `mutant-cafe` (`bun run mutate:contracts`) | [references/oracles-and-mutation.md](./references/oracles-and-mutation.md) |
| Live DOM, focus restoration, bfcache, cross-browser E2E, theme layout/motion/WebGL, local stack & smoke | `test:ui:bombadil`, `qa:themes`, `record:themes`, `test:e2e`, `test:matrix`, `test:integration`, `smoke:*` | [references/browser-visual-and-release-qa.md](./references/browser-visual-and-release-qa.md) |
| Word Rally domain traps: core gameplay, room actors, web session/decoys, puzzle compiler & catalog | Concrete historical bug classes & guardrails | [references/domain-invariants.md](./references/domain-invariants.md) |

## Verification Gates & Boundaries

Type-aware Oxlint uses `tsrs-lint` from `tsrs` alongside the [package test rules](../../../tools/oxlint-package-tests.ts). Use static property seeds and deterministic clocks in tests. Browser recording and Bombadil are standalone commands with real browser lifecycles.

Choose the narrowest gate that proves the change; keep Turbo's cache warm between edit rounds and reserve `TURBO_FORCE=true` for final pre-release verification.

| Scope | Gate |
| --- | --- |
| Package edit | `bun run oxfmt <path>`, `bun run oxlint <path>`, `bun run --cwd packages/<pkg> test -- test/<file> [-t "<title>"]` |
| Standard pre-handoff | `bun run check`, `ORACLE_SEED=42 bun run test:oracles`, and `bun run oracle:gaps:changed` (or explicit `--source` for uncommitted oracle-owned edits) |
| Diff mutation hardening | `bun run mutate:local` (Stryker + MCP loop) → `bun run mutate:contracts` (`mutant-cafe`) |
| UI, themes, or transport | `bun run build` first, then `bun run qa:themes --themes <ids\|changed\|all> --strict`, `bun run test:ui:bombadil`, `bun run --cwd packages/infra dev --e2e`, `bun run test:matrix`, `bun run test:integration`; add `bun run record:themes --themes <ids\|changed\|all> --out <dir>` for visual review |
| Release verification | `bun run verify` (forced build, `check`, `test:oracles`, local workerd integration, `test:e2e`, `test:browser`, `test:matrix`, Stryker for diff-affected scopes). Use `bun run verify --all` for all Stryker scopes. |

`@tanstack/oracles` (`bun run oracle:gaps --daemon`) exclusively mutation-tests oracle-owned `src/` files. Stryker (`bun run test:mutation` / `bun run verify`) targets only non-oracle sources in `stryker.config.ts` and runs `*.test.ts` suites. Remove a target from Stryker when an oracle takes ownership.

`bun run test:mutation` parallelizes scopes and `bun run test:oracles` parallelizes packages. Run heavy commands one at a time. Fix failing oracle baselines before `oracle:gaps`; batch each package with `--source src/a.ts,src/b.ts`. `oracle:gaps:changed` uses `--daemon` by default (`--no-daemon` opts out). Use `--daemon` and `--gaps-of <prev-dir>` for retries. Never overlap non-daemon runs on the same store.

**Two operational boundaries:**

1. **Build before browser/visual harnesses:** `qa:themes`, `record:themes`, `test:e2e`, `test:browser`, and `test:matrix` load built `apps/web/dist/` and `packages/core/dist/` artifacts. Run `bun run build` after `src/` edits so those harnesses do not silently test stale bundles.
2. **Deploys stay decoupled from `verify`:** `bun run deploy:production` runs build, artifact fingerprinting, and Alchemy (via Varlock) without running the test suite. When asked for a "quick deploy," deploy directly rather than re-running `verify`.
