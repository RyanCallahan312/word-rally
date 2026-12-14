# Word Rally room themes

The host can choose Classic or 23 numbered themes. IDs stay stable when a theme leaves the collection. A saved room using a retired theme reopens in Classic with its round and scores intact.

## Playing a theme

Run `bun run dev`, host a game and open **Settings** on the shared screen. All 24 themes appear in one grid. Select a preview to add it and show it immediately to everyone. With multiple themes selected, each round draws a new theme. Every selected theme appears once before the next shuffle, with no back-to-back repeats. The room remembers the selection and remaining order across replays and reconnects.

Select a checked preview to remove it. **Select all** adds every theme, and **Clear** keeps only the current one. To restore the original design, leave only **Classic** selected.

The [web build](../../src/build.ts) bundles the artwork and shared styles into one stylesheet per numbered theme. The [selector](../../src/theme/picker.ts) displays [themes.webp](themes.webp), a five-column sheet of 256 × 144 previews starting with Classic, with the final row reserved for Anime. The browser loads the active theme and releases it on a switch or room exit.

## 01–20

| Study | Direction |
| --- | --- |
| [01 · Grand Prix](01.css) | A race car cuts through red livery as each answer snaps onto the timing sheet. |
| [02 · Synthwave](02.css) | The city lights up beneath a striped sunset as solved words turn into neon signs. |
| [04 · Night Circuit](04.css) | A luminous lap trace and a split timing board bring race telemetry to the living room. |
| [05 · Pixel Roadtrip](05.css) | A pixel van rumbles through the high pass while letters bounce and coins pop from solved words. |
| [07 · Desert Highway](07.css) | Gilded highway signs and stamped leather scorecards line the race through the mesas. |
| [14 · Parlor Table](14.css) | Maple blocks settle into a polished walnut tray on a stitched green baize table. |
| [17 · Grand Tour](17.css) | A vintage racing dashboard pairs an analog bezel with split-flap letters and jewel-green indicator lamps. |
| [18 · Cosmic Drift](18.css) | Launch a curved constellation of radiant tiles over a planet, with a tiny pilot riding the team’s progress bar. |
| [20 · Beat Machine](20.css) | Twin vinyl decks flank a bank of sampler pads with piano-key letters. |

## 21–40

- Vault Heist, Cloud Citadel and Arcane Library use five additional faces per letter and CSS perspective. Effect UI renders those faces inside the tile controls. The build prepends [solid.css](solid.css) to each stylesheet.
- Punk Zine and Desktop '95 use flat graphics. They use the same pointer, progress and selection inputs.
- Mochi Kittens and Jolly Kraken load the [Three.js renderer](../../src/theme/sculpture.ts) on demand. A transparent WebGL 2 canvas aligns modeled pieces with the DOM controls. The original controls stay playable if the browser lacks WebGL 2 or loses its graphics context.

| Study | Direction |
| --- | --- |
| [22 · Vault Heist](22.css) | Turn a gigantic combination dial with each find and flip the deposit-box locks from amber to green. |
| [26 · Cloud Citadel](26.css) | A tiny glass pearl climbs floating sugar steps as each newly opened arch lifts the path higher. |
| [27 · Arcane Library](27.css) | Gilded spellbooks hover in a moonlit library and swing open when you choose their letters. |
| [32 · Punk Zine](32.css) | A photocopied punk zine shouts each score in torn paper, fluorescent ink and mismatched type. |
| [33 · Desktop '95](33.css) | A pixel puppy guards a disk of mystery files as each solved word turns into a new desktop icon. |
| [37 · Mochi Kittens](37.css) | Animated plush kittens blink and swish their tails beside balls of yarn and toy fish. |
| [40 · Jolly Kraken](40.css) | Two sculpted pirate krakens in tricorn hats flank a calm row of oak-and-brass letter tiles. |

## 41–60

Both themes use dimensional letter tiles and react to scoring. The references below informed the compositions, textures and motion. All illustrations were drawn for Word Rally.

| Theme | Design | Research |
| --- | --- | --- |
| [41 · Lantern Express](41.css) | A lantern-lit train crosses the lake with every new word. | [Shin-hanga · LACMA](https://collections.lacma.org/object/87651) |
| [49 · Vertigo](49.css) | A monochrome WebGL 2 Op Art vortex swirls around a lime clock at the center. | [Op art · MoMA](https://www.moma.org/collection/terms/op-art) |

## Anime

The five illustrated designs below, Lantern Express and Vertigo change as players score. The [room renderer](../../src/room/app.ts) derives the current scene from the [round score and target](../../src/theme/scene.ts). The host and phones see the opening at zero points, the first change on scoring, then a new scene at 50%, 100% and 150% of the goal. A big word can jump straight to a later scene. Each new round starts over. Reconnecting or switching themes restores the scene for the current score.

Themes 61–65 each use a four-panel WebP storyboard with a first-score effect. Only the selected theme loads its full-size artwork. With reduced motion enabled, the scene changes still appear without animated transitions.

| Theme | Scene |
| --- | --- |
| [61 · Kaiju Siege](61.css) | Two titans tear through the harbor as a blue shock wave breaks the siege. |
| [62 · Subway Exorcist](62.css) | A subway exorcist breaks a masked apparition’s spell before the first train of the morning. |
| [63 · Kitsune Shrine](63.css) | A fox cub follows drifting blossoms through a shrine and rises into a nine-tailed guardian. |
| [64 · Beam Clash](64.css) | Two shonen rivals fire crimson and cyan beams across a canyon. The clash intensifies until the sun rises in a blaze of gold. |
| [65 · Starfighter](65.css) | A stranded pilot threads an asteroid field and dives through a wormhole to get home. |

### Score-driven scenes in 41–60

| Theme | Scene |
| --- | --- |
| [41 · Lantern Express](41.css) | A lantern train crosses the lake as paper lights rise and fireworks bloom over the pagoda. |
| [49 · Vertigo](49.css) | Each score briefly accelerates the vortex and lights its edges with a pulse of lime. |
