import type { TileData } from "@starter/core/protocol";
import { Schema } from "effect";

const letter = Schema.String.check(Schema.isPattern(/^[A-Z]$/u));

export const Draft = Schema.Struct({
  order: Schema.Array(Schema.Int),
  picked: Schema.Array(Schema.Struct({ id: Schema.Int, face: letter })),
  picker: Schema.NullOr(Schema.Int),
});

export type DraftData = typeof Draft.Type;

export const fresh = (tiles: readonly TileData[] = []): DraftData => ({
  order: tiles.map((t) => t.id),
  picked: [],
  picker: null,
});

export const word = (draft: DraftData) =>
  draft.picked.map((t) => t.face).join("");

export const tap = (draft: DraftData, id: number, face: string) => {
  if (draft.picked.some((t) => t.id === id)) {
    return draft;
  }

  if (!Schema.is(letter)(face)) {
    return { ...draft, picker: id };
  }

  return { ...draft, picked: [...draft.picked, { id, face }], picker: null };
};

const wild = Schema.is(Schema.Literal("?"));

export const typeWord = (
  tiles: readonly TileData[],
  draft: DraftData,
  value: string
) => {
  const picked: DraftData["picked"][number][] = [];
  const used = new Set<number>();

  for (const face of value.toUpperCase()) {
    if (!Schema.is(letter)(face)) {
      continue;
    }

    const previous = draft.picked[picked.length];
    const free = (tile: TileData) => !used.has(tile.id);
    const exact = tiles.find((tile) => free(tile) && tile.face === face);

    const candidate =
      exact ?? tiles.find((tile) => free(tile) && wild(tile.face));

    const id =
      previous && previous.face === face && !used.has(previous.id)
        ? previous.id
        : candidate?.id;

    if (id !== undefined) {
      used.add(id);
      picked.push({ id, face });
    }
  }

  return { ...draft, picked, picker: null };
};

export const shuffle = (draft: DraftData) => {
  const [first, ...rest] = draft.order;

  if (first === undefined) {
    return draft;
  }

  const odd = rest.filter((_, i) => i % 2 === 1);
  const even = rest.filter((_, i) => i % 2 === 0);

  return { ...draft, order: [...even, ...odd, first] };
};
