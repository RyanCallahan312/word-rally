import { Array as Arr, Order, Schema } from "effect";

import { points } from "../scoring/points.ts";

const Difficulty = Schema.Struct({
  size: Schema.Int,
  decoys: Schema.Int,
  hidden: Schema.Int,
  seconds: Schema.Int,
  percent: Schema.Int,
});

export const levels = [
  { size: 6, decoys: 0, hidden: 0, seconds: 90, percent: 35 },
  { size: 7, decoys: 0, hidden: 1, seconds: 90, percent: 40 },
  { size: 7, decoys: 1, hidden: 1, seconds: 75, percent: 45 },
  { size: 8, decoys: 1, hidden: 2, seconds: 75, percent: 50 },
  { size: 9, decoys: 2, hidden: 2, seconds: 60, percent: 55 },
].map((level) => Difficulty.make(level));

const Letter = Schema.String.check(Schema.isPattern(/^[A-Z]$/u));

export const Piece = Schema.Struct({
  face: Letter,
  hidden: Schema.Boolean,
  decoy: Schema.Boolean,
});

export type PieceData = typeof Piece.Type;

export const RoundPuzzle = Schema.Struct({
  level: Schema.Int,
  tiles: Schema.Array(Piece),
  answers: Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Z]{3,9}$/u))),
  seconds: Schema.Int,
  percent: Schema.Int,
});

export const matchTiles = (tiles: readonly PieceData[], word: string) => {
  const used = new Set<number>();

  for (const letter of word) {
    const available = (tile: PieceData, i: number) =>
      tile.face === letter && !used.has(i);

    const visible = tiles.findIndex(
      (tile, i) => !tile.hidden && available(tile, i)
    );

    const index = visible === -1 ? tiles.findIndex(available) : visible;

    if (index < 0) {
      return;
    }

    used.add(index);
  }

  return used;
};

const valid = ({
  tiles,
  answers,
  level,
  seconds,
  percent,
}: typeof RoundPuzzle.Type) => {
  const rule = levels[level - 1];

  if (
    !rule ||
    rule.size !== tiles.length ||
    seconds !== rule.seconds ||
    percent !== rule.percent ||
    rule.hidden !== tiles.filter((t) => t.hidden).length ||
    rule.decoys !== tiles.filter((t) => t.decoy).length
  ) {
    return false;
  }

  if (
    answers.length < 6 ||
    answers.length > 16 ||
    new Set(answers).size !== answers.length
  ) {
    return false;
  }

  const matches = answers.map((word) => matchTiles(tiles, word));

  return (
    matches.every(Boolean) &&
    tiles.every((tile, i) =>
      tile.decoy
        ? !tile.hidden && !answers.some((word) => word.includes(tile.face))
        : matches.some((indices) => indices?.has(i))
    )
  );
};

export const Puzzle = RoundPuzzle.check(Schema.makeFilter(valid));

export type PuzzleData = typeof Puzzle.Type;

export const make = (
  level: number,
  rack: string,
  decoys: string,
  hidden: readonly number[],
  words: string
) => {
  const rule = levels[level - 1];

  return Puzzle.make({
    level,
    seconds: rule?.seconds ?? 0,
    percent: rule?.percent ?? 0,
    tiles: [...rack].map((face, i) => ({
      face,
      decoy: decoys.includes(face),
      hidden: hidden.includes(i),
    })),
    answers: Arr.sort(
      words.trim().toUpperCase().split(/\s+/u),
      Order.mapInput(Order.Number, (word: string) => word.length)
    ),
  });
};

export const reveal = (tiles: readonly PieceData[], word?: string) => {
  const used = word === undefined ? undefined : matchTiles(tiles, word);

  return tiles.map((tile, i) =>
    tile.hidden && (!used || used.has(i)) ? { ...tile, hidden: false } : tile
  );
};

export const project = (tiles: readonly PieceData[], finished: boolean) =>
  tiles.map(({ face, hidden, decoy }, id) => ({
    id,
    face: hidden && !finished ? "?" : face,
    value: hidden && !finished ? null : points(face),
    decoy: finished && decoy,
  }));
