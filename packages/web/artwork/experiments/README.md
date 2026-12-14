# Word Rally room themes

The host can choose Classic or 24 numbered themes. IDs stay stable when a theme leaves the collection. A saved room using a retired theme reopens in Classic with its round and scores intact.

## Playing a theme

Run `bun run dev`, host a game and open **Settings** on the shared screen. Choose a preview to update every browser in the room. Classic restores the original design. The room saves your choice across levels, replays and reconnects.

The [web build](../../src/build.ts) bundles the artwork and shared styles into one stylesheet per numbered theme. The [selector](../../src/theme/picker.ts) displays [themes.webp](themes.webp), a five-column sheet of 256 × 144 previews in protocol order, starting with Classic. The browser loads the active theme and releases it on a switch or room exit.

## 01–20

| Study | Direction |
| --- | --- |
| [01 · Redline Relay](01.css) | A race car cuts through red livery as each answer snaps onto the timing sheet. |
| [02 · Turbo Nights](02.css) | The city lights up beneath a striped sunset as solved words turn into neon signs. |
| [04 · Ghost Circuit](04.css) | A luminous lap trace and a split timing board bring race telemetry to the living room. |
| [05 · Pocket Rally](05.css) | A pixel van rumbles through the high pass while letters bounce and coins pop from solved words. |
| [07 · Canyon Run](07.css) | Gilded highway signs and stamped leather scorecards line the race through the mesas. |
| [14 · Clubhouse](14.css) | Maple blocks settle into a polished walnut tray on a stitched green baize table. |
| [17 · Brass & Boost](17.css) | A vintage racing dashboard pairs an analog bezel with split-flap letters and jewel-green indicator lamps. |
| [18 · Hyperdrive](18.css) | Launch a curved constellation of radiant tiles over a planet, with a tiny pilot riding the team’s progress bar. |
| [20 · Bass Boost](20.css) | Two vinyl decks flank a brilliant sampler with piano-key letters and a light-up equalizer. |

## 21–40

- Safecracker, Sky Steps and Spellbound use five additional faces per letter and CSS perspective. Effect UI renders those faces inside the tile controls. The build prepends [solid.css](solid.css) to each stylesheet.
- Rip Riot and Rally OS use flat graphics. They use the same pointer, progress and selection inputs.
- Mochi Mews and Kraken Cove load the [Three.js renderer](../../src/theme/sculpture.ts) on demand. A transparent WebGL 2 canvas aligns modeled pieces with the DOM controls. The original controls stay playable if the browser lacks WebGL 2 or loses its graphics context.

| Study | Direction |
| --- | --- |
| [22 · Safecracker](22.css) | Turn a gigantic combination dial with each find and flip the deposit-box locks from amber to green. |
| [26 · Sky Steps](26.css) | A tiny glass pearl climbs floating sugar steps as each newly opened arch lifts the path higher. |
| [27 · Spellbound](27.css) | Gilded spellbooks hover in a moonlit library and swing open when you choose their letters. |
| [32 · Rip Riot](32.css) | A photocopied punk zine shouts each score in torn paper, fluorescent ink and mismatched type. |
| [33 · Rally OS](33.css) | A pixel puppy guards a disk of mystery files as each solved word turns into a new desktop icon. |
| [37 · Mochi Mews](37.css) | Six bouncy cat keys blink, swish their tails and tuck their paws as the team fills two bowls with sweets. |
| [40 · Kraken Cove](40.css) | Treasure chests crack open under your fingers while a pair of tiny krakens waves the haul aboard. |

## 41–60

All three themes use dimensional letter tiles and score-driven scenes. The references below informed the compositions, textures and motion. All illustrations were drawn for Word Rally.

| Theme | Design | Research |
| --- | --- | --- |
| [41 · Moonrail](41.css) | A lantern-lit train crosses the lake with every new word. | [Shin-hanga · LACMA](https://collections.lacma.org/object/87651) |
| [49 · Afterimage](49.css) | Twisted walls frame a vanishing-point clock while acid-green shutters snap into place. | [Op art · MoMA](https://www.moma.org/collection/terms/op-art) |
| [60 · Midnight Matinée](60.css) | A watchful cat grins above a crooked town where each answer lights a new row of film. | [German Expressionism · BFI](https://www.bfi.org.uk/lists/10-great-german-expressionist-films) |

## Anime

Select **Anime** in Settings for the five illustrated designs or **Story** to include the three themes from 41–60. The [room renderer](../../src/room/app.ts) derives the current scene from the [round score and target](../../src/theme/scene.ts). The host and phones see the opening at zero points, the first change on scoring, then a new scene at 50%, 100% and 150% of the goal. A big word can jump straight to a later scene. Each new round starts over. Reconnecting or switching themes restores the scene for the current score.

Themes 61–65 each use a four-panel WebP storyboard with a first-score effect. Only the selected theme loads its full-size artwork. With reduced motion enabled, the scene changes still appear without animated transitions.

| Theme | Scene |
| --- | --- |
| [61 · Cityfall](61.css) | Two titans tear through the harbor as a blue shock wave breaks the siege. |
| [62 · Last Train Curse](62.css) | A subway exorcist breaks a masked apparition’s spell before the first train of the morning. |
| [63 · Sunfox](63.css) | A fox cub follows drifting blossoms through a shrine and rises into a nine-tailed guardian. |
| [64 · Scarlet Vow](64.css) | Two rivals duel in a bamboo grove, trading ink and fire before a final bow. |
| [65 · Burning Orbit](65.css) | A stranded pilot threads an asteroid field and dives through a wormhole to get home. |

### Score-driven scenes in 41–60

| Theme | Scene |
| --- | --- |
| [41 · Moonrail](41.css) | A lantern train crosses the lake as paper lights rise and fireworks bloom over the pagoda. |
| [49 · Afterimage](49.css) | The tunnel around the clock opens into a spinning spectrum as points come in. |
| [60 · Midnight Matinée](60.css) | The cat opens one eye, then the other as lightning strikes over the crooked town. |
