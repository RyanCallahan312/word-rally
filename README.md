# Word Rally

**Word Rally!** is a cooperative browser game for a shared screen and up to eight phones. Host a room, scan its QR code or enter the four letters, and find enough words to clear five levels. The host can play from a separate phone.

See the [multiplayer game plan](PLAN.md) for gameplay, direct Rivet connections, the architecture review, and the rollout checks. The commands below describe the current implementation.

## Getting started

Install the Bun version listed in `mise.toml` (or run `mise install` with mise activated). Run these commands from the repository root.

```sh
bun install --frozen-lockfile
bun run check
```

The root catalogs pin dependency versions. The workspace and Effect skill validators use `@effect/platform-bun`.

## Local development

Install Podman and start its Linux machine. On Windows or macOS, run `podman machine init` once if `podman machine list` is empty, then `podman machine start` if it is stopped. Confirm `podman info` works. No Docker Swarm or cloud login is needed.

```sh
bun run dev
```

The first run builds the browser assets and downloads the Rivet Engine and Bun runner images. Wait for the site URL, then open [the local site](http://127.0.0.1:6351) in three tabs. Host in the first tab and join by code in the others. Refreshing a tab resumes that seat. Leave explicitly to release it. Closing the display does not stop the clock.

For a physical phone, use `bun run dev:lan` **instead of** the loopback command. Use a trusted home network. Open the printed Wi-Fi URL on the display and scan its QR code from the same network. This mode serves HTTP on one private interface and relays WebSockets through Bun. If the machine has several private adapters, set `$env:WORD_RALLY_LAN_IP` to the Wi-Fi IPv4 address in PowerShell. The default loopback URL works only on the host machine.

To check the actor independently, run this in another terminal.

```sh
bun run dev:room ABCD
```

This calls the local actor's `info()` method and prints its room code. Use any four letters to try another room. Port `6420` serves the Rivet API on loopback.

- Saving application source under `packages/{core,web,infra}/src` rebuilds the client and actor. Refresh to load changed browser assets. Restart `bun run dev` for changes to the launcher, dependencies, or infrastructure configuration.
- Ctrl+C removes the project's containers and temporary session token under `packages/infra/.cache/word-rally-dev/`. The named Podman volume `word-rally-data` retains the engine data. If the terminal is killed abruptly, check `podman ps -a` for stale `word-rally-dev-node` and `word-rally-dev-engine` containers before restarting.
- `bun run test:integration` starts a disposable engine on loopback port `16420`, serves direct and relayed sites on ports 16351 and 16352, races two phones, restarts the runner mid-round, checks the original receipt and finishes the board. It can run alongside development.

The [local launcher](packages/infra/src/local/dev.ts) runs both containers in the engine's network namespace. [Local Alchemy setup](packages/infra/src/local/local.ts) applies only the local namespace and pool. It uses the same actor bundle as the cloud stack. The cloud commands below are separate.

## How the game runs

- [Core](packages/core/src/game/campaign.ts) reconciles the countdown, midpoint, deadline and campaign results. The server selects from [50 puzzles](packages/core/src/puzzle/catalog.ts). Catalog validation runs during the build. The browser imports only [the wire protocol](packages/core/src/protocol/wire.ts).
- [GameRoom](packages/infra/src/rooms/actor.ts) authenticates one-use tickets, serializes commands in Rivet storage transactions, records receipts and sets the next alarm. The display and phones only receive public snapshots. While playing, undiscovered words expose their lengths alone.
- [Effect UI](packages/web/src/room/app.ts) mounts with BrowserHost. The [room service](packages/web/src/room/session.ts) scopes the live query, socket and reconnects to a tab. The controller accepts tile taps and keyboard input. A question mark opens a letter picker. Choosing a wrong letter costs nothing.
- To run the [Edge playtest](packages/web/test/campaign.ts), keep the development server running and use `bun run test:browser` with Microsoft Edge installed. Pass the printed LAN origin as the first argument for a Wi-Fi run. The test drives a display and two phone-sized browser contexts, plays a full campaign and saves screenshots under `packages/web/.cache/local/`. Browser timings include Playwright and rendering overhead.

## Testing the game

`bun run check` runs the offline suites. Run individual files with `bun run --cwd packages/core test -- test/campaign.model.test.ts` or `bun run --cwd packages/web test -- test/session.integration.test.ts` after a build.

- **Properties and models.** Seeded generators exercise scoring, letter multiplicity, hidden tiles and phone input. The [campaign model](packages/core/test/campaign.model.test.ts) keeps an independent ledger of first discoveries, then compares points, reveals, deadlines and replays with the real game. A failure reports the generated case so it can be replayed.
- **Integration and snapshots.** The [mounted web tests](packages/web/test/session.integration.test.ts) use the real session and game engine with in-memory HTTP, sockets and storage. The Effect test clock drives retries and deadlines. [Wire snapshots](packages/core/test/protocol.snapshot.test.ts) pin countdown redaction and scoring receipts. Review changed snapshots against the protocol before accepting them.
- **Browser tests.** Start `bun run dev` and use a second terminal. Run `bun run test:e2e` for host and phone accessibility snapshots, invalid input, duplicate names, seat transfer, late joins and room closure. Run `bun run test:browser` for the full five-level game. Both use headless Microsoft Edge.
- **Mutation tests.** Install Node.js 22.12 or newer alongside Bun and run `bun run test:mutation`. Stryker changes isolated copies of the campaign, scoring and player draft modules and runs related Vitest cases. The command fails below a 90% mutation score. Review surviving changes in `coverage/mutation/index.html` or `coverage/mutation/report.json`. This score applies only to the three files in [the mutation configuration](stryker.config.json).

## Cloud deployments

The [Alchemy entry point](packages/infra/alchemy.run.ts) loads the [deployment stack](packages/infra/src/deployment/deployment.ts), which deploys a Cloudflare Worker and a Rivet [GameRoom](packages/infra/src/rooms/game-room.ts) pool for each stage. The Worker serves the built game from `packages/web/dist`. `/health` calls the fixed `PING` actor. The `/api/rooms` routes create a room and issue join or resume tickets. Production sockets use a 60-second, single-actor Rivet gateway grant. Staging and preview sockets stay behind Access on the same hostname. The broker derives a separate admission proof from the stage-specific Alchemy secret. The credential and one-use ticket stay out of URLs.

| Stage | HTTPS hostname | Rivet Cloud cluster |
| --- | --- | --- |
| Production | [wordrally.devryan.io](https://wordrally.devryan.io) | `word-rally` |
| Staging | [staging-wordrally.devryan.io](https://staging-wordrally.devryan.io) | `word-rally-staging` |
| Preview | `${branch}-preview-wordrally.devryan.io` | `word-rally-pr-` plus a stable stage hash |

### Plan, deploy, and check

Run from this checkout. Alchemy uses the saved Cloudflare and RivetCloud credentials. On a new machine, see the state instructions below before deploying. Install the Docker CLI for [Alchemy's Rivet Cloud runner](https://alchemy.run/rivet/rivet-cloud/). On Windows the deployment scripts can use a running Podman machine when Docker Desktop is stopped. They respect an explicit Docker host or context.

```sh
bun run plan:staging
bun run deploy:staging
bun run smoke:staging

bun run plan:production
bun run deploy:production
bun run smoke:production
```

Review the Alchemy plan before approving each deploy. Each smoke command calls the deployed actor directly through its saved binding. Production must also return healthy JSON over HTTPS. Staging and previews must challenge anonymous requests to the page, bundle, health, admission and WebSocket upgrade with a Cloudflare Access login redirect for the exact hostname. Allow time for runner and TLS provisioning. The first staging build took about 12 minutes to prepare after upload.

If Rivet returns HTTP 401 while polling a build, run the plan again to refresh the Alchemy login. Review the same stage's plan and rerun its deploy command. Alchemy reuses a matching uploaded build. Keep the original state directory and avoid forcing adoption.

### Cloudflare Access

The [Access configuration](packages/infra/src/cloudflare/access.ts) creates a [self-hosted Access application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) for each staging and preview hostname. The application covers every path, including `/health`. Only the owner's email is allowed, using Cloudflare's existing [one-time PIN provider](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/). There is no public health exception or service token. Production stays public. Local Podman development defaults to loopback. Direct Rivet calls continue to require their own credentials.

In the Git-ignored `packages/infra/.env`, set `WORD_RALLY_ACCESS_EMAIL` to the single approved address and `WORD_RALLY_ACCESS_IDP_ID` to the existing one-time PIN provider's UUID. The non-production stack fails if either value is missing or invalid. Neither value is sent to the Worker. Keep these settings consistent across deployments.

### Branch previews

Run these commands in the checkout containing the code to publish. Planning, deployment and smoke checks default to the current branch. A branch argument selects the preview name only. It never changes the checkout. Cleanup requires an explicit branch name.

```sh
bun run plan:preview room-list
bun run deploy:preview room-list
bun run smoke:preview room-list
bun run destroy:preview room-list
```

This example uses `room-list-preview-wordrally.devryan.io`. The [stage mapping](packages/infra/src/deployment/target.ts) preserves simple lowercase labels up to 45 characters. It normalizes other names, including `feature/room-list`, and appends a hash to distinguish similar names. Each command prints the URL and cluster before invoking Alchemy.

Destroying a preview removes its Worker, custom domain, Access application, pool and dedicated cluster, including preview data. Rivet deletes the cluster asynchronously. Wait for removal before reusing the same branch. Previews are on demand. There is no automatic publishing or cleanup on Git pushes or branch deletion.

### Ownership and costs

- Each Worker has one [Cloudflare custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/). Cloudflare manages its DNS record and TLS certificate. The stack never declares a zone, wildcard, route, redirect or unrelated DNS record. It checks the hostname and the Worker's other bindings before deployment and requires NXDOMAIN for an unattached hostname. Resolve conflicts before deploying. Do not force adoption.
- Each cluster has one managed runner pool, so each active stage gets its own cluster. The [bootstrap stack](packages/infra/src/rivet/bootstrap.ts) created production separately. Its cluster is looked up by name and retained. The [stage provider](packages/infra/src/rivet/free-cluster.ts) creates free AWS Ohio clusters only after checking the price and the included runner allowance. A quota or plan error stops deployment. There is no paid fallback.
- Each stage uses one `e2-small` runner. Cloudflare Workers Free usage is shared across the account. Check the [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [Rivet plan](https://rivet.dev/pricing/) before increasing capacity.

### Credentials and state

The [Cloudflare provider](packages/infra/src/cloudflare/cloudflare.ts) selects the dedicated `word-rally` Alchemy profile for every Cloudflare operation. RivetCloud keeps its usual login on the default profile. Run `bun run infra profile list` to check both. Leave the shared default Cloudflare login unchanged.

On a new workstation, create the Word Rally profile if missing and add Cloudflare once.

```sh
bun run infra profile create word-rally
bun run infra profile edit --profile word-rally --add Cloudflare
```

Choose OAuth and Custom Scopes. Clear the defaults, select only the four scopes below and choose the account containing `devryan.io`.

| Scope | Purpose |
| --- | --- |
| `memberships.read` | Discover the account during sign-in |
| `zone.read` | Check the active zone before attaching a hostname |
| `workers-scripts.write` | Deploy Workers and [manage custom domains](https://developers.cloudflare.com/api/workers/domains/methods/update/) |
| `access.write` | Manage the staging and preview Access apps and their inline policies |

Alchemy also requests `offline_access` to refresh the login. The OAuth grant extends beyond Word Rally resources. The stack checks each hostname and Worker binding for conflicts before deployment. It requires neither DNS write nor Workers Routes write.

If RivetCloud is missing, run `bun run infra profile edit --add RivetCloud` and choose the organization containing `word-rally`. The stage selects the cluster explicitly.

Keep `packages/infra/.alchemy/` private and backed up. Alchemy state is local to this checkout and contains credentials and resource identities. Use the same state for updates and preview cleanup. Migrate state before using another checkout or ephemeral CI. Do not run concurrent deploys against the same stage. The local container image includes the engine credential. Never push it to a public registry.

For token-based deployments, set `RIVET_CLOUD_TOKEN` and the exact stage's `RIVET_CLOUD_CLUSTER`. Initial cluster provisioning requires organization-level permissions. If the API omits the engine credential, also set `RIVET_ENGINE_ADMIN_TOKEN` for that cluster. Keep all tokens server-side. The Worker receives the engine token as a secret binding and never receives the Rivet Cloud login.

Run `bun run --cwd packages/infra test` for offline stack checks. See the [Alchemy documentation index](https://alchemy.run/llms.txt) for provider details.

## Commands

| Command | Purpose |
| --- | --- |
| `bun run dev` | Start local Rivet, watch the core package, and reload actors on edits. |
| `bun run dev:lan` | Serve the game and relay on one private network adapter. |
| `bun run test:browser` | Play a five-level campaign in Edge against a running site. |
| `bun run test:e2e` | Check local multiplayer admission and seat lifecycle in Edge. |
| `bun run test:mutation` | Measure which seeded code changes the core and web tests detect. |
| `bun run dev:room ABCD` | Call a local GameRoom by code. |
| `bun run test:integration` | Exercise the real Rivet actor in disposable Podman containers. |
| `bun run build` | Validate the server catalog and build the core library and static site. |
| `bun run check` | Run all checks, including the build and tests. |
| `bun run lint` | Check formatting and [shared Oxlint rules](https://github.com/RyanCallahan312/oxlint-rules) with zero warnings allowed. |
| `bun run fix` | Format files and apply automatic lint fixes. |
| `bun run typecheck` | Check packages, tools, and root configs with `@effect/tsgo`. |
| `bun run test` | Run package and tooling suites with Vitest and `@effect/vitest` on Bun. |
| `bun run check:effect-skill` | Validate skill links, installed APIs, executable examples, and the validators themselves. |

Turbo runs lint, type checks, and Effect skill checks in parallel. The tooling tests temporarily write invalid fixtures into the core source tree, so they run after the package tests and the other checks. Set `TURBO_FORCE=true` in the environment to bypass cached results.
