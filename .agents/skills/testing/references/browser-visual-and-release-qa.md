# Live-Browser LTL, Cross-Browser E2E, Visual Theme QA & Release Verification

Run `bun run build` before `test:e2e`, `test:browser`, `test:matrix`, `qa:themes`, or `record:themes`—they load built `packages/web/dist/` and `packages/core/dist/` outputs and silently test stale bundles if you skip rebuilding.

## 1. Live-Browser LTL Explorer (`bun run test:ui:bombadil`)

`packages/web/test/bombadil/{runner,spec}.ts` runs a Bombadil-style state-capture → LTL (`always`, `next`, `eventually`) → weighted-action loop over real headless Edge, the rebuilt web bundle, and a disposable local Rivet container (implemented in Effect + Playwright because `@antithesishq/bombadil` npm binaries target Linux/macOS only).

- **Scope:** Real-browser hydration, focus restoration (`Settings` opener button, `Escape` dismissal on `Settings` and mystery `.picker`), case-insensitive DOM/ARIA answer-leak checks, `Send`/`Start game` disabled invariants, viewport overflow (`scrollWidth <= innerWidth + 1`), zero console errors and warnings, live theme switching (including 3D sculpture themes `37`/`40` and shader `49`), forced offline/reconnect, reload, and bfcache history navigation.
- **Boundary:** Keep server/Durable Object race atomicity proofs in `packages/infra/test/` with `Deferred` barriers—browser symptoms do not control server interleaving.
- **Hygiene:** Wrap Playwright `route`/`routeWebSocket` handlers in `Effect.acquireUseRelease` so interceptors do not leak across rounds. Use `BOMBADIL_SEED` to reproduce action order (the server still deals racks independently).

## 2. Semantic E2E & Cross-Browser Matrix (`test:e2e`, `test:browser`, `test:matrix`)

- **`bun run test:e2e`** (`packages/web/test/e2e.ts`): Connects to `localOrigin` (`http://127.0.0.1:6351` by default; use `bun run --cwd packages/infra dev --e2e` or `bun run verify` to spin up an isolated Podman/Rivet stack automatically). Assert semantic roles, labels, alerts, and controls rather than brittle full-tree `ariaSnapshot()` YAML or descriptive copy paragraphs.
- **`bun run test:browser`** (`packages/web/test/campaign.ts`): Full 5-level campaign against `localOrigin` (including level-5 9-tile rack and mystery picker).
- **`bun run test:matrix`** (`packages/web/test/matrix.ts`): Runs against `localOrigin` across **Chromium, Firefox, and WebKit** plus visual screenshot baselines (`visual.ts`, `0.1%` anti-aliasing tolerance).
  - **WebKit value:** Cross-browser console checks caught WebKit-only warnings (such as `rel="modulepreload"` on `/sculpture.js`, resolved with `rel="prefetch"`).
  - **Browser binaries:** Install missing local browsers via `bun run --cwd packages/web playwright-core install chromium --only-shell firefox webkit`.
  - **Baseline parity:** Regenerate `packages/web/test/screenshots/*.png` with the exact Playwright Chromium binary (Edge differs by ~38px on rounded corners). Refresh `packages/web/artwork/experiments/themes.webp` and `settings.png` after theme polish, renames, or retirements.

## 3. Parallel Visual Theme QA & Simulation Review Theater (`qa:themes`, `record:themes`)

Unit tests and Classic screenshot baselines pass even when individual themes have severe visual defects: specificity-broken `1.05:1`–`1.9:1` contrast, `opacity < 1` on `:disabled` flattening `preserve-3d` (turning tapped phone tiles dark), missing `paint-order: stroke fill` garbling heavy countdown numerals, `.board` → `.board.done` FLIP text squashing (`scale: 1 0.5`), animation durations exceeding `browser.ts`'s `460ms` `[data-hit]` window, Direct3D/WebGL2 shader warnings, and `360×640` 9-tile crowding or clipped button shadows.

- **Shared parallel Edge QA CLI (use instead of throwaway Playwright scripts):**
  - `bun run qa:themes --themes <ids|changed|all> --strict`
  - `--strict` fails on horizontal/vertical overflow, blocked controls, pulse defects, missing controls or avatars, dead WebGL canvases, ink/contrast/stroke/caption failures, and console/page errors across desktop (`1280×720`) and mobile (`360×640`).
  - Also inspect the emitted JSON report's `deltas` (`.board` → `.board.done` FLIP), `results.clearance` (button shadow clearance), and `countdown.overlaps` metrics, which are reported for review rather than gated by `--strict`.
- **Systemic audit rule:** When one theme exposes a shared countdown, lobby, layout, or transition defect, audit and fix it across all themes rather than patching a single theme.
- **Simulation video recorder & review theater:**
  - `bun run record:themes --themes <ids|changed|all> --out <dir> [--workers 6] [--theater <dir> --round <n>]`
  - Captures 24fps side-by-side Host (`1280×720`) + Phone (`390×844`) gameplay reels and mid-round posters; passing `--theater <dir> --round <n>` updates the standalone `file:///` review theater with clipboard Markdown feedback export. Re-record only changed themes between rounds and verify the theater HTML with headless Edge before handoff.

## 4. Local Stack, Offline Secret Boundary & Cloud Smoke

- **Offline boundary (`bunfig.toml` `env = false`):** `bun run check`, `verify`, `test:integration`, `dev`, `dev:lan`, `test:e2e`, and `test:ui:bombadil` run 100% offline without Varlock or Proton Pass. Only cloud Alchemy commands (`plan:*`, `deploy:*`, `destroy:*`) wrap with `varlock run --`. Validate cloud secret config with `bun run infra:env`.
- **Disposable local Podman/Rivet stack (`bun run test:integration`):** Spins up isolated Rivet containers, verifies direct and relayed WebSockets, 8 simultaneous phones + 9th rejection, and mid-round runner restarts, then removes only containers it created while preserving caller Alchemy settings and dev containers.
- **Post-deploy smoke (`bun run smoke:staging`, `bun run smoke:production`):** Verifies direct `GameRoom PING`, `/health`, and Cloudflare Access enforcement on staging/preview. Local DNS negative caching can cache newly provisioned Rivet endpoints as NXDOMAIN for ~25 minutes—verify against public resolvers before diagnosing a fresh endpoint failure.

## Windows and Node 24 Tooling Safeguards

- Stryker, `mutant-cafe`, and `oracle-gaps` require **real Node 24+**. `tools/node-runtime.ts` strips Bun's `bun-node-*` shim directories from `PATH` and injects `NODE_OPTIONS=--import <tools/windows-preload.mjs>`.
- `tools/windows-preload.mjs` prevents two Windows blockers:
  1. Defaults `windowsHide: true` on all `node:child_process` APIs so Vitest `fork()` / watchdog calls do not spawn visible Windows Terminal windows.
  2. Retries `fs.symlink` / `fs.promises.symlink` with `"junction"` on `EPERM` so `mutant-cafe` works without Windows Developer Mode.
- Locally, `stryker.config.ts` uses `pool: "threads"` with desktop-safe capped concurrency (`2–4`) to avoid Windows child-process overhead; CI uses standard Vitest workers.
