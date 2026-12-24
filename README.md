# Word Rally

**Word Rally!** is a cooperative browser game for a shared screen and up to eight phones. Host a room, scan its QR code or enter the four letters, and find enough words to clear five levels. The host can play from a separate phone.

Open **Settings** on the host display to choose from [24 room themes](apps/web/artwork/experiments/README.md), including Classic. Select **Anime** for five illustrated themes, **Story** for seven score-driven scenes, or **3D** for ten dimensional designs. Story scenes change on the first score, at half the target, at the target and at 150% of the target. Each round starts a new scene. Each theme selection applies immediately to the display and all players, including anyone who joins later. Changing the theme keeps the clock running and preserves each player's draft. Select **Done** or press Escape to return to the game.

## Getting started

Install the Bun version listed in `mise.toml` (or run `mise install` with mise activated). Run these commands from the repository root.

```sh
bun install --frozen-lockfile
bun run check
```

The root catalogs pin dependency versions. The workspace and Effect skill validators use `@effect/platform-bun`.

## Local development

Development uses Cloudflare’s local runtime, `workerd`. No container engine or cloud login is required.

```sh
bun run dev
```

The first run builds the browser assets and starts the local workerd stack. Wait for the site URL, then open [the local site](http://127.0.0.1:6351) in three tabs. Host in the first tab and join by code in the others. Refreshing a tab resumes that seat. Leave explicitly to release it. Closing the display does not stop the clock.

For a physical phone, use `bun run dev:lan` **instead of** the loopback command. Use a trusted home network. Open the printed Wi-Fi URL on the display and scan its QR code from the same network. This mode serves the local stack on one private interface. If the machine has several private adapters, set `$env:WORD_RALLY_LAN_IP` to the Wi-Fi IPv4 address in PowerShell. The default loopback URL works only on the host machine.

To check the running loopback server in another terminal:

```sh
bun run dev:room
```

This requests `/health` from the Gateway, which calls the `PING` GameRoom. It checks connectivity without creating a game or joining a seat.

- Saving application source under `packages/{core,infra}/src`, `apps/web/src`, or `apps/web/artwork/experiments` rebuilds core, the client, and the Gateway Worker. Local assets use `Cache-Control: no-store`, so refresh to load the changes. Restart `bun run dev` for changes to the launcher, dependencies, or infrastructure configuration.
- Ctrl+C stops the local stack. Development keeps room data in `packages/infra/.cache/word-rally-dev`. Tests use a fresh directory under `packages/infra/.cache/word-rally-test` and remove it on exit.
- `bun run test:integration` starts a disposable local workerd stack, races eight phones, rejects a ninth, transfers a seat, restarts the local stack mid-round, checks the original receipt and finishes the board.

The [local launcher](packages/infra/src/local/dev.ts) runs the same GameRoom implementation as production.

## How the game runs

- [Core](packages/core/src/game/campaign.ts) reconciles server time before each command. The [campaign statechart](packages/core/src/game/lifecycle.ts) uses [Effect Machine](https://github.com/typeonce-dev/effect-machine) to plan countdowns, reveals, scoring, advancement, replay and expiration. The [round rules](packages/core/src/game/round.ts) compute credit from one of [250 validated puzzles](packages/core/src/puzzle/catalog.ts) compiled by [`@word-rally/puzzle-compiler`](packages/puzzle-compiler/README.md). The browser imports only [the wire protocol](packages/core/src/protocol/wire.ts).
- [GameRoom](packages/infra/src/rooms/actor.ts) authenticates one-use tickets, serializes commands in SQLite-backed Durable Object storage transactions, records receipts and sets the next alarm. A queued frame keeps its original seat binding until the ordered close callback unless another socket takes that seat. Only the sender sees its receipt. Undiscovered words expose their lengths alone.
- [Effect UI](apps/web/src/room/app.ts) mounts with BrowserHost. The [room service](apps/web/src/room/session.ts) owns the tab's seat and reconnect schedule. Each socket runs a scoped [connection statechart](apps/web/src/room/connection.ts) that waits for the first board, accepts controls and correlates receipts. If a Leave cannot be confirmed, reload to try resuming the saved seat. The controller accepts tile taps and keyboard input. A question mark opens a letter picker.
- To run the [Edge playtest](apps/web/test/campaign.ts), keep the development server running and use `bun run test:browser` with Microsoft Edge installed. Pass the printed LAN origin as the first argument for a Wi-Fi run. The test drives a display and two phone-sized browser contexts, plays a full campaign and saves screenshots under `apps/web/.cache/local/`. Browser timings include Playwright and rendering overhead.

## Testing the game

`bun run check` runs the offline suites. Run individual files with `bun run --cwd packages/core test -- test/campaign.model.test.ts` or `bun run --cwd apps/web test -- test/session.integration.test.ts` after a build.

- **Properties and models.** Seeded generators exercise scoring, letter multiplicity, hidden tiles and phone input. The [campaign model](packages/core/test/campaign.model.test.ts) keeps an independent ledger of first discoveries, then compares points, reveals, deadlines and replays with the real game. A failure reports the generated case so it can be replayed. Ten additional campaigns play racks across all five levels, check each accepted word and restore a saved game after every decision. A fixture from commit `b209d66` checks that an older room can continue.
- **Statecharts.** The [campaign checks](packages/core/test/campaign.machine.test.ts) explore the production chart with a fixed deck and event set. They require every declared branch to run and compare commands at the deadline with commands after a restored room wakes. The [phone model](apps/web/test/controller.model.test.ts) replays each reachable delivery against the real Effect UI, including obsolete boards, late receipts and reconnection. Run these with `bun run --cwd packages/core test -- test/campaign.machine.test.ts` and `bun run --cwd apps/web test -- test/controller.model.test.ts`.
- **Integration and snapshots.** The [mounted web tests](apps/web/test/session.integration.test.ts) use the real session and game engine with in-memory HTTP, sockets and storage. The Effect test clock drives retries and deadlines. [Connection probes](apps/web/test/connection.machine.test.ts) check event admission and cancellation against a running machine. [Actor tests](packages/infra/test/actor.test.ts) exercise queued frames, rollback and receipt replay. [Wire snapshots](packages/core/test/protocol.snapshot.test.ts) pin countdown redaction and scoring receipts.
- **Browser tests.** Start `bun run dev` and use a second terminal. Run `bun run test:e2e` for host and phone accessibility snapshots, invalid input, duplicate names, seat transfer, late joins and room closure. Run `bun run test:browser` for the full five-level game. Both use headless Microsoft Edge. To run the semantic E2E suite against a disposable local workerd stack after building, use `bun run --cwd packages/infra dev --e2e`.
- **Live UI properties.** `bun run test:ui:bombadil` builds the site and drives a host and phone in headless Edge (Chromium). Bombadil 0.8.1 ships native binaries only for Linux x64/arm64 and macOS arm64. The [Effect + Playwright runner](apps/web/test/bombadil/runner.ts) implements a bounded version of its capture, temporal checks and weighted action loop on Windows. Set `BOMBADIL_SEED` to vary the action order (default `42`); the server deals the racks independently.
  - The local stack owns the disposable workerd instance. The runner owns the browser. Both scopes close on failure or timeout.
  - Each run waits for room readiness and uses real admissions and WebSockets. The [spec](apps/web/test/bombadil/spec.ts) checks every sampled state, compares consecutive states for modal focus restoration and gives feedback and theme changes six seconds to settle.
  - The run covers two levels in up to two minutes, including a held reconnect with a sendable draft, navigation back to the phone, and Escape and letter selection on the second level's mystery tile.
- **Cross-browser tests.** Run `bun run test:matrix` against the development server. Chromium, Firefox and WebKit each check host and phone layouts, run axe accessibility audits and drop an acknowledgement after a real score commits. They verify the draft and score after reconnecting. Four [Chromium screenshots](apps/web/test/screenshots/) cover the home screen and fixed level-five views. Review the actual captures and any pixel differences in `apps/web/.cache/matrix/`. The references were captured on Windows. Different font rendering on another OS may require review.
- **Mutation tests.** Word Rally uses dual-layer Effect 4 mutation testing: [`stryker-js-effect`](stryker.config.ts) for fine-grained AST and Effect 4 concurrency mutations, and `mutant-cafe` for exported contract and typed error-channel verification. Run `bun run test:mutation` (or focus one slice with `bun run test:mutation web` / `bun run test:mutation infra/rooms`) for full slice suites, `bun run mutate:local` for diff-scoped incremental runs against `origin/main`, `bun run mutate:mcp` for the stdio MCP server, and `bun run mutate:contracts` (or `bun run mutate:contracts:list`) for exported Effect contracts. Inspect Stryker HTML and JSON reports under `reports/mutation/` and `mutant-cafe` diffs under `mutants.out/`.

### Before deployment

Install Node.js 24 or newer and Microsoft Edge alongside Bun. Install the Playwright engines once, then run the complete check from the repository root.

```sh
bun run --cwd apps/web playwright-core install chromium --only-shell firefox webkit
bun run verify
```

[Verification](packages/infra/src/deployment/verification.ts) rebuilds the game, runs `bun run check` with Turbo cache reads disabled, runs `bun run test:oracles` with `ORACLE_SEED=42`, starts an isolated local workerd stack for the multiplayer and browser suites, then runs mutation testing. It does not need cloud credentials or a running development server. Wait for the run to finish before editing files or running another check.

The release runner compares SHA-256 fingerprints of Git HEAD, tracked and nonignored untracked files, local environment files and built core and web outputs between steps. Failed checks, missing assets and changed inputs stop the release. It keeps no reusable approval. These checks do not lock the checkout or pin external provider state.

## Cloud deployments

The [Alchemy entry point](packages/infra/alchemy.run.ts) loads the [deployment stack](packages/infra/src/deployment/deployment.ts), which deploys one production Cloudflare Gateway Worker, `wordrally-production`, on [wordrally.devryan.io](https://wordrally.devryan.io). The stack rejects staging and preview names before looking up cloud resources. Alchemy provisions the [GameRoom](packages/infra/src/rooms/game-room.ts) as SQLite-backed Durable Objects. The Gateway Worker serves the built game from `apps/web/dist`; `/api/*` and `/health` run the Worker first. The public `/health` route calls the private `PING.info('PING')` method, hides RPC errors and bindings, and returns healthy JSON only when it answers. The `/api/rooms` routes create a room and issue join or resume tickets. Sockets connect same-origin to `/api/rooms/CODE/socket` and send the one-use ticket in the first WebSocket frame. The credential and one-use ticket stay out of URLs.

| Stage | HTTPS hostname | Worker |
| --- | --- | --- |
| Production | [wordrally.devryan.io](https://wordrally.devryan.io) | `wordrally-production` |

### Plan, deploy, and check

Run from this checkout. Alchemy uses the saved Cloudflare credentials from the dedicated `word-rally` profile. On a new machine, see the state instructions below before deploying.

```sh
bun run plan:production
bun run deploy:production
bun run smoke:production
```

`bun run deploy:production` builds the workspace, validates the core and web outputs, plans with Alchemy and checks source and build fingerprints before the interactive deployment. Review the plan before approving. Directly invoking Alchemy bypasses these release checks. Run `bun run verify` beforehand for the full offline, browser and mutation suite. The smoke command checks the Gateway deployed state recorded by Alchemy and requires healthy JSON at public `/health` over HTTPS, which calls the private `PING.info('PING')` method. Keep the original state directory and avoid forcing adoption.

Cloud plans and deploys use [Varlock](https://varlock.dev) with [the infra schema](packages/infra/.env.schema). Run `bun run infra:env` to validate optional overrides. The Worker is public. Cloudflare Access and Proton Pass are no longer required for production.

### Ownership and costs

- Each Worker has one [Cloudflare custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/). Cloudflare manages its DNS record and TLS certificate. The stack never declares a zone, wildcard, route, redirect or unrelated DNS record. The `checkHostname` preflight checks the active zone and the Worker's existing hostname bindings before deployment and requires NXDOMAIN for an unattached hostname. Resolve conflicts before deploying. Do not force adoption.
- Cloudflare Workers Free usage is shared across the account. Check [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) before increasing capacity.

**Retiring legacy stages:** Removing commands does not delete existing resources. Keep the original private Alchemy state until legacy cleanup is verified.

### Credentials and state

The [preflight client](packages/cloudflare-api/src/client.ts) uses Cloudflare SDK 1.0.0-rc.25 for zone and Worker domain lookups. Alchemy beta.88 requires rc.23 for provider and local runtime imports. The two workspaces exchange resolved credentials and plain responses so their SDK types stay separate. Keep the Alchemy catalog pin aligned with its provider until both use the same SDK.

The [Cloudflare provider](packages/infra/src/cloudflare/cloudflare.ts) selects the dedicated `word-rally` Alchemy profile for every Cloudflare operation. Run `bun run infra profile list` to check it. Leave the shared default Cloudflare login unchanged.

On a new workstation, create the Word Rally profile if missing and add Cloudflare once.

```sh
bun run infra profile create word-rally
bun run infra profile edit --profile word-rally --add Cloudflare
```

Choose OAuth and Custom Scopes. Clear the defaults, select only the three scopes below and choose the account containing `devryan.io`.

| Scope | Purpose |
| --- | --- |
| `memberships.read` | Discover the account during sign-in |
| `zone.read` | Check the active zone before attaching a hostname |
| `workers-scripts.write` | Deploy Workers and [manage custom domains](https://developers.cloudflare.com/api/workers/domains/methods/update/) |

Alchemy also requests `offline_access` to refresh the login. The OAuth grant extends beyond Word Rally resources. The stack checks each hostname and Worker binding for conflicts before deployment. It requires neither DNS write nor Workers Routes write.

Keep `packages/infra/.alchemy/` private and backed up. Alchemy state is local to this checkout and contains credentials and resource identities. Use the same state for updates. Migrate state before using another checkout or ephemeral CI. Do not run concurrent deploys against the same stage.

Run `bun run --cwd packages/infra test` for offline stack checks. See the [Alchemy documentation index](https://alchemy.run/llms.txt) for provider details.

## Commands

| Command | Purpose |
| --- | --- |
| `bun run dev` | Start local workerd and rebuild core, the web client, and the Gateway on edits. |
| `bun run dev:lan` | Serve the local stack on one private network adapter. |
| `bun run test:browser` | Play a five-level campaign in Edge against a running site. |
| `bun run test:e2e` | Check local multiplayer admission and seat lifecycle in Edge. |
| `bun run test:ui:bombadil` | Build and explore live UI properties on a disposable local room stack. |
| `bun run test:matrix` | Exercise desktop and mobile layouts, accessibility and reconnects in three browser engines. |
| `bun run test:mutation` | Run `stryker-js-effect` mutation suites across core, web, infra, and puzzle-compiler slices. |
| `bun run mutate:local` | Run diff-scoped incremental `stryker-js-effect` mutations against `origin/main`. |
| `bun run mutate:contracts` | Run `mutant-cafe` exported contract and Effect error-channel checks against `origin/main...HEAD`. |
| `bun run mutate:mcp` | Start the `stryker-js-effect` stdio MCP server (`mcp.json`). |
| `bun run stryker` | Invoke the `stryker-js-effect` CLI (`run`, `annotate`, `feedback`, `mcp`, etc.) on Node 24. |
| `bun run verify` | Run the pre-deployment checks locally without publishing. |
| `bun run infra:env` | Validate `packages/infra/.env.schema` with Varlock. |
| `bun run dev:room` | Check the running loopback Gateway and GameRoom. |
| `bun run test:integration` | Exercise the real GameRoom in a disposable local workerd stack. |
| `bun run build` | Validate the server catalog and build the core library, puzzle compiler, and static site. |
| `bun run compile:puzzles` | Rebuild `packages/core/src/puzzle/catalog.ts` from the vetted `puzzle-compiler` data. |
| `bun run check` | Run all checks, including the build and tests. |
| `bun run lint` | Check formatting and [shared Oxlint rules](https://github.com/RyanCallahan312/oxlint-rules) with zero warnings allowed. |
| `bun run fix` | Format files and apply automatic lint fixes. |
| `bun run typecheck` | Check packages, tools, and root configs with `@effect/tsgo`. |
| `bun run test` | Run package and tooling suites on Bun. Every selected test must pass, with no stderr or unexpected logs. |
| `bun run test:oracles` | Run all four oracle suites. CI and release verification set `ORACLE_SEED=42`. |
| `bun run oracle:gaps:changed` | Check directly and transitively owned sources changed in `origin/main...HEAD`, plus sources owned by changed oracle files, with seed 42. Override the comparison branch with `--base <ref>`. |
| `bun run check:effect-skill` | Validate skill links, installed APIs, executable examples, and the validators themselves. |

Turbo runs lint, type checks, and Effect skill checks in parallel. The tooling tests temporarily write invalid fixtures into the core source tree, so they run after the package tests and the other checks. Set `TURBO_FORCE=true` in the environment to bypass cached results.
