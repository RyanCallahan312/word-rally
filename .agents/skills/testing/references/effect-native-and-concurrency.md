# Effect-Native, Statechart, Concurrency & Headless UI Testing

## 1. `@effect/vitest` 4.2.1 & Repo Enforcement

All four packages and `tools/vitest.config.ts` load `packages/test-support/setup.ts`, which registers `addEqualityTesters()` and fails on unexpected `Warn`/`Error`/`Fatal` Effect logs across tests (`aroundEach`) and suite hooks (`aroundAll`). Package `test` scripts run through `tools/run-vitest.ts` (`StrictReporter`), which fails on stderr, stray console output, skipped/todo tests, or `--reporter`/`--watch` bypasses.

- **Runner choice:** Use `it.effect` by default (provides `Scope.Scope`, `TestClock`, and `TestConsole`), `it.live` only when real OS/process/esbuild/git I/O is the contract under test, and plain `it` for synchronous pure logic.
- **Built-in scopes:** Both `it.effect` and `it.live` already provide `Scope.Scope`; open an inner `Effect.scoped` only when closing that narrower lifetime mid-test is itself an observed event (such as proving temp-file cleanup or socket teardown before test exit).
- **Per-test layers:** Use `it.layer(..., { buildPerTest: true })` instead of repeating `.pipe(Effect.provide(runtime))` in every test.
- **Mechanically enforced by Oxlint (`tools/oxlint-package-tests.ts`):** No manual Effect runners (`Effect.runPromise`/`runSync`/`runPromiseExit`/`runFork`, superseding generic upstream `Effect.runSync` notes in `effect-ts/references/testing.md`), no redundant top-level `Effect.scoped`, no Vitest global/module/timer patching (`vi.spyOn`/`stubGlobal`/`stubEnv`/`mock`/`useFakeTimers`—inject `Layer`, `ConfigProvider.layer`, `memoryFileSystemLayer`, or `TestClock` instead), and explicit `seed` on every `it.prop`, `it.effect.prop`, `it.live.prop`, `test.prop`, and `checkProperty(...)`.
- **Error-channel assertions:** Assert the specific tagged error class/tag, structured fields, and `Redacted.isRedacted(error.cause)` for sensitive causes rather than generic failure or `.message` checks.

## 2. Shared Test Harness (`@word-rally/test-support`)

