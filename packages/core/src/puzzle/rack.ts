import {
  Array as Arr,
  HashSet,
  Iterable,
  Option,
  Order,
  Schema,
  String as Str,
  Struct,
  pipe,
} from "effect";

import { Letter } from "../protocol/wire.ts";
import { points } from "../scoring/points.ts";

export const Difficulty = Schema.Struct({
  minSize: Schema.Int.check(Schema.isBetween({ minimum: 3, maximum: 9 })),
  maxSize: Schema.Int.check(Schema.isBetween({ minimum: 3, maximum: 9 })),
  minDecoys: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  maxDecoys: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  hidden: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  seconds: Schema.Int.check(Schema.isGreaterThan(0)),
  percent: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
}).check(
  Schema.makeFilter(
    (rule) =>
      rule.minSize <= rule.maxSize &&
      rule.minDecoys <= rule.maxDecoys &&
      rule.hidden <= rule.minSize - rule.maxDecoys,
    { message: "Level bounds must be ordered and leave room for hidden tiles" }
  )
);

export const levels = Schema.Array(Difficulty).make([
  {
    minSize: 5,
    maxSize: 6,
    minDecoys: 0,
    maxDecoys: 0,
    hidden: 0,
    seconds: 90,
    percent: 35,
  },
  {
    minSize: 6,
    maxSize: 7,
    minDecoys: 0,
    maxDecoys: 0,
    hidden: 1,
    seconds: 90,
    percent: 40,
  },
  {
    minSize: 7,
    maxSize: 8,
    minDecoys: 1,
    maxDecoys: 1,
    hidden: 1,
    seconds: 75,
    percent: 45,
  },
  {
    minSize: 8,
    maxSize: 9,
    minDecoys: 1,
    maxDecoys: 1,
    hidden: 2,
    seconds: 75,
    percent: 50,
  },
  {
    minSize: 9,
    maxSize: 9,
    minDecoys: 0,
    maxDecoys: 2,
    hidden: 2,
    seconds: 60,
    percent: 55,
  },
]);

export const difficulty = (level: number) => Arr.get(levels, level - 1);

const Answer = Schema.String.check(Schema.isPattern(/^[A-Z]{3,9}$/u));

export const Piece = Schema.Struct({
  face: Letter,
  hidden: Schema.Boolean,
  decoy: Schema.Boolean,
});

export type PieceData = typeof Piece.Type;

const Board = Schema.Struct({
  level: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: levels.length })
  ),
  tiles: Schema.Array(Piece),
  answers: Schema.UniqueArray(Answer).check(Schema.isBetweenLength(6, 16)),
  ...Struct.pick(Difficulty.fields, ["seconds", "percent"]),
});

const chooseTile = (
  tiles: readonly PieceData[],
  used: readonly number[],
  letter: string
) => {
  const available = (tile: PieceData, i: number) =>
    tile.face === letter && !Arr.contains(used, i);

  return Arr.findFirstIndex(
    tiles,
    (tile, i) => !tile.hidden && available(tile, i)
  ).pipe(Option.orElse(() => Arr.findFirstIndex(tiles, available)));
};

export const matchTiles = (tiles: readonly PieceData[], word: string) =>
  Option.gen(function* select() {
    let used = Arr.empty<number>();

    for (const letter of word) {
      used = Arr.append(used, yield* chooseTile(tiles, used, letter));
    }

    return used;
  });

const matchesDifficulty = ({
  tiles,
  level,
  seconds,
  percent,
}: typeof Board.Type) =>
  Option.exists(difficulty(level), (rule) => {
    const decoys = Arr.countBy(tiles, Struct.get("decoy"));

    return (
      tiles.length >= rule.minSize &&
      tiles.length <= rule.maxSize &&
      seconds === rule.seconds &&
      percent === rule.percent &&
      rule.hidden >= Arr.countBy(tiles, Struct.get("hidden")) &&
      decoys >= rule.minDecoys &&
      decoys <= rule.maxDecoys
    );
  });

const coversRack = ({ tiles, answers }: typeof Board.Type) => {
  const matches = pipe(
    answers,
    Iterable.map((word) => matchTiles(tiles, word)),
    Option.all
  );

  if (Option.isNone(matches)) {
    return false;
  }

  const used = HashSet.fromIterable(Arr.flatten(matches.value));
  const letters = Arr.join(answers, "");

  return pipe(
    tiles,
    Arr.every((tile, i) =>
      tile.decoy
        ? !tile.hidden && !Str.includes(letters, tile.face)
        : HashSet.has(used, i)
    )
  );
};

// Why: A restored rack can have fewer hidden tiles after a discovery or midpoint.
export const RoundPuzzle = Board.check(
  Schema.makeFilter(matchesDifficulty, {
    message: "Rack does not match the level rules",
  }),
  Schema.makeFilter(coversRack, {
    message: "Answers must use each playable tile and no decoys",
  })
);

export const Puzzle = RoundPuzzle.check(
  Schema.makeFilter(
    ({ level, tiles }) =>
      Option.exists(
        difficulty(level),
        (rule) => rule.hidden === Arr.countBy(tiles, Struct.get("hidden"))
      ),
    { message: "A fresh rack requires the full set of hidden tiles" }
  )
);

export type PuzzleData = typeof Puzzle.Type;

export const make = (
  level: number,
  rack: string,
  decoys: string,
  hidden: readonly number[],
  words: string
) => {
  const rule = Option.getOrUndefined(difficulty(level));

  return Puzzle.make({
    level,
    seconds: rule?.seconds ?? 0,
    percent: rule?.percent ?? 0,
    tiles: pipe(
      rack,
      Arr.fromIterable,
      Arr.map((face, i) => ({
        face,
        decoy: Str.includes(decoys, face),
        hidden: Arr.contains(hidden, i),
      }))
    ),
    answers: pipe(
      words,
      Str.trim,
      Str.toUpperCase,
      Str.split(/\s+/u),
      Arr.sortWith(Str.length, Order.Number)
    ),
  });
};

export const reveal = (tiles: readonly PieceData[], used?: readonly number[]) =>
  pipe(
    tiles,
    Arr.map((tile, i) =>
      tile.hidden && (!used || Arr.contains(used, i))
        ? { ...tile, hidden: false }
        : tile
    )
  );

export const project = (tiles: readonly PieceData[], finished: boolean) =>
  pipe(
    tiles,
    Arr.map(({ face, hidden, decoy }, id) => ({
      id,
      face: hidden && !finished ? "?" : face,
      value: hidden && !finished ? null : points(face),
      decoy: finished && decoy,
    }))
  );
