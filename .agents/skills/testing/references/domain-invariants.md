# Word Rally Domain & System Invariants

Concrete invariants and historical bug classes guarded across Word Rally's four packages:

## 1. Core Gameplay & Scoring (`packages/core`)

- **Shared independent claim ledger (`packages/core/test/support/claim-ledger.ts`):** `campaign.model.test.ts` (over the real 250-rack `catalog`) and `campaign.oracle.ts` share one pure reference ledger computing player standings from first claims and tile visibility from the pure rank formula without calling `round.ts:discover` or `rack.ts:matchTiles`.
- **Theme-pool closure across all 6 phases:** `Lobby`, `Countdown`, `Playing`, `Results`, `Final`, and `Expired` preserve valid theme pools on v1 restore (`restoreThemes`) and live checks (`campaign-live-closure`). Unthemed (`pool: [], active: null`) and single-theme (`pool: [], active: "01"`) lobbies are valid; multi-theme `SetTheme` clears stale `themeQueue`.
- **Tile multiplicity & `extras` spelling:** Visibility checks in saved states (`campaign-save`) and gameplay enforce tile-letter **multiplicity** (not a `Set` of faces—keep repeated-letter racks in test boards). `extras` obey the same 3–9 uppercase `Answer` rule and rack capacity as `answers`, and finding an extra word does not satisfy `allFound` (`answers.every(...)`, not `finds.length === answers.length`).
- **Scoring (`packages/core/src/scoring/points.ts`):** Covered by `scoring.oracle.ts` (0 gaps) and `puzzle.property.test.ts`. Avoid `-0` on non-positive inputs and exercise multi-point ceiling remainders (`1` and `99`), not only `target = 1`.

## 2. Room Actors, Admission & Gateway (`packages/infra`)

- **Lock ordering & attachment ownership in `src/rooms/actor.ts`:**
  - Socket attachment removal on `webSocketClose` runs under the actor's commit lock (`lock.withPermits(1)`) so earlier queued guesses cannot lose their score/receipt before commit.
  - Per-socket admission `lock` is acquired outside the actor-wide commit lock (deadlock-free).
  - **Pipelined frames during admission:** A 2nd WebSocket frame (`Command`) arriving before Frame 1 (`Admit`) finishes `serializeAttachment` re-checks `socketId(socket)` after `settle` releases so it dispatches instead of dropping silently.
  - **Unified admission/disconnect/timeout decision:** Admission, disconnect, and the 5-second `4003 Admission timeout` share one terminal decision; successful attachment clears `pending` and cancels/guards the timeout inside `Effect.onExit` so an interrupted post-commit `push` cannot let the 5s timer close an admitted socket.
- **No silent storage writes or attachment leaks:** Rejected admission tickets never call `serializeAttachment`; a missing room rejects joins, resumes and socket upgrades without writes; commands crossing `end` without a prior `alarm()` emit receipts whose `revision` matches the advanced `Final` board.
- **Gateway, local site & deployment (`cloudflare/{admission,gateway}.ts`, `local/site.ts`, `deployment/{target,release}.ts`):**
  - Inject a room namespace and random layer into `makeGateway`. Check that `/health` times out after 15 seconds and that the socket proxy forwards only the WebSocket upgrade to `/socket`.
  - Verify `Create` grants emit `player: null`, non-GET static requests return `405` with `allow: "GET"`, missing assets return `404`, and `release.ts` rejects non-production targets and extra arguments with redacted `ReleaseError` causes.
  - Verify direct Alchemy stage selection rejects staging and previews before provider lookups. Production requires one Gateway Worker with a SQLite-backed `GameRoom` Durable Object namespace.

## 3. Web Client, Session & Mounted UI (`apps/web`)

- **Decoy disposal on reveal & tap:** `Tap` ignores revealed decoy tiles (`src/room/app.ts`) and `keepDraft` prunes previously picked tiles that become revealed decoys (`src/room/model.ts`) so stale decoys cannot be submitted.
- **Per-round reveal & find announcements (`model.ts`):** Diff only within the current round, and keep already-found slots silent (`previous.slots[i]?.finder !== null` does not re-announce on later boards).
- **Session & connection lifecycle (`connection.ts`, `session.ts`):**
  - Cover all 5 `Control` variants (`StartCampaign`, `NextLevel`, `PlayAgain`, `Leave`, `SetTheme`), including `4001` seat displacement during `Confirming(Leave)` and write-lock unlock after `deny` or non-Leave `confirm`.
  - Exercise HTTP refusal status diversity (`400`/`401`/`404`/`409`/`429`/`500` + malformed error bodies) and HTTP `409` (`"Try again"` / `"Too many attempts"`) through `Stream.retry(backoff)`, not only transport-level `HttpClientError` (`Offline`).
- **Bundle & SSR guardrails (`packages/infra/test/release.test.ts`, `apps/web/test/landing.ssr.test.ts`):**
  - Keep `apps/web/dist/app.js` lean (`< 10 KB` raw progressive prerendered `<main class="home">` shell), verify `release.test.ts` SHA-256 build fingerprinting & manifest completeness, and verify `HtmlServer.renderToHtml(Landing, ...)` SSR parity.

## 4. Puzzle Compiler & Catalog (`packages/puzzle-compiler`)

- **Algorithm vs LLM division of labor:** The algorithm computes exact sub-anagrams from `ENABLE1 ∩ Norvig 30k` (`data/words.txt`) minus `data/denylist.txt` using Effect `Random.withSeed`; the offline LLM pass only writes `keep`/`trim`/`drop` verdicts into `data/reviews.json` (LLMs miscount letters and miss valid words when enumerating anagrams). Pass `bun run compile:puzzles -- --strict-review` to enforce strict review approval.
- **Pairwise runtime board collision guard (`canCollideAtRuntime`):** Because hidden (`?`) and decoy tiles are randomized at `deal` time, unique playable bags alone do not prevent indistinguishable initial boards (such as `CENTRAL` vs `CERTAIN` and `SERIALQ` vs `LINEARQ`). Cover 2-face roots, shared-double + exclusive surplus faces, non-prefix `hidden` indices, and cross-level pairs (`a.level !== b.level`), alongside the exhaustive catalog collision test in `apps/web/test/browser.test.ts`.
- **Review integrity & extras consistency:**
  - Skip `popularizeAnswers` backfill on reviewed candidates under `--strict-review` so an invalid `< 8`-answer trim fails as `trimmedInvalid` instead of pulling in unreviewed words.
  - Clearing `extras` in `attachExtras` omits `extras` (not `[]`) and resets `totalSubWords` to `spec.answers.length`.
  - Pretty-print JSON codecs with `{ space: 2 }` and enforce `{ onExcessProperty: "error" }`.
- **Atomic workspace & prompt rebuild hygiene (`workspace.ts`, `cli.ts`):**
  - Test all 6 `publishAtomic` I/O stages (`makeDirectory`, `makeTempFileScoped`, `writeFileString`, non-`NotFound` `stat`, `chmod`, `rename`), `Fiber.interrupt` temp-file cleanup, concurrent writer atomicity, existing file mode preservation, and malformed-write encode errors (`InvalidManifestError`/`InvalidReviewFileError`).
  - Rebuilding fewer prompt batches prunes stale `batch-(N+1).md` files only after successful publication, using `fs.lstat` (not `fs.stat`) so symlinks and directories stay untouched.
