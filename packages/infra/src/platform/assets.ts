import type { Theme } from "@word-rally/core/protocol";
import { Schema } from "effect";

const BaseAsset = Schema.Literals([
  "index.html",
  "licenses.txt",
  "app.js",
  "app.css",
  "themes.webp",
  "sculpture.js",
  "favicon.svg",
  "word-rally.svg",
  "speedway.svg",
  "lilita-one-latin-400-normal.woff2",
  "nunito-latin-wght-normal.woff2",
]);

const AnimeTheme = Schema.Literals(["61", "62", "63", "64", "65"]);
const AnimeLayer = Schema.Literals(["bg", "fg1", "fg2"]);

const ChunkAsset = Schema.String.check(
  Schema.isPattern(/^chunk-[a-z0-9]{8}\.js$/u)
);

export const siteAssets = (themes: typeof Theme) => {
  // Invariant: Classic uses app.css alone.
  const [, ...numbers] = themes.literals;
  const anime = numbers.filter(Schema.is(AnimeTheme));

  const sheet = Schema.TemplateLiteral([
    "theme-",
    Schema.Literals(numbers),
    ".css",
  ]);

  const layer = Schema.TemplateLiteral([
    "theme-",
    Schema.Literals(anime),
    "-",
    AnimeLayer,
    ".webp",
  ]);

  const fixed: readonly string[] = [
    ...BaseAsset.literals,
    ...numbers.map((id) => `theme-${id}.css`),
    ...anime.flatMap((id) =>
      AnimeLayer.literals.map((part) => `theme-${id}-${part}.webp`)
    ),
  ];

  const isChunk = Schema.is(ChunkAsset);

  return {
    fixed,
    isChunk,
    accepts: Schema.is(Schema.Union([BaseAsset, sheet, layer, ChunkAsset])),
  };
};
