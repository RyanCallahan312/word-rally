import { Letter } from "@word-rally/core/protocol";
import type { TileData } from "@word-rally/core/protocol";
import {
  Array as Arr,
  Iterable,
  Option,
  Result,
  Schema,
  String as Str,
  Struct,
  pipe,
} from "effect";
import { UiStruct } from "effect/ui";

const isLetter = Schema.is(Letter);
const Picked = Schema.Struct({ id: Schema.Int, face: Letter });

export const Draft = Schema.Struct({
  order: Schema.Array(Schema.Int),
  picked: Schema.Array(Picked),
  picker: Schema.NullOr(Schema.Int),
});

export type DraftData = typeof Draft.Type;

export const fresh = (tiles: readonly TileData[] = []) =>
  Draft.make({
    order: pipe(tiles, Arr.map(Struct.get("id"))),
    picked: [],
    picker: null,
  });

export const word = (draft: DraftData) =>
  pipe(draft.picked, Arr.map(Struct.get("face")), Arr.join(""));

export const isPicked = (picked: DraftData["picked"], id: number) =>
  pipe(
    picked,
    Arr.some((tile) => tile.id === id)
  );

export const tap = (draft: DraftData, id: number, face: string) => {
  if (isPicked(draft.picked, id)) {
    return draft;
  }

  if (!isLetter(face)) {
    return UiStruct.evolve(draft, { picker: id });
  }

  return UiStruct.evolve(draft, {
    picked: Arr.append({ id, face }),
    picker: null,
  });
};

export const typeWord = (
  tiles: readonly TileData[],
  draft: DraftData,
  value: string
) => {
  const letters = Iterable.filter(Str.toUpperCase(value), isLetter);

  const playable = (tile: Pick<TileData, "id" | "face">) =>
    pipe(
      tiles,
      Arr.some((candidate) => candidate.id === tile.id && !candidate.decoy)
    );

  const pick = (picked: DraftData["picked"], face: string) => {
    const matches =
      (wanted: string) => (tile: Pick<TileData, "id" | "face" | "decoy">) =>
        !tile.decoy && tile.face === wanted && !isPicked(picked, tile.id);

    // Invariant: preserve tapped tile identities across reveals and edits.
    return Arr.get(draft.picked, picked.length).pipe(
      Option.filter(
        (tile) =>
          tile.face === face && !isPicked(picked, tile.id) && playable(tile)
      ),
      Option.orElse(() => Arr.findFirst(tiles, matches(face))),
      Option.orElse(() => Arr.findFirst(tiles, matches("?"))),
      Option.match({
        onNone: () => picked,
        onSome: ({ id }) => Arr.append(picked, { id, face }),
      })
    );
  };

  return UiStruct.evolve(draft, {
    picked: Iterable.reduce(letters, [], pick),
    picker: null,
  });
};

export const shuffle = (draft: DraftData) =>
  Arr.matchLeft(draft.order, {
    onEmpty: () => draft,
    onNonEmpty: (first, rest) => {
      const [even, odd] = Arr.partition(rest, (id, index) =>
        index % 2 === 0 ? Result.succeed(id) : Result.fail(id)
      );

      return UiStruct.evolve(draft, { order: [...even, ...odd, first] });
    },
  });
