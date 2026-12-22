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
  Theme,
} from "#protocol/wire";
import type {
  PlayerData,
  OutcomeData,
  ThemeData,
  ThemePoolData,
} from "#protocol/wire";
import { Puzzle, RoundPuzzle, matchTiles, reveal } from "#puzzle/rack";
import type { PuzzleData } from "#puzzle/rack";
import { points, target } from "#scoring/points";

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
  themes: Snapshot.fields.themes,
  themeQueue: Schema.optionalKey(Schema.Array(Theme)),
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
  revealed: Schema.optionalKey(Schema.Boolean),
};

export const Standings = Schema.TaggedStruct("Standings", standings);
export const Round = Schema.TaggedStruct("Round", round);

// Invariant: A live bag can spend each selected ID once, including the active draw.
export const validThemes = Schema.makeFilter<
  Schema.Struct.Type<typeof standings>
>(
  ({ theme, themes, themeQueue = [] }) => {
    if (!themes) {
      return themeQueue.length === 0;
    }

    const remaining = new Set(themes);

    return (
      remaining.size === themes.length &&
      theme !== undefined &&
      remaining.delete(theme) &&
      themeQueue.every((id) => remaining.delete(id))
    );
  },
  {
    message:
      "The active and pending themes must be distinct members of the selection",
  }
);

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

export const allFound = (
  puzzle: Pick<PuzzleData, "answers">,
  finds: typeof Discoveries.Type
) => {
  const found = new Set(pipe(finds, Arr.map(Struct.get("word"))));

  return pipe(
    puzzle.answers,
    Arr.every((word) => found.has(word))
  );
};

const isAccepted = (
  puzzle: Pick<PuzzleData, "answers" | "extras">,
  word: string
) =>
  Arr.contains(puzzle.answers, word) ||
  (puzzle.extras !== undefined && Arr.contains(puzzle.extras, word));

export const validCredit = Schema.makeFilter<SavedRound>(
  ({ players, total, score, finds, puzzle }) => {
    const names = new Set(pipe(players, Arr.map(Struct.get("name"))));

    const accepted = new Set(
      puzzle.extras ? [...puzzle.answers, ...puzzle.extras] : puzzle.answers
    );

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
            accepted.has(word) &&
            names.has(finder) &&
            Option.isSome(matchTiles(visible, word))
        )
      ) &&
      pipe(players, Arr.every(includesDiscoveries(finds, puzzle.level)))
    );
  },
  { message: "Discoveries must agree with the puzzle and player scores" }
);

export const validBoard = Schema.makeFilter<SavedRound>(
  ({ puzzle, deck, target: goal, start, end, revealed }) =>
    pipe(
      deck,
      Arr.every((next) => next.level > puzzle.level)
    ) &&
    (revealed !== true ||
      !pipe(puzzle.tiles, Arr.some(Struct.get("hidden")))) &&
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

export const selectTheme = (
  root: typeof Standings.Type,
  {
    theme,
    themes,
  }: Pick<typeof Command.cases.SetTheme.Type, "theme" | "themes">
) => {
  const single = { ...Struct.omit(root, ["themes", "themeQueue"]), theme };

  return themes && themes.length > 1 ? { ...single, themes } : single;
};

// Why: A private unsigned word keeps FNV-1a and xorshift32 local to this plan.
const shuffled = (themes: ThemePoolData, seed: string, current: ThemeData) => {
  const word = new Uint32Array([0x81_1c_9d_c5]);
  const value = () => Atomics.load(word, 0);

  for (const byte of new TextEncoder().encode(seed)) {
    Atomics.xor(word, 0, byte);
    word[0] = Math.imul(value(), 0x01_00_01_93);
  }

  if (!value()) {
    word[0] = 1;
  }

  const bag: [ThemeData, ...ThemeData[]] = [...themes];

  const swap = (i: number, j: number) => {
    const item = Arr.getUnsafe(bag, i);
    bag[i] = Arr.getUnsafe(bag, j);
    bag[j] = item;
  };

  for (let i = bag.length - 1; i > 0; i -= 1) {
    Atomics.xor(word, 0, value() * 2 ** 13);
    Atomics.xor(word, 0, Math.floor(value() / 2 ** 17));
    Atomics.xor(word, 0, value() * 2 ** 5);
    swap(i, Math.floor((value() / 2 ** 32) * (i + 1)));
  }

  if (bag[0] === current) {
    swap(0, 1);
  }

  return bag;
};

export const drawTheme = (
  root: typeof Standings.Type,
  level: number,
  now: DateTime.Utc
) => {
  const { themes, themeQueue = [] } = root;

  if (!themes || themes.length < 2) {
    return root;
  }

  const current = root.theme ?? "classic";
  const seed = `${root.campaign}:${level}:${DateTime.toEpochMillis(now)}:${current}`;

  const [theme, ...rest] = Arr.isReadonlyArrayNonEmpty(themeQueue)
    ? themeQueue
    : shuffled(themes, seed, current);

  const next = { ...Struct.omit(root, ["themeQueue"]), theme };

  return rest.length ? { ...next, themeQueue: rest } : next;
};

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
  revealed,
}: Pick<typeof Round.Type, "puzzle" | "start" | "end" | "revealed">) =>
  revealed !== true &&
  pipe(
    puzzle.tiles,
    Arr.some((tile) => tile.hidden || tile.decoy)
  )
    ? start + Math.floor(((end - start) * 2) / 3)
    : end;

export const discover = (
  game: typeof Standings.Type,
  board: typeof Round.Type,
  player: string,
  input: string
) => {
  const word = pipe(input, Str.trim, Str.toUpperCase);
  const { puzzle } = board;

  const selected = isAccepted(puzzle, word)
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