| Import | Purpose |
| --- | --- |
| `@word-rally/test-support/sync` | `checkpoints`, `scopedGate` (`Deferred` barriers), `sleepWitness` (proves `TestClock.sleep` is registered before `TestClock.adjust`), and bounded watchdogs (`HarnessWatchdogError`). |
| `@word-rally/test-support/memory-fs` | `memoryFileSystemLayer` — hermetic in-memory `FileSystem` with file/dir mutual exclusion, non-empty `remove` guards, directory `rename`, preserved `ino`/`mtime`, `chmod`/mode tracking, append flags (`a`/`ax`), Windows `\` normalization, and scoped temp cleanup. Prefer it over temp dirs or reading built `dist/` files in unit tests. |
| `@word-rally/test-support/logs` | `createLogCapture` / `expectWarnings` (provide the capture to the operation and call `verify()` or `verifyOnFinished()`) and `runChecks` (`AggregateError` cleanup aggregation). |
| `@word-rally/test-support/schema-coverage` | `missingPaths(SchemaAST.toEncoded(codec.ast), corpus)` (walks objects, arrays, unions, and recursive `Suspend` nodes) and `checkProperty` (wraps `Arbitrary.checkEffect` with shrunk counterexample + replay token). |
| `@word-rally/test-support/env` | `isolatedTestEnv`, `makeTestDir`, `makeSuiteDir` — allowlisted sandboxed `HOME`/`TMPDIR`/`XDG_*` with neutralized Git config for `it.live` subprocess tests. |

## 3. Schemas, Properties & Model Sequences

- **Schema codecs:** Pair `TestSchema.Asserts` (`verifyRoundTripEffect`, `arbitrary().verifyGeneration`, `decoding().failEffect`) with `missingPaths` over a representative corpus so optional fields and union branches cannot go unexercised.
- **Cross-field filter pitfall:** Schemas with strict cross-field `makeFilter` constraints (like `CandidateSpec`) exhaust random generation and silently produce empty arrays (`candidates: []`). Attach a constructive `arbitrary` annotation that builds correlated valid values, and inspect the generated distribution.
- **Command-sequence models:** Model actions with `Schema.TaggedUnion`, generate histories with `Arbitrary.array(Arbitrary.schema(Action), ...)`, maintain a minimal independent reference state (sharing a pure ledger like `packages/core/test/support/claim-ledger.ts` when an oracle covers the same rules), and assert agreement after every step without reading production state to plan moves.
- **Keep module top-level light:** Construct models and harnesses inside tests or per-test layers rather than at module import time; module-level construction triggers Stryker static mutants that rerun the entire suite.

## 4. Statecharts (`@typeonce/effect-machine/testing`)

- **Pure planners (`Campaign`):** Pair `MachineTest.analyze` (unreachable states/dead transitions) with `MachineTest.check` and `MachineTest.scenarios` asserting 100% transition/branch coverage **and** domain invariants. Branch coverage alone does not prove sequence safety (100% declared branches missed a 6-event replay bug until an invariant was added), and guards inside a branch body (like `allFound`) still need scenarios that reach them.
- **Live runtime machines (`RoomConnection`):** Drive `MachineTest.runtimeCommands` (`sendCommand`, `advanceCommand`, `checkpointCommand`, `stopCommand`) + `verifyCausalCommands` + `runtimeInvariants` + `assertPlannerRuntimeAgreement` across all phases (`AwaitingBoard`, `Online`, `Confirming`, terminal) and all `Control` union members, with `advanceArbitrary` crossing actual deadlines (such as the 5s confirmation timeout).

## 5. Deterministic Concurrency, Timers & Fault Injection

- **Witness timers instead of yielding:** Fork the sleeper with `Effect.forkChild(..., { startImmediately: true })`, await `sleepWitness().awaitArmed(duration)` (or a `Deferred` entered inside the lock/I/O boundary), assert `duration - 1ms` has not fired, then advance `1ms` and assert the transition. Avoid `Effect.yieldNow` luck.
- **Force overlap with `Deferred` / `scopedGate`:** Hold the critical section open (`database.transaction` under `Semaphore.make(1)`, or `publishAtomic` between `writeFileString` and `rename`), start the rival fiber (`webSocketClose`, pipelined `webSocketMessage`, `alarm()`, rival `publishAtomic`, or `Fiber.interrupt`), confirm the rival blocks, then release or interrupt and verify state plus permit/temp cleanup.
- **Sample status before `Fiber.interrupt`:** Scope teardown runs finalizers (closing sockets, clearing refs) that mask leaks if inspected only after interruption.
- **Capability fault injection:** Inject failures via `FileSystem` stage wrappers, `HttpClient` fixtures, or Effect `Clock` failures rather than test-only production hooks.

## 6. Headless Effect UI & Architecture Boundaries

- **Effect UI test doubles:** Use `Story` for pure update/command/subscription logic; mounted `HtmlPlay` (`Game` + real `session` + `TestHost` + `TestHtmlHost` + `TestQuery` + `TestClock` + `sleepWitness`) for integrated gameplay models (`mounted.model.test.ts`), asserting actual `TestHtmlHost.activeElement()` focus and `TestQuery.fetches`; `TestImages.layer` for image preload/fallback; `TestAnimationFrames`, `TestMediaQueries`, and `TestGlobalEvents` for `src/theme/browser.ts` hooks (verifying active listener counts drop to `0` on teardown); and `HtmlServer.renderToHtml(Landing, ...)` for static SSR parity (`landing.ssr.test.ts`).
- **Module-graph tests (`architecture.test.ts`):** Wrap TypeScript 7's `API` in `it.effect` + `Effect.acquireRelease`, inspect both relative `.` and `#` subpath imports (packages use `#` imports via `strict/prefer-source-imports`), and enforce acyclic pure-domain isolation.
