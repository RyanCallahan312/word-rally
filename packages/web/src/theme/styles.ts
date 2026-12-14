import { Theme } from "@starter/core/protocol";
import { Schema } from "effect";

// Invariant: The first theme, Classic, uses app.css alone.
export const [, ...numberedThemes] = Theme.literals;

export const hasDepth = Schema.is(
  Theme.pick(["22", "26", "27", "41", "49", "60", "61", "62", "65"])
);

export const hasSculpture = Schema.is(Theme.pick(["37", "40"]));

export const Collection = Schema.Literals([
  "All",
  "01–20",
  "21–40",
  "41–60",
  "Anime",
  "Story",
  "3D",
]);

export const dimensional = (id: typeof Theme.Type) =>
  hasDepth(id) || hasSculpture(id);

const returning = Schema.is(Theme.pick(["41", "49", "60"]));
const anime = Schema.is(Theme.pick(["61", "62", "63", "64", "65"]));

export const hasStory = (id: typeof Theme.Type) => returning(id) || anime(id);

// Invariant: Theme IDs are stable across releases, so the ranges may contain gaps.
const range = (first: number, last: number) =>
  numberedThemes.filter((id) => Number(id) >= first && Number(id) <= last);

const sets = {
  All: Theme.literals,
  "01–20": range(1, 20),
  "21–40": range(21, 40),
  "41–60": range(41, 60),
  Anime: numberedThemes.filter(anime),
  Story: numberedThemes.filter(hasStory),
  "3D": numberedThemes.filter(dimensional),
};

export const choices = (collection: typeof Collection.Type) => sets[collection];
