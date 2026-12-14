import {
  Array as Arr,
  DateTime,
  Number as Num,
  Option,
  Schema,
  Struct,
  String as Str,
  pipe,
} from "effect";

import {
  Command,
  Nickname,
  Player,
  Receipt,
  Snapshot,
} from "../protocol/wire.ts";
import type { PlayerData, OutcomeData } from "../protocol/wire.ts";
import { Puzzle, RoundPuzzle, matchTiles, reveal } from "../puzzle/rack.ts";
import type { PuzzleData } from "../puzzle/rack.ts";
import { points, target } from "../scoring/points.ts";

const Discovery = Schema.Struct({
  word: RoundPuzzle.fields.answers.value,
  finder: Nickname,
});

const uniqueBy =
  <A>(key: (value: A) => string) =>
  (items: readonly A[]) =>
    pipe(items, Arr.map(key), Arr.dedupe).length === items.length;

const Roster = Schema.Array(Player).check(
  Schema.makeFilter(
    uniqueBy((player: PlayerData) => Str.toLowerCase(player.name)),
    {
      message: "Player names must be unique regardless of case",
    }
  )
);

const Deck = Schema.Array(Puzzle).check(
  Schema.makeFilter(
    (deck) =>
      pipe(
        deck,
        Arr.every((puzzle, i) => puzzle.level > (deck[i - 1]?.level ?? 0))
      ),
    { message: "Levels must be dealt in strictly increasing order" }
  )
);

const Discoveries = Schema.Array(Discovery).check(
  Schema.makeFilter(
    uniqueBy((find: typeof Discovery.Type) => find.word),
    {
      message: "Each word can be discovered only once",
    }
  )
);

export const standings = {
  campaign: Command.cases.StartCampaign.fields.campaign,
  theme: Snapshot.fields.theme,
  players: Roster,
  total: Schema.Int,
};

export const round = {
  deck: Deck,
  puzzle: RoundPuzzle,
  start: Schema.Int,
  end: Schema.Int,
  finds: Discoveries,
  score: Schema.Int,
  target: Schema.Int,
};

export const Standings = Schema.TaggedStruct("Standings", standings);
export const Round = Schema.TaggedStruct("Round", round);

export const canAdvance = ({
  score,
  target: goal,
  deck,
}: Pick<typeof Round.Type, "score" | "target" | "deck">) =>
  score >= goal && Arr.isReadonlyArrayNonEmpty(deck);

type SavedRound = Schema.Struct.Type<typeof standings & typeof round>;

const creditSum = (finds: typeof Discoveries.Type) =>
  pipe(
    finds,
    Arr.map(({ word }) => points(word)),
    Num.sumAll
  );

// Invariant: Totals include previous levels and departed players. Only the current discoveries are retained.
const includesDiscoveries =
  (finds: typeof Discoveries.Type, level: number) => (player: PlayerData) => {
    const earned = pipe(
      finds,
      Arr.filter(({ finder }) => finder === player.name)
    );

    const priorFinds = player.finds - earned.length;
    const priorPoints = player.points - creditSum(earned);

    // Invariant: Even the lowest scoring three-letter answer earns three points.
    return priorFinds === 0
      ? priorPoints === 0
      : level > 1 && priorFinds >= 1 && priorPoints >= 3 * priorFinds;
  };

export const validCredit = Schema.makeFilter<SavedRound>(
  ({ players, total, score, finds, puzzle }) => {
    const names = pipe(players, Arr.map(Struct.get("name")));

    const visible = pipe(
      puzzle.tiles,
      Arr.filter((tile) => !tile.hidden)
    );

    return (
      total === pipe(players, Arr.map(Struct.get("points")), Num.sumAll) &&
      score === creditSum(finds) &&
      pipe(
        finds,
        Arr.every(
          ({ word, finder }) =>
            Arr.contains(puzzle.answers, word) &&
            Arr.contains(names, finder) &&
            Option.isSome(matchTiles(visible, word))
        )
      ) &&
      pipe(players, Arr.every(includesDiscoveries(finds, puzzle.level)))
    );
  },
  { message: "Discoveries must agree with the puzzle and player scores" }
);

export const validBoard = Schema.makeFilter<SavedRound>(
  ({ puzzle, deck, target: goal, start, end }) =>
    pipe(
      deck,
      Arr.every((next) => next.level > puzzle.level)
    ) &&
    goal === target(puzzle.answers, puzzle.percent) &&
    end - start === puzzle.seconds * 1000,
  {
    message: "The saved board must match the dealt levels, target and duration",
  }
);

export const credit = Struct.pick(Receipt.fields, [
  "outcome",
  "finder",
  "points",
]);

export const reset = (campaign: string, players: readonly PlayerData[]) => ({
  campaign,
  players: pipe(
    players,
    Arr.map((player) => ({ ...player, points: 0, finds: 0 }))
  ),
  total: 0,
});

export const award = (
  outcome: OutcomeData,
  finder: string | null = null,
  value = 0
) => ({ outcome, finder, points: value });

export const begin = (
  now: DateTime.Utc,
  [puzzle, ...deck]: readonly [PuzzleData, ...PuzzleData[]]
) => {
  const start = DateTime.add(now, { seconds: 3 });

  return {
    start: DateTime.toEpochMillis(start),
    end: DateTime.toEpochMillis(
      DateTime.add(start, { seconds: puzzle.seconds })
    ),
    deck,
    puzzle,
    score: 0,
    finds: [],
    target: target(puzzle.answers, puzzle.percent),
  };
};

export const identity = (campaign: string, puzzle: PuzzleData) =>
  `${campaign}.${puzzle.level}`;

export const nextWake = ({
  puzzle,
  start,
  end,
}: Pick<typeof Round.Type, "puzzle" | "start" | "end">) =>
  pipe(puzzle.tiles, Arr.some(Struct.get("hidden"))) ? (start + end) / 2 : end;

export const discover = (
  game: typeof Standings.Type,
  board: typeof Round.Type,
  player: string,
  input: string
) => {
  const word = pipe(input, Str.trim, Str.toUpperCase);
  const { puzzle } = board;

  const selected = Arr.contains(puzzle.answers, word)
    ? matchTiles(puzzle.tiles, word)
    : Option.none();

  if (Option.isNone(selected)) {
    return { credit: award("Outside puzzle") };
  }

  const earlier = Arr.findFirst(
    board.finds,
    (discovery) => discovery.word === word
  );

  if (Option.isSome(earlier)) {
    return { credit: award("Already found", earlier.value.finder) };
  }

  const value = points(word);

  const finds = Arr.append(
    board.finds,
    Discovery.make({ finder: player, word })
  );

  return {
    credit: award("Scored", player, value),
    board: {
      ...board,
      finds,
      score: board.score + value,
      puzzle: { ...puzzle, tiles: reveal(puzzle.tiles, selected.value) },
    },
    standings: {
      ...game,
      total: game.total + value,
      players: pipe(
        game.players,
        Arr.map((p) =>
          p.name === player
            ? { ...p, points: p.points + value, finds: p.finds + 1 }
            : p
        )
      ),
    },
  };
};
