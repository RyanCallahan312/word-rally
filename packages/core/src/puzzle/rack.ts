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
  extras: Schema.optionalKey(Schema.UniqueArray(Answer)),
  ...Struct.pick(Difficulty.fields, ["seconds", "percent"]),
});

export const matchTiles = (tiles: readonly PieceData[], word: string) => {
  const used: number[] = [];
  const taken = new Uint8Array(tiles.length);

  for (const letter of word) {
    let picked = -1;

    for (let j = 0; j < tiles.length; j += 1) {
      const tile = tiles[j];

      if (tile && !taken[j] && tile.face === letter) {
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

const letterCode = (letter: string, index = 0) =>
  (letter.codePointAt(index) ?? 0) - 65;

const tallyRack = (tiles: readonly PieceData[]) => {
  const playable = new Uint8Array(26);
  const decoys = new Uint8Array(26);

  for (const tile of tiles) {
    const code = letterCode(tile.face);

    if (code < 0 || code >= 26 || (tile.decoy && tile.hidden)) {
      return Option.none<{
        readonly playable: Uint8Array;
        readonly decoys: Uint8Array;
      }>();
    }

    if (tile.decoy) {
      decoys[code] = 1;
    } else {
      playable[code] = (playable[code] ?? 0) + 1;
    }
  }

  // Invariant: A decoy letter cannot also be a playable tile since answers never use decoys.
  for (let c = 0; c < 26; c += 1) {
    if (decoys[c] && playable[c]) {
      return Option.none();
    }
  }

  return Option.some({ playable, decoys });
};

const tallyAnswer = (
  word: string,
  playable: Uint8Array,
  decoys: Uint8Array,
  wordCounts: Uint8Array,
  maxUsed: Uint8Array
) => {
  wordCounts.fill(0);

  for (let i = 0; i < word.length; i += 1) {
    const code = letterCode(word, i);

    if (code < 0 || code >= 26 || decoys[code]) {
      return false;
    }

    const next = (wordCounts[code] ?? 0) + 1;

    if (next > (playable[code] ?? 0)) {
      return false;
    }

    wordCounts[code] = next;

    if (next > (maxUsed[code] ?? 0)) {
      maxUsed[code] = next;
    }
  }

  return true;
};

const coversRack = ({ tiles, answers, extras }: typeof Board.Type) => {
  const rack = tallyRack(tiles);

  if (Option.isNone(rack)) {
    return false;
  }

  const { playable, decoys } = rack.value;
  const maxUsed = new Uint8Array(26);
  const wordCounts = new Uint8Array(26);

  for (const word of answers) {
    if (!tallyAnswer(word, playable, decoys, wordCounts, maxUsed)) {
      return false;
    }
  }

  for (let c = 0; c < 26; c += 1) {
    if (maxUsed[c] !== playable[c]) {
      return false;
    }
  }

  if (extras) {
    const boardWords = new Set(answers);
    const extraUsed = new Uint8Array(26);

    for (const word of extras) {
      if (
        boardWords.has(word) ||
        !tallyAnswer(word, playable, decoys, wordCounts, extraUsed)
      ) {
        return false;
      }
    }
  }

  return true;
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
  const extraText = extras ? Str.trim(extras) : "";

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
