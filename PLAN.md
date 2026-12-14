# Word Rally multiplayer game plan

**December 12, 2026 · Implementation and acceptance plan.** Word Rally! is an original cooperative word game for one shared display and up to eight phones. See [local play and deployment commands](README.md#local-development). Production and staging require their own authorized releases.

[Game loop](#game-loop) · [Player experience](#player-experience) · [Game architecture](#game-architecture) · [Word Rally artwork](packages/web/artwork/README.md) · [Hosting decision](#decision-from-the-architecture-review) · [Implementation and proof](#implementation-and-proof)

## Game loop

One person opens the shared display. Each player joins on a phone, chooses a nickname, and starts guessing when the host opens the round. The display is a cooperative scoreboard. The host can play by joining separately on a phone. A successful round earns the next level. The final result celebrates the group's score and each player's contribution.

The provisional defaults below are for playtesting. Use 50 original puzzles, ten per level. Each has 6–16 curated English answers of at least three letters. Show answer lengths. Validate each puzzle against letter multiplicities and keep solutions out of the browser build.

| Level | Total tiles | Decoys | Hidden | Time | Target share of points |
| ----- | ----------: | -----: | -----: | ---: | ---------------------: |
| 1     |           6 |      0 |      0 | 90 s |                    35% |
| 2     |           7 |      0 |      1 | 90 s |                    40% |
| 3     |           7 |      1 |      1 | 75 s |                    45% |
| 4     |           8 |      1 |      2 | 75 s |                    50% |
| 5     |           9 |      2 |      2 | 60 s |                    55% |

### Puzzles and scoring

- Pick one puzzle per level without replacement. Persist the selection, scramble and hidden positions so a refresh or actor restart cannot reroll a round. Keep the difficulty table in one place for tuning.
- Validate the catalog at build time. Reject duplicate answers after normalization, unplayable letter counts, decoys used in an answer, or mystery tiles that no answer can reveal. Each tile can be used once per guess and reused in the next guess. A word scores only if it occupies an answer slot.
- Sum the [English letter values](https://www.hasbro.com/common/instruct/scrabble.pdf#page=2) with no board multipliers or bonuses. Award the first accepted discovery once to the group and give the finder personal credit for those same points. Everyone can keep guessing immediately. Misses and repeats cost nothing.
- Set the target to `ceil(sum of all answer scores × target share)`. Reaching it secures advancement. Keep the round open for more discoveries until time runs out or every slot is filled. Round points reset at the next level. The campaign total accumulates across levels.
- Each mystery tile represents a fixed letter. Hide both its face and its value. When a scoring word needs a hidden copy, reveal that copy to everyone. Match visible copies first and break ties by original tile order. Reveal all remaining mystery tiles halfway through the round. Decoys stay unmarked until results.

### A round to use in tests

Level 3 starts with **T · P · ? · L · X · E · N**. The hidden letter is A and X is the decoy. The ten answers are ANT, NET, PEN, TEN, LEAP, PANE, PLANE, PLANT, PLATE and PLANET. Together they are worth 55 points, so the team needs 25.

| Moment | Shared display | Player feedback |
| --- | --- | --- |
| Three discoveries | TEN, PEN and NET fill their slots. The score is 11/25. | Each finder sees their own points. |
| Two phones submit PLANT | Reveal A and fill one slot. The team reaches 18/25. | The first finder earns 7. The other sees who found it. |
| Someone finds PLATE | At 25/25 the level is secured. The clock keeps running. | Everyone sees that the goal is met. |
| Time expires with no more finds | Show five missed answers, identify X and enable the next level. | Show personal discoveries and the team result. |

Run a second case without a discovery containing A. The question mark must flip 37.5 seconds into the 75-second round even if nobody sends a message.

### Room lifecycle

| Phase | What moves the game forward |
| --- | --- |
| Lobby | Admit up to eight players in addition to the display. Start requires the host and at least one connected player. Lock new seats at start. Existing players can resume in any phase. |
| Countdown | The actor sets a shared start three seconds ahead. Show 3, 2, 1. Withhold the puzzle and reject early guesses. |
| Playing | Accept guesses from the start instant up to, but excluding, the deadline. Finish early on the last discovery. |
| Round results | Freeze contributions and reveal the completed board. After a pass on levels 1–4 the host advances to a new countdown. A miss or the end of level 5 leads to the final result. |
| Campaign result | Show victory or the level reached, total points and player contributions. Replay returns the same group to the lobby with the same code, fresh scores and a new campaign ID. |
| Expired | Close sockets and invalidate credentials. Direct everyone back to the home screen. |

If the display disconnects, the round continues. Phones retain the clock and progress. Hold the result for the returning host. A reconnect restores the same seat, and a deliberate departure preserves earned credit. Never promote another player automatically.

## Player experience

Use a bright game-show style with bold lettering, high contrast and a steady layout. Give the two screens different jobs. The shared display answers “What do we still need?” The phone answers “What can I try next?”

### Shared display

- **Home and lobby.** Offer **Host a game** and **Join by code**. Show a locally generated QR code, short join address, four-letter code and live roster together. The QR carries only the join URL and room code. Explain why Start is disabled until a player joins.
- **Round.** Make the rack and remaining time readable from across a room. Show the level, points earned, numeric target, points still needed and decoy count. Group answer slots by length. Keep each slot in place as its word, finder and points appear. Preserve space for all 16 slots at 1280 × 720 without scrolling.
- **Discovery.** Briefly highlight the filled slot and the score change. Keep the rack visible during every celebration. Mark the final ten seconds with text and a visual cue. Once the target is met, change the progress label to **Level secured** and keep counting points.
- **Results.** Distinguish found and missed words with labels. Show team progress first, then each player's finds and points. Keep the result on screen until the host chooses **Next level**, **Play again** or **Leave** as appropriate.

### Phone controller

- **Join.** Scanning skips code entry. Support manual entry and paste, normalize the code to uppercase, then ask for a nickname. Distinguish an unknown room, a full roster, a taken nickname and a campaign already in progress. Keep valid input after a retry.
- **Compose.** Support taps and keyboard input in one private draft. Tapping a tile uses that instance. Tapping `?` opens an alphabet picker for a tentative letter. Undo restores the exact tile. Clear resets the draft. Shuffle changes only this phone's order and preserves selected tiles. Disable autocorrect and autocomplete.
- **Submit.** Enter or a thumb-reachable button sends the word. Maintain focus. A player can begin another draft while waiting. Match feedback to the submitted word so a late response never erases new typing. Distinguish a scored word, an earlier discovery, a word outside this puzzle and a closed round. Never show rejected guesses on the display.
- **Stay oriented.** Keep the rack, draft, clock and team progress visible when the keyboard opens. Show personal discoveries and a clear waiting message between levels. On reconnect, disable submission and retain the draft only if the same round is still open. Drop stale guesses instead of sending them into a new round.

Support keyboard-only use, visible focus, labeled controls, touch targets of at least 44 CSS pixels and reduced motion. Announce discoveries, reveals and phase changes to screen readers without reading every timer tick. Test at 360 × 640 and at a reduced height to simulate the software keyboard. Delay the shared display while the controllers keep playing.

## Game architecture

Use the workspace's capability slices. Every package keeps production code under `src/` and tests under `test/`. Start each slice with one focused entry and add internal modules as the capability grows.

```text
packages/
  core/
    src/
      puzzle/       Rack, letter counts, masks, answer validation
      scoring/      Tile values, answer points, team targets
      game/         Campaign phases, transitions, player views
      protocol/     Public commands, snapshots, receipts and errors
    test/
  infra/
    src/
      rooms/        GameRoom, authoritative clock, storage and socket lifecycle
      cloudflare/   Static site, admission and protected upgrades
      deployment/   Alchemy stack, stage policy and smoke checks
      local/        Podman, local admission and LAN relay
      platform/     Existing host and container adapters
      rivet/        Existing cluster ownership and free-tier checks
    test/
  web/
    src/
      home/         Create, scan landing and manual join
      host/         Lobby, shared board and campaign controls
      player/       Private draft, tile input and personal results
      room/         Admission, connection, snapshots and recovery
    test/
```

### Pure game engine

Model identifiers, puzzle definitions, a tagged `GameState` for the phases above, commands and outcomes with Effect Schema. Derive TypeScript types from these schemas. Core takes validated inputs and returns decisions without reading the clock, generating randomness, opening sockets or importing Rivet.

- **Begin a campaign.** The actor supplies selected puzzles and shuffled tile IDs. Pin the puzzle data needed to finish this run so a catalog update cannot change its answers.
- **Advance time.** Given the current state and server time, apply every due transition once and return the next deadline. A wake after both midpoint and round end goes straight to the correct result.
- **Handle a command.** Given reconciled state, authenticated identity, command and server time, return the next state and a typed receipt. Keep guesses, host controls and time advances behind these transitions.
- **Project a view.** Construct a public snapshot from an allowlist. Keep private state separate from its serialized views. The host is also a public viewer during play. A host inspecting the browser must learn nothing about an undiscovered answer beyond its slot length.

Expose a browser-safe protocol entrypoint and a separate server entrypoint for the engine and answer catalog. Web depends only on the protocol. Infra imports the engine and protocol. Build the static site separately and pass its output directory to Alchemy. Enforce these boundaries in the module graph and inspect the emitted browser bundle.

### Campaign statechart

1. `Game.decide` reconciles the supplied server time before applying a command. `Game.advance` handles wakes and `Game.expire` closes a room.
2. The Effect Machine planner owns phase transitions. The Rivet room transaction remains the sole writer and owns the stored game, receipts and alarm. Planning starts no fibers or timers.
3. The room serializes operations and persists only a completed decision. Server time, authenticated seats and the dealt puzzles enter as data. A failed or interrupted plan cannot publish a partial turn.
4. A command arriving exactly at the deadline can beat the alarm. Compare its receipt, public board and next deadline with the same command after an explicit wake, including after restoring the stored game.
5. `packages/core/test/campaign.machine.test.ts` covers “deadline commands agree with a restored room awakened first” and checks the campaign graph. `packages/infra/test/rooms.test.ts` covers “a failed campaign plan leaves the command ID free for retry”.

### Actor and wire contract

One `GameRoom` per room code is the sole writer. Decode unknown input at each boundary. Use versioned schemas for storage and the wire protocol so old tabs and persisted rooms can be handled deliberately.

| Message | Who sends or receives it | Contract |
| --- | --- | --- |
| `Admit` | Both clients | First frame only. Present the single-use ticket. The actor attaches a role and seat to the socket. |
| `StartCampaign`, `NextLevel`, `PlayAgain` | Host | Enforce the current phase and campaign identity. A duplicate tap cannot skip a level. |
| `SubmitGuess` | Player | Send the round ID, command ID and candidate word. The server normalizes case and checks spelling, tile counts, answer membership and prior discoveries. Never trust a client score or clock. |
| `Leave` | Either role | Acknowledge departure, close the connection and stop retries. A confirmed host exit ends the room for everyone. |
| `RoomSnapshot` | Admitted clients | Send phase, revision, server time, deadlines, roster, visible tiles, stable answer slots, discoveries and scores. Only the result for a finished round includes its missed answers. |
| `CommandResult` | Sender only | Correlate by command ID. Return the committed revision and outcome, including points awarded or why a guess failed. Keep unaccepted guesses private. |

Rivet [runs calls concurrently](https://alchemy.run/rivet/concurrency/). Inside one storage transaction, read the current state, verify the session, reconcile time, check the command ID, apply the transition and persist the result. Record the receipt so a retry with the same ID and input returns the same outcome. Reject reuse with different input. Schedule the earliest deadline using Rivet's [single alarm with at-least-once delivery](https://alchemy.run/rivet/storage/). Reconcile on wake, admission and commands as well.

Each seat may submit ten new command IDs per second. The next two receive a recorded `Slow down` receipt. Further new IDs close the socket with code 1013 before admission. Replaying a stored ID consumes no additional allowance. An unclaimed seat cannot renew its ticket after the campaign starts.

Broadcast only after commit. Send full snapshots on visible changes and reconnects. Eight players and sixteen slots keep this small. A private miss requires only a receipt. Skip older revisions without dropping a pending receipt for that revision. Use the server deadline to draw the countdown locally. Never send a frame per timer tick.

### Effect UI composition

Use the installed Effect 4.2.1 `effect/ui`, `effect/ui/html` and `effect/ui/kit`. Mount the app with `BrowserHost`. Provide one scoped connection service per active room in each tab. The room component consumes snapshots through `Query.StreamService` and sends actions through `Command.Service`. The host and player views render the same authoritative progress.

Keep form inputs, tentative letters, local tile order, focus and pending command IDs in component models. A new snapshot must not reset an unrelated draft. Derive countdown and connection indicators in the UI. Never predict a discovery or award points before the server confirms it. Closing the room scope cancels subscriptions, timers and reconnect attempts.

## Decision from the architecture review

**Keep the existing Cloudflare Worker for the site and admission. Connect production browsers directly to Rivet for gameplay.** Each room has one authoritative `@alchemy.run/rivet` actor. After admission, guesses, scores, reveals and countdown changes travel over one persistent socket per browser. They skip the Word Rally Worker. Rivet's own gateway routes the socket to the node running the actor.

```mermaid
sequenceDiagram
    participant B as Display or phone
    participant W as Word Rally Worker
    participant R as Rivet gateway
    participant G as GameRoom
    B->>W: Load UI, then create, join or resume
    W->>R: Resolve room and request admission
    R->>G: Authenticate broker and reserve seat or host
    G-->>R: Single-use admission
    R-->>W: Admission result
    W->>R: Mint token for this actor ID
    R-->>W: Short-lived gateway token
    W-->>B: Connection details and admission
    B->>R: Open WebSocket with gateway token
    R->>G: Upgrade socket
    B->>R: Present admission ticket in first frame
    R->>G: Deliver ticket
    G-->>R: Authorized snapshot
    R-->>B: Current board
    loop Gameplay through Rivet
        B->>R: Guess or host command
        R->>G: Deliver command
        G-->>R: Committed update
        R-->>B: Updated board
    end
```

The Alchemy, Rivet and operations reviewers initially favored proxying every socket through the existing Worker. The follow-up review separated hosting from realtime transport.

- [Alchemy's API tutorial](https://alchemy.run/rivet/tutorial/part-1/#serve-an-api) runs a separate Docker HTTP service that calls `room.join()` and returns JSON. Our Worker fills that role.
- [Rivet's realtime guide](https://rivet.dev/docs/actors/realtime/) and [direct client authentication example](https://rivet.dev/changelog/2026-09-29-introducing-jwt-authentication-for-rivet-actors/) cover the next step. Use the raw WebSocket option with Alchemy's [`Rivet.upgrade()` and socket handlers](https://alchemy.run/rivet/durable-objects/). Keep one Effect Schema protocol across transports.

| Environment | Browser connection | Reason |
| --- | --- | --- |
| Production | Direct to the Rivet gateway after admission at `wordrally.devryan.io` | Removes the Word Rally proxy from gameplay. Measure latency before claiming a speedup. |
| Staging and previews | Same-origin WebSocket through the Worker | Keep the owner's Cloudflare Access PIN requirement on every HTTP request and upgrade. Never hand out direct Rivet credentials here. |
| Local loopback | Direct to the disposable or development engine | Exercise the production protocol with local credentials. |
| Local Wi-Fi | Same-origin socket through the Bun server | Phones can reach the game while the engine and admin API stay on loopback. |

### Why keep the Worker?

It already owns the exact Word Rally hostnames, TLS, and [Access ordering](packages/infra/src/cloudflare/access.ts). Serve the Effect UI build through [Worker static assets](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/) and route `/api/*` and `/health` to the script. A UI release can then leave the single game node running. [Workers Free](https://developers.cloudflare.com/workers/platform/pricing/) has a shared request budget and CPU limits. Static asset requests are free, and proxied WebSockets count the upgrade rather than each frame.

**A single Rivet process is technically viable.** [Rivet Cloud Actor Nodes](https://rivet.dev/docs/deploy/cloud/compute/) document an app HTTP port. [Alchemy's external entrypoint](https://alchemy.run/rivet/rivetkit/) and [`RivetNode.serve`](https://alchemy.run/blog/2026-12-01-beta-88/#host-durable-objects-in-any-process) let an application own that process. Our local trial worked. Moving the site there would couple UI builds to node rollouts and expose another origin.

Revisit full cohosting only after verifying managed custom-host routing, TLS, WebSocket upgrades, and protection of the public origin. [Rivet distinguishes the app and API endpoints](https://rivet.dev/docs/deploy/cloud/). Read the runner's nullable `endpoints.public` before testing app ingress. A CNAME alone cannot establish correct origin routing. [Cloudflare Free lacks Host and SNI overrides](https://developers.cloudflare.com/rules/origin-rules/). [Tunnel](https://alchemy.run/cloudflare/networking/tunnel/) requires a connector and [additional permissions](https://developers.cloudflare.com/tunnel/get-started/). Any public non-production origin must [validate Access tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/) on all paths. Keep the current credentials and DNS ownership unchanged.

## Admission and live play

1. **Create.** `POST /api/rooms` chooses a random four-letter code excluding `PING`. Atomically initialize an unused room and reserve the host. Retry collisions without taking over a live room. Only this operation may create a game.
2. **Join or resume.** `POST /api/rooms/{code}/admissions` accepts a nickname or a private resume credential. For existing rooms [look up the exact actor by namespace, name and key](https://rivet.dev/docs/api/actors/list/). Reject absent, expired or ambiguous matches. In beta.88, `getByName` can create on first call and `state.id.toString()` returns the room key. Use Rivet's resolved `actor_id` for token issuance.
3. **Authorize.** Protect creation and admission RPCs with a stage-specific [server secret managed by Alchemy](https://alchemy.run/rivet/secrets/) and shared only with the Worker and actor runtime. Use a disposable equivalent locally. Issue an opaque one-use ticket bound to room generation, role and seat, valid for 60 seconds. Release unclaimed reservations on expiry. Persist only credential digests in the room. Return private results with `Cache-Control: no-store`. Keep resume credentials in tab session storage and connection tickets in memory. Never include credentials in QR codes, URLs or logs.
4. **Connect.** In direct mode the server [issues a 60-second token](https://rivet.dev/docs/api/tokens/create/) granting only [`actor_gateway` read for that actor ID](https://rivet.dev/docs/jwt/) in the stage namespace. Use [WebSocket subprotocols](https://rivet.dev/docs/api/websockets/) `rivet` and `rivet_token.<token>` on `/gateway/{actorId}/websocket/socket` with the stage namespace. In relay mode accept only same-origin upgrades on `/api/rooms/{code}/socket`. Rebuild a fixed upstream request without browser cookies, Access assertions, query parameters or arbitrary headers. Return the original upgraded response untouched.
5. **Authenticate the first frame.** Consume the ticket transactionally before any snapshot or broadcast. Close sockets that fail admission or remain unauthenticated for five seconds. Bind all subsequent commands to the admitted identity. The [gateway grant also reaches HTTP and actions](https://rivet.dev/docs/jwt/). Alchemy dispatches fetch-RPC before the actor's ordinary `fetch` handler. Keep gameplay commands on authenticated sockets, guard every privileged RPC independently, and keep `info()` non-sensitive. Limit admission attempts, frame sizes and guess rates.
6. **Recover.** On unexpected disconnect, obtain fresh admission with bounded backoff and restore the latest role-specific snapshot. Reject superseded sockets, stale rounds and duplicate command IDs. A deliberate leave uses an acknowledged game command and a server close. Cancel reconnects after explicit leave. Expire idle rooms after 30 minutes without gameplay or lobby activity. Heartbeats never extend room lifetime.

## Implementation and proof

Build one playable round end to end before expanding the catalog. Each milestone should be demonstrable independently.

| Milestone | Acceptance check |
| --- | --- |
| 1. Engine and protocol | Replace the starter greeting and artifact test with intentional package exports. Replay the worked round using deterministic inputs. Test repeated tiles, tied submissions, exact midpoint and deadline, invalid puzzles, target rounding and a stale alarm after replay. |
| 2. Real room | Start a disposable Podman engine, admit one host and two players and finish a round over real sockets. Restart the runner mid-round. Reconnect with the same seats, deadline and score. Run the race regression below. |
| 3. Display and phones | Implement the home, lobby, board and controller flows. Use Effect UI Stories for model updates, Scenes for visible behavior and Plays for scoped services with a test clock. Verify a late receipt preserves a newer draft and a reveal survives a shuffle. |
| 4. Campaign | Expand to 50 validated puzzles. Exercise all five levels, an early loss, a perfect board, an exact-target pass and a replay with the same group. Test the full roster, ninth-player rejection and a disconnected host. |
| 5. Network and access | Exercise direct and relayed connections. Reject replayed tickets, wrong-room credentials, unauthorized host commands and unauthenticated sockets. Inspect host and phone frames for hidden answers. Verify no server secrets or answer catalog in web assets. |

Extend `bun run dev` with the loopback site and admission service. Add opt-in `bun run dev:lan` with a phone-reachable URL and QR code. Preserve the existing Podman session cleanup. Use independent browsers or tabs for the display and each player. Verify both join flows, guessing, disconnects, resuming and a delayed shared screen. A phone-sized browser is sufficient for acceptance.

### Local verification · December 12, 2026

- `bun run check` passed. `bun run test:integration` reached a real Podman runner on both transports, rejected mismatched grants and tickets, scored a contested word once, restarted the runner and recovered the deadline, players, score and receipt.
- `bun run test:browser` played five levels in Edge with a 1280 × 720 display and two 360 × 640 controllers. One run ended at 338 points from 57 discoveries, then replayed in the same room and exited. A private LAN relay run scored 355 from 60. The puzzle selection varies.
- Separate browser tests filled all eight seats, rejected the ninth and froze the host tab while four different players scored. All four discoveries appeared on resume. In a level two round with no guesses the actor revealed O on both clients at 45 seconds remaining. A real-time loss run verified the final ten seconds, missed answers and replay.
- The build rejects server imports in the browser graph. A separate inspection of all six static assets found no preview engine credential, endpoint or sampled catalog entries.

### Branch preview verification · December 12, 2026

- Alchemy deployed the codex/game preview to a separate Free AWS Ohio cluster with one ready `e2-small`. The follow-up plan reported no changes. Staging and production were untouched.
- `bun run smoke:preview` passed. The deployed GameRoom answered PING and Cloudflare Access challenged all five anonymous probes. The signed-in browser received a healthy JSON response.
- A display and two controller tabs used the hosted Worker relay. One joined by room URL, one by lowercase code. After four discoveries the display and one controller refreshed and resumed. Room AFQW cleared all five boards with 70 discoveries and 429 points. June earned 224 and Jay 205. Replay retained both players and the room code. Leaving returned all three tabs home. Browser automation reported a navigation timeout on one simultaneous refresh, although gameplay resumed. A second campaign in FUYT with sequential refreshes completed cleanly with 58 discoveries, 311 points, replay and exit.
- A separate server-side probe exercised the direct transport against this preview actor without giving the browser any Rivet tokens. The gateway refused the other actor's token, replayed tickets and a missing ticket yielded no snapshots, and a scoped client could not reserve a seat through the broker RPC. An admitted controller scored a word and the display received its finder and points.

### Ownership and race regression

1. A phone submits a guess and receives a result consistent with the shared board.
2. The named room actor alone writes durable state. Its activation owns live sockets. Each browser's room scope owns its connection and retries.
3. Admit before play, serialize the scoring decision in storage, and cancel client work on exit. Disconnecting cannot undo a committed guess.
4. Two players submit the same word concurrently and one reconnects before the acknowledgement. Both see one discovery, one finder and one score increment.
5. Add `packages/infra/test/rooms.test.ts` with the case `scores a simultaneous discovery once across reconnect`. Repeat against disposable Podman in `bun run test:integration`.

### Browser session lifetime

1. Mounting `Game` starts a `Frames` query on join or resume. Commands become available after the first live board.
2. `Session` owns the tab's seat and current writer. The query scope owns reconnects and each connection scope owns its socket.
3. Send the ticket first. Retry only a saved seat with fresh tickets and capped backoff for up to the room's 30-minute idle window. Leaving or unmounting cancels further attempts.
4. Disconnect during play and unmount while waiting for a new ticket. The old socket must close exactly once and no new admission may start.
5. Run `packages/web/test/session.integration.test.ts` and its case `unmount cancels a pending resume and releases the socket once`.

### Session commands and recovery

1. A mounted `Frames` query admits the player. `Send` writes only while the current board permits the command. Leave blocks further play until settled.
2. The query scope owns retries. Each connection attempt owns a socket and a local Effect Machine instance. The UI tracks the pending control ID. Only the session can write the socket or forget its grant.
3. Wait up to 12 seconds for the first board and five seconds for a control receipt. Resume on a missing host receipt without retransmitting the command. After an unconfirmed Leave retain the seat for explicit recovery and stop automatic attempts.
4. Leave, submit and then drop before acknowledgement. Expect one Leave, no guess, no Resume and one socket release. A later send failure cannot overwrite the terminal message.
5. `packages/web/test/session.integration.test.ts` covers “a lost leave acknowledgement stops retries and retains the seat” and “a silent admission times out once and a healthy lobby stays connected”.

### Commands during a failed board update

1. `Send` must reject a command if the connection fails while the UI still shows its last board.
2. The connection scope owns the socket and the local machine. Only the session can write a guess directly to that socket.
3. Controls go through the machine. Guesses check its live status after the deadline check. Closing the scope releases the socket.
4. Hold the first board in the consumer, fail the next update and try both Leave and a guess. Neither may reach the socket. The consumer must receive the original failure.
5. Run `packages/web/test/session.integration.test.ts` with “a fatal board update rejects late controls and guesses, releases its socket and preserves the original defect”.

### Durable command ordering and campaign identity

1. `GameRoom.webSocketMessage` applies an authenticated frame once and returns a stable receipt. `Game.decide` fences rounds across replays.
2. The room transaction owns stored seats, campaign, journal and alarm. Only a current binding can play. Rivet owns socket delivery and the campaign planner starts no work.
3. Serialize frames and closes. Preserve a queued current binding through delivery, reject displaced bindings, cap admission before journaling and validate restored state before planning.
4. Remove the sender before delivering an already queued Leave. Check the same durable outcome as an open sender and no access for its replacement's predecessor. Retry a throttled command after the window and check its original outcome.
5. `packages/infra/test/actor.test.ts` covers “throttle, retry and changed input cross a rate window” and “a queued host Leave closes the room even after registry removal and an alarm”. `packages/core/test/campaign.machine.test.ts` checks replay identity, credit ownership and absence of asynchronous work.

### Seat ownership across admissions

1. A failed join from a link to another room leaves the tab's previous seat recoverable.
2. Each query owns only the grant it restored or received. The session updates the tab's saved seat on a successful grant.
3. A fresh join sends no credentials. Only a matching query can release a saved grant. A reserved seat must be claimed before play starts to be eligible for resume.
4. Fail a join to a second room, then retry successfully. Verify both requests are joins, the previous grant survives the failure and only the new grant remains afterward.
5. `packages/web/test/session.integration.test.ts` covers “a failed join preserves the previous room’s seat until a new grant arrives”. `packages/infra/test/rooms.test.ts` covers “only a claimed seat can resume after the campaign starts”.

### Browser campaign lifetime

1. `bun run test:browser [origin] [capture]` drives five levels, resume, replay and exit. `bun run test:e2e` covers admission and seat transfer.
2. Each script's Effect scope owns the Playwright browser and its pages through `packages/web/test/browser.ts`. The campaign records points, latency and browser diagnostics.
3. Wait on locators with a 15-second timeout and submit guesses in order. Closing the scope also closes the browser on failure or interruption.
4. Reload both views after four finds. Verify the host still shows exactly four and a failed assertion releases the browser.
5. `packages/web/test/campaign.ts` checks resume, total points, retained players on replay, exit to home and empty diagnostics.

### Verification before deployment

1. `bun run verify` checks the working tree locally. Every `deploy:*` command also requires a successful Alchemy plan for the resolved stage before publishing.
2. The release process owns the verification result for one invocation. Only the release runner may invoke deploy. The local test scope owns disposable Podman containers, loopback servers and browser children.
3. Resolve the stage once. Wait for each child to exit successfully and compare source and build fingerprints at the release boundaries. Failure or interruption stops admission and releases scoped children.
4. Change a source or built asset during checks or planning. Assert that the runner never starts deploy. Also fail closed when a verification step or the plan exits unsuccessfully.
5. `packages/infra/test/release.test.ts` covers “deploy requires a verified build and a plan for the same stage” and “changed inputs or a failed step prevent deployment”.

### Live and automated regression coverage

- The [core model](packages/core/test/campaign.model.test.ts) computes first discoveries, score, tile reveals and deadlines independently. It exercises the full rack catalog and round-trips saved state at every move.
- [Actor faults](packages/infra/test/actor.test.ts) include interruption after commit, failed alarms and delayed cleanup when an expired room code is reused. The [Podman test](packages/infra/src/local/integration.ts) fills eight seats across both transports, rejects overflow and checks one award through replay and a real runner restart.
- [Browser tests](packages/web/test/matrix.ts) interrupt the recipient after scoring but before acknowledgement. Chromium, Firefox and WebKit check the recovered score and draft, live controls, and accessibility. A [fixed presentation](packages/web/test/visual.ts) exercises desktop and phone screenshots with a stable clock.
- [Release tests](packages/infra/test/release.test.ts) observe command ordering and file drift without a live cloud deployment. Provider fixtures cover Access, sibling DNS records, owner identity and free-tier preflight. Check the actual live plan and run the corresponding smoke command on each deployment.

## Research evidence and rollout

Local experiments used Alchemy 2.0.0-beta.88, Effect 4.2.1 and Rivet Engine and RivetKit 3.1.3. These were temporary fixtures. The following table records the initial experiments. The permanent tests now live in [core](packages/core/test/campaign.test.ts), [infra](packages/infra/test/rooms.test.ts) and [web](packages/web/test/game.test.ts). The [Podman scenario](packages/infra/src/local/integration.ts) and [browser campaign](packages/web/test/campaign.ts) exercise the running game.

| Experiment | Observed outcome |
| --- | --- |
| External `main` with one `RivetCloud.Pool`, `RivetNode.serve` and a Bun Effect HTTP server | Alchemy built the runner. A disposable Podman node served HTTP backed by the existing room probe and relayed WebSocket echoes to a fixture actor. |
| Direct actor-ID grant and raw socket | The local engine issued a scoped token. Headless Edge and Bun negotiated `rivet` and received replies on three successive connections each. Client-initiated closes reported `1006`. Actor-initiated close returned clean `1000`. No authenticated game resume or cloud latency was tested. |
| Worker upgrade | Local `workerd` passed a real upgrade, echo, clean close and reconnect through the installed adapter to a synthetic upstream. The hosted branch preview subsequently passed the three-tab relay test above. |
| Free tier | The [public plans API](https://cloud-api.rivet.dev/v2/plans) returned zero monthly and AWS Ohio cost, one unbilled `e2-small` or `e2-micro`. [Rivet's pricing page](https://rivet.dev/pricing/) uses different machine names. [Alchemy's provider guide](https://alchemy.run/rivet/rivet-cloud/) matches the API. This check did not inspect account billing. |

The release runner requires the complete `bun run verify` suite and an Alchemy plan for the selected stage before publication. Review the plan before accepting it. Verify each stage's actual ownership, AWS `us-east-2` placement, Free eligibility and one included runner. The [cluster preflight](packages/infra/src/rivet/rivet.ts) checks current pricing and existing stages. Stop on ambiguity, added charges, replacement or unrelated DNS changes. Preserve the dedicated Word Rally profile, retained production cluster, stage names and branch normalization.

1. **Staging.** When authorized, deploy here first. Verify owner access and anonymous challenges on assets, health, admission and upgrades. Exercise the direct grant in a controlled server-side smoke test without distributing non-production tokens.
2. **Production.** Verify token issuance. Prove that a gateway token alone cannot read private state, change the room through RPC or actions, or enter a second room. If issuance is disabled or isolation fails, select the authenticated relay explicitly for that stage. Never widen grants or let a client downgrade authentication.
3. **Observe and roll back.** Compare admission time, median and p95 guess-to-board latency, and reconnect rates on both paths. Roll back through Alchemy using known-good compatible source and assets. The installed runner provider may remove the previous image after a successful rollout.

## Room themes

1. The host selects a theme in Settings. The authenticated SetTheme command updates the shared display and every controller through room snapshots.
2. The room actor owns the saved theme across rounds and replays. Only the host may change it. The browser mount scope owns the active stylesheet, listeners and 3D renderer.
3. Use the existing socket admission, serialized transaction and command journal. Release the prior surface on a new choice, room exit or unmount and ignore late loads.
4. A forged player command or replay of an earlier host command must leave the latest choice intact through restart. A late 3D module must never supersede a newer selection.
5. Verify in packages/infra/test/actor.test.ts (“only the host can change a theme and every new socket inherits it after restart”) and packages/web/test/themes.test.ts (“a late renderer cannot take over a newer theme”).
