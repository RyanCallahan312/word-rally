# Workspace architecture

## Workspaces and dependency direction

| Location | Owner and runtime |
| --- | --- |
| `apps/web` | Browser entry, Effect UI, themes and the Bun build. Browser and visual harnesses live in `test/`. |
| `packages/core` | Pure game logic, catalog, scoring and protocol. Public subpaths resolve to built modules. |
| `packages/puzzle-compiler` | Offline puzzle generation and review. |
| `packages/infra` | Cloudflare Worker, room actors, local stack and deployment. |
| `packages/test-support` | Shared test harness. Import public subpaths such as `@word-rally/test-support/sync`. |
| `tools/` | Repository runners, lint plugins and contracts. |

Use package exports across workspaces. Run `bun run boundaries` to check the graph. Keep versions in the root Bun catalogs, declare imported dependencies in each consuming workspace and run `bun install` after dependency changes. The core library uses `catalog:effect` for its peer and development dependency. See the [package contracts](../../../../tools/package-contract.test.ts).

## Slice layout

For example, a billing capability could use this layout.

```text
src/
  billing/
    model.ts           Invoice and InvalidInvoice schemas, pure transitions
    service.ts         make, InvoiceService and its layer
    billing.ts         named exports and currentInvoice accessor
test/
  architecture.test.ts package graph check
  billing.test.ts      replacement behavior and seeded property
```

- Use source-rooted `#billing/model` and `#billing/service` inside `src/`
  (`strict/prefer-source-imports`). Import `../src/billing/billing.ts` from
  the package test. Keep leaves independent of their own public entry.
- `strict/no-incidental-facade` permits the local, platform and rooms facades listed in [Oxlint](../../../../oxlint.config.ts). Keep exports selective.
- Keep schema values and pure predicates in the model. Add internal modules
  when a distinct lifetime or dependency warrants the split. For a dependency
  cycle, move the needed contract to its consumer and supply the implementation
  at the app boundary. A single callback can suffice for a narrow port.
- For a shared record, give one service authority over admission and persistence.
  Expose named transitions, rebuild validated field groups through their owners,
  and serialize the read/check/write sequence. A layer-local lock only protects
  callers sharing that instance; use storage-level concurrency control across
  processes. Never expose arbitrary partial updates. See [Domain and Slice Design](./domain-design.md) for the graduation ladder, subdomain organization, guarded field groups, and port-inversion patterns.

## Enforced conventions

- Derive shapes from schemas or factories (`strict/no-handwritten-object-type`).
  Follow the [service factory and operation naming rules](./services-layers.md).
- `strictEffectProvide` applies to `packages/*/src/**`. Return requirements to
  consumers, compose layers with `Layer.provide`, and provide the application
  graph at the runtime boundary.
- In `src/`, `strict/no-node-builtins`, `no-console`, `node/no-process-env`
  and restricted imports exclude Node built-ins, global console calls,
  direct environment reads and test dependencies. Use platform services,
  Effect logging and `Config`. For line comments, `strict/no-comment` requires
  rationale: `// Why:`, `// Invariant:`, `// Safety:` or `// Compat:`.
- The `src/` compiler rules ban `JSON.parse` and `JSON.stringify` (`globalJson`,
  `globalJsonInEffect`), `async` functions (`asyncFunction`), and `Effect.Do`
  (`effectDoNotation`). Use `Schema.fromJsonString` for JSON codecs and
  `Effect.gen` or `Effect.fn` for composition.
- When translating an error, retain the original as `cause`
  (`require-cause-when-narrowing`). Bound retries (`no-unbounded-retry`).
- Use decoded domain types, or `Schema.Json` for arbitrary JSON, rather than
  `unknown` parameters or results (`no-unknown-parameters`, `no-unknown-returns`).
  Model finite names with `Schema.Literals` and match exhaustively
  (`no-name-comparison`). Use `Duration` for intervals and `DateTime.Utc` for
  instants (`no-raw-time`).
- Yield services from context instead of passing them as arguments
  (`no-service-parameters`). Stream large inputs with `fs.stream(path)`
  rather than buffering the whole file (`stream-large-files`).
- At app entrypoints prefer structured logs (`Logger.consoleJson` with
  `Logger.layer`) and, when exporting telemetry, the built-in OTLP modules in
  `effect/observability`. For Bun programs,
  configure exporters and their shutdown in the app, not a library.
  See [runtime and observability](./runtime-observability.md).

## Verify module boundaries

Use the [Word Rally architecture tests](../../testing/references/effect-native-and-concurrency.md#6-headless-effect-ui--architecture-boundaries) to check module boundaries.
