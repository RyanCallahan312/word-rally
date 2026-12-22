# Verification Triad: Oracles, Stryker & `mutant-cafe`

`@tanstack/oracles` (`bun run oracle:gaps --daemon`) exclusively mutation-tests oracle-owned `src/` files. Stryker (`bun run test:mutation` / `bun run verify`) targets only non-oracle sources in `stryker.config.ts` and runs `*.test.ts` suites. Remove a target from Stryker when an oracle takes ownership.

Word Rally runs three complementary fault-injection tools because each catches a distinct class of regressions:

| Dimension | `@tanstack/oracles` (`oracle:gaps`) | `stryker-js-effect` (`mutate:local`) | `mutant-cafe` (`mutate:contracts`) |
| --- | --- | --- | --- |
| **Role** | Prove stateful domain laws against an independent model and verify the oracle itself has no blind spots | Grade the Vitest suite for internal logic and Effect concurrency blind spots | Grade the Vitest suite for exported Effect type/contract blind spots |
| **Faults injected** | Expression/control-flow schemata (`===`/`!==`, `<`/`<=`, `&&`/`||`, `field-drop`, `delete-call`, `return-undefined`) + authored patches | Oxc AST mutators + TS filter + **3 Effect 4 concurrency mutators**: `AtomicUpdateSplit`, `SynchronizationRemoval`, `FinalizerEscape` | Type-directed body replacements from `tsconfig`: `Effect.succeed(synthesized)`, `Effect.fail(tag)`, error swallowing (`E` → success), `TagToDefect`, `Effect.die`, `Effect.never`, `Option`/`Stream` stubs, failing/dying `Layer`s |
| **Tests run** | Owning `*.oracle.ts` files only | Package/slice `*.test.ts` suites via `tools/vitest.mutation.config.ts` | Related Vitest tests (full-suite fallback) in scratch copies |
| **Survivor policy** | Zero exits: every gap is a missing law, history, observation, dead code, or reportable framework bug | Kill meaningful gaps; triage genuine equivalents via `stryker feedback <id> --not-useful` | Missed mutants indicate an unasserted exported `E` tag, return union member, or `Layer` failure |

## 1. Repo-Specific `@tanstack/oracles` Conventions

Follow the `.agents/skills/oracles-*` skills for general workflow; apply these repo-specific standards:

- **Timely, granular checkpoints:** Observe state at each promised transition—especially **before** `Fiber.interrupt` or scope teardown—so finalizers cannot hide socket/writer leaks. Keep distinct invariants as separate structured fields rather than one collapsed boolean.
- **`ORC-015` reach quality:** Build constructed histories from varied `base` plans (`build: (base) => ...` preserving unrelated fields/suffixes) rather than constant fixtures. Express `reached` via semantic predicates on the plan, trace, or probes—not fixture equality, hardcoded seed coordinates, or short-circuited input flags. Keep default `bases` (5) unless a timing budget justifies lower, and size `runs` to explore cross-product dimensions.
- **Durable `law.authority` (`ORC-001`):** Cite lasting sources (`README.md` sections, `wire.ts`, active tests, or dated maintainer decisions) rather than production comments, deleted docs, or pruned tests.
- **Full domain coverage:** Cover all union members and edge domains claimed by the law (all 5 web `Control` commands, all 6 `GameState` phases for `restoreThemes`, HTTP `400`/`401`/`404`/`409`/`429`/`500` refusals, differing puzzle levels, non-prefix hidden indices, repeated-letter racks).
- **`@tanstack/oracles@0.0.7` `Effect.fnUntraced` ownership caveat:** Compiler-backed `ownership(...)` follows normal TypeScript references (`Turn` → `seats.ts`) but treats `Effect.fnUntraced(...)` initializers as module data and skips their generator bodies. List helper modules called only inside `Effect.fnUntraced` (such as `src/rooms/broker.ts` in `rooms.oracle.ts`) explicitly in `owns:` and confirm selection with `bun run oracle:gaps:changed`.
- **Unkillable framework mutants:** Module-load `setup-error` mutants (e.g., `Context.Service` or top-level `Schema` mutated to `undefined`) and TS-narrowing no-ops cannot be killed by any oracle; document their exact keys as upstream framework issues rather than silently waiving them.
- **Selection:** `bun run oracle:gaps:changed [--base <ref>] [--no-daemon]` uses the daemon by default and covers changed sources and sources owned by changed oracles. For uncommitted edits, select files explicitly. Use `bun run oracle:replay` to reproduce failures.

