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

export const siteAssets = (themes: typeof Theme) => {
  // Invariant: Classic uses app.css alone.
  const [, ...numbers] = themes.literals;

  const sheet = Schema.TemplateLiteral([
    "theme-",
    Schema.Literals(numbers),
    ".css",
  ]);

  return {
    count: BaseAsset.literals.length + numbers.length,
    accepts: Schema.is(Schema.Union([BaseAsset, sheet])),
  };
};
