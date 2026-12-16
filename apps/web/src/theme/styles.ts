import { Theme } from "@word-rally/core/protocol";
import { Schema } from "effect";

// Invariant: The first theme, Classic, uses app.css alone.
export const [, ...numberedThemes] = Theme.literals;

export const hasDepth = Schema.is(
  Theme.pick(["22", "26", "27", "41", "49", "61", "62", "65"])
);

export const hasSculpture = Schema.is(Theme.pick(["37", "40"]));

export const dimensional = (id: typeof Theme.Type) =>
  hasDepth(id) || hasSculpture(id);

const returning = Schema.is(Theme.pick(["41", "49"]));
export const isAnime = Schema.is(Theme.pick(["61", "62", "63", "64", "65"]));

export const hasStory = (id: typeof Theme.Type) => returning(id) || isAnime(id);
