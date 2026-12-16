# Word Rally art

Open [the asset sheet](index.html) directly in a browser. Each illustration links to its [source SVG](../src/assets). The sheet uses the web package’s installed Lilita One and Nunito fonts. The SVGs work independently.

The game uses the wordmark, favicon and speedway on its entry screen. The other illustrations are available for future UI work. Add new public assets to both the [web build](../src/build.ts) and the [local site](../../../packages/infra/src/local/site.ts). The preview sheet stays outside the production bundle.

| Folder | Use |
| --- | --- |
| [brand](../src/assets/brand) | Use the full wordmark on a shared display, the square mark at compact sizes and the simplified tab icon at 16–32 px. |
| [racers](../src/assets/racers) | Eight silhouettes suit an eight-player room. Pair each with a visible name. |
| [tiles](../src/assets/tiles) | Layer live letters and point values on the 112 × 116 backgrounds. The [sheet CSS](sheet.css) shows alignment for each state. Show the striped decoy face only once the server reveals it. |
| [events](../src/assets/events) | The 192 × 160 illustrations mark the start, mystery or decoy challenges, level clear, campaign win and timeout. Keep status text available alongside each image. |
| [icons](../src/assets/icons) | Use the single-color 24 × 24 shapes as alpha masks with a CSS background of `currentColor`. Name interactive controls in the UI. |
| [scenes](../src/assets/scenes) | Speedway is the title backdrop. Circuit leaves the center clear for a dense board. Both are 16:9 and can be cropped with `background-size: cover`. |
| [effects](../src/assets/effects) | Layer the burst behind a reward, confetti over a result and trails behind a moving object. Repeat the checkered strip horizontally. |

Use [the CSS palette](../src/assets/tokens.css) for the matching UI colors. Load the files as external images or backgrounds to keep the SVG gradient and shape IDs isolated. The wordmark is drawn as vector paths. All artwork is static and contains no external dependencies.