### Gap closure loop

1. Run `ORACLE_SEED=42 bun run test:oracles` (parallel packages). Fix broken baselines before launching gap checks.
2. Batch package-relative files in one command per package: `bun run oracle:gaps --package packages/<pkg> --config vitest.oracle.config.ts --source src/a.ts,src/b.ts --seed 42 --daemon`. Never run concurrent non-daemon checks against the same evidence store.
3. After a fix, repeat with `--gaps-of <prev-dir>` pointing to the completed run directory containing `results.json` for that package. Keep `--daemon` for warm retries. Finish with the full batch without `--gaps-of` to catch new gaps.

## 2. `stryker-js-effect` Workflow & Monorepo Pitfalls

- **Diff-scoped loop:** Run `bun run mutate:local` (`stryker run --since origin/main`), inspect survivors one at a time through the `stryker` MCP server (`bun run mutate:mcp`, registered in `mcp.json`), add the minimal behavioral assertion, and re-run that mutant via the MCP single-mutant tool.
- **Survivor taxonomy:**
  - *Equivalent* (e.g., `/-+$/` → `/-$/` after consecutive separators were already collapsed): mark `bun run stryker feedback <id> --not-useful --reason "..."` instead of writing a tautological test.
  - *Low-value* (tracing span names, Schema brand labels, diagnostic prose) and *runtime initialization errors*: ignore rather than coupling tests to internals.
  - *Meaningful gaps* (reconnect/retryable flags, synchronization/lock removal, state transitions, schema bounds): kill with behavioral assertions. Aim for 0 uncovered mutants and 0 meaningful unexplained survivors rather than a rigid 100% score.
- **Per-scope anti-masking (`bun run test:mutation [scope]`):** Scopes run in parallel. `bun run verify` selects diff-affected scopes; `bun run verify --all` mutates every Stryker scope. `--changed` includes working-tree and untracked files and runs whole affected scopes: forwarding `--since` can warn and fall back to a full run when a manifest changes. `tools/mutation.ts` and `stryker.config.ts` isolate scopes (`core`, `web`, `infra/rooms`, `infra/deployment`, `infra/local`, `infra/platform`, `puzzle-compiler`) so high `core` scores cannot mask weak `web` or `infra` coverage.
- **Sandbox & worker pitfalls:**
  - `tools/vitest.mutation.config.ts` aliases `@word-rally/core/*` directly to `packages/core/src/*` so cross-package `web`/`infra` tests hit mutated sources instead of stale `dist/` builds.
  - Packages with conditional `dist` defaults (`core`, `puzzle-compiler`) expose `"development": "./src/*.ts"` under `"imports"` (while `web` and `infra` map `"#*": "./src/*.ts"` directly) so Node-based Vitest workers resolve `#` imports.
  - Stryker runs Vitest under **Node 24**, not Bun—keep mutation-targeted test files platform-agnostic and separate any Bun-global-only runtime checks.
  - Keep `testTimeout: 30_000` in `tools/vitest.mutation.config.ts` (instrumented `MachineTest` BFS exceeds 5s), and bypass incremental cache (`--force` or single-mutant MCP re-run) when confirming a new assertion kills a prior survivor.
  - For Windows `pool: "threads"` and `windows-preload.mjs` safeguards, see [browser-visual-and-release-qa.md](./browser-visual-and-release-qa.md#windows-and-node-24-tooling-safeguards).

## 3. `mutant-cafe` Contract Mutation

- **Run:** After Stryker is green, run `bun run mutate:contracts` (or `bun run mutate:contracts -- --file packages/<pkg>/src/<file>.ts` to re-run one file) and inspect `mutants.out/missed.txt` + `mutants.out/diff/<id>.diff`.
- **What misses mean:** `TagToDefect` or error-swallow survivors mean tests checked generic failure instead of the specific tagged error in `E`; `Layer` survivors mean no test observes construction failure.
- **Wrapper & tsconfig mechanics:** `tools/contracts.ts` supports `--advisory-packages=<list>` and `--summary-md`, generates a temporary per-package tsconfig disabling `composite`, `incremental`, `noUnusedLocals`, and `noUnusedParameters` so whole-body stubs compile cleanly, and merges multi-package `--list --format json` outputs into one valid JSON array.
