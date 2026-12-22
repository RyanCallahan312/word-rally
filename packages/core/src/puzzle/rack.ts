import {
  Array as Arr,
  Option,
  Order,
  Schema,
  String as Str,
  Struct,
  pipe,
} from "effect";

import { Letter } from "#protocol/wire";
import { points } from "#scoring/points";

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
      (rule.minSize <= rule.maxSize &&
        rule.minDecoys <= rule.maxDecoys &&
        rule.hidden <= rule.minSize - rule.maxDecoys) ||
      "Level bounds must be ordered and leave room for hidden tiles"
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
  extras: Schema.optionalKey(Schema.UniqueArray(Answer)),
  ...Struct.pick(Difficulty.fields, ["seconds", "percent"]),
});

export const matchTiles = (tiles: readonly PieceData[], word: string) => {
  const used: number[] = [];
  const taken = new Uint8Array(tiles.length);

  for (const letter of word) {
    let picked = -1;

    for (const [j, tile] of tiles.entries()) {
      if (taken[j] === 0 && tile.face === letter) {
        if (!tile.hidden) {
          picked = j;
          break;
        }

        if (picked === -1) {
          picked = j;
        }
      }
    }

    if (picked === -1) {
      return Option.none<readonly number[]>();
    }

    taken[picked] = 1;
    used.push(picked);
  }

  return Option.some<readonly number[]>(used);
};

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

const letterCode = (letter: string) => (letter.codePointAt(0) ?? 0) - 65;

// Invariant: Board has checked the A–Z alphabet before any count is indexed.
const tallyRack = (tiles: readonly PieceData[]) => {
  const playable = new Uint8Array(26);

  for (const tile of tiles) {
    if (!tile.decoy) {
      const code = letterCode(tile.face);
      playable[code] = (playable[code] ?? 0) + 1;
    }
  }

  return playable;
};

const coversRack = ({ tiles, answers, extras }: typeof Board.Type) => {
  const playable = tallyRack(tiles);

  if (
    tiles.some(
      (tile) =>
        tile.decoy &&
        (tile.hidden || (playable[letterCode(tile.face)] ?? 0) > 0)
    )
  ) {
    return false;
  }

  const wordCounts = new Uint8Array(26);
  const maxUsed = new Uint8Array(26);

  for (const word of answers) {
    wordCounts.fill(0);

    for (const letter of word) {
      const code = letterCode(letter);
      const next = (wordCounts[code] ?? 0) + 1;

      wordCounts[code] = next;
      maxUsed[code] = Math.max(maxUsed[code] ?? 0, next);
    }
  }

  // Invariant: Main answers alone must cover every copy, with no overdraw.
  if (playable.some((count, code) => count !== maxUsed[code])) {
    return false;
  }

  if (extras) {
    const boardWords = new Set(answers);

    for (const word of extras) {
      if (boardWords.has(word)) {
        return false;
      }

      wordCounts.fill(0);

      for (const letter of word) {
        const code = letterCode(letter);
        const next = (wordCounts[code] ?? 0) + 1;

        if (next > (playable[code] ?? 0)) {
          return false;
        }

        wordCounts[code] = next;
      }
    }
  }

  return true;
};

// Why: A restored rack can have fewer hidden tiles after a discovery or the automatic reveal.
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

const parseWords = (words: string) =>
  pipe(
    words,
    Str.trim,
    Str.toUpperCase,
    Str.split(/\s+/u),
    Arr.sortWith(Str.length, Order.Number)
  );

export const make = (
  level: number,
  rack: string,
  decoys: string,
  hidden: readonly number[],
  words: string,
  extras?: string
) => {
  const rule = Option.getOrUndefined(difficulty(level));
  const extraText = extras === undefined ? "" : Str.trim(extras);

  const base = {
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
    answers: parseWords(words),
  };

  return Puzzle.make(
    extraText ? { ...base, extras: parseWords(extraText) } : base
  );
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

export const project = (
  tiles: readonly PieceData[],
  finished: boolean,
  revealed = finished
) =>
  pipe(
    tiles,
    Arr.map(({ face, hidden, decoy }, id) => ({
      id,
      face: hidden && !finished ? "?" : face,
      value: hidden && !finished ? null : points(face),
      decoy: (finished || revealed) && decoy,
    }))
  );
