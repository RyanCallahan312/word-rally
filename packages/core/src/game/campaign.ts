import { DateTime, Schema } from "effect";

import { Command, Player, Receipt, Snapshot } from "../protocol/wire.ts";
import type { CommandData, OutcomeData, PlayerData } from "../protocol/wire.ts";
import {
  Puzzle,
  RoundPuzzle,
  matchTiles,
  project,
  reveal,
} from "../puzzle/rack.ts";
import type { PuzzleData } from "../puzzle/rack.ts";
import { points, target } from "../scoring/points.ts";

const Discovery = Schema.Struct({ word: Schema.String, finder: Schema.String });

const common = {
  campaign: Schema.NonEmptyString,
  players: Schema.Array(Player),
  total: Schema.Int,
};

const round = {
  ...common,
  deck: Schema.Array(Puzzle),
  puzzle: RoundPuzzle,
  start: Schema.Int,
  end: Schema.Int,
  finds: Schema.Array(Discovery),
  score: Schema.Int,
  target: Schema.Int,
};

const phase = <P extends string>(name: P) =>
  Schema.Struct({ phase: Schema.Literal(name), ...round });

export const GameState = Schema.Union([
  Schema.Struct({ phase: Schema.Literal("Lobby"), ...common }),
  phase("Countdown"),
  phase("Playing"),
  phase("Results"),
  phase("Final"),
  Schema.Struct({ phase: Schema.Literal("Expired"), ...common }),
]).pipe(Schema.toTaggedUnion("phase"));

export type State = typeof GameState.Type;

type Active = Extract<State, Record<"puzzle", PuzzleData>>;

export const lobby = (
  campaign: string,
  players: readonly PlayerData[] = []
): State => ({
  phase: "Lobby",
  campaign,
  players: players.map((player) => ({ ...player, points: 0, finds: 0 })),
  total: 0,
});

export const expire = (game: State): State => ({
  phase: "Expired",
  campaign: game.campaign,
  players: [],
  total: 0,
});

export const roundId = (game: Active) =>
  `${game.campaign}.${game.puzzle.level}`;

const midpoint = (game: Active) => (game.start + game.end) / 2;

const finish = (game: Active): State => ({
  ...game,
  phase:
    game.score >= game.target && game.deck.length > 0 ? "Results" : "Final",
});

const waiting = (game: Active) => game.puzzle.tiles.some((tile) => tile.hidden);

export const deadline = (game: State) => {
  if (GameState.isAnyOf(["Countdown"])(game)) {
    return game.start;
  }

  if (GameState.isAnyOf(["Playing"])(game)) {
    return waiting(game) ? midpoint(game) : game.end;
  }
};

export const advance = (game: State, now: DateTime.Utc): State => {
  if (
    (!GameState.isAnyOf(["Countdown"])(game) &&
      !GameState.isAnyOf(["Playing"])(game)) ||
    DateTime.toEpochMillis(now) < game.start
  ) {
    return game;
  }

  if (DateTime.toEpochMillis(now) >= game.end) {
    return finish(game);
  }

  if (DateTime.toEpochMillis(now) >= midpoint(game) && waiting(game)) {
    return {
      ...game,
      phase: "Playing",
      puzzle: { ...game.puzzle, tiles: reveal(game.puzzle.tiles) },
    };
  }

  return GameState.isAnyOf(["Playing"])(game)
    ? game
    : { ...game, phase: "Playing" };
};

const result = (
  state: State,
  outcome: OutcomeData,
  finder: string | null = null,
  award = 0
) => ({ state, outcome, finder, points: award });

export type Decision = ReturnType<typeof result>;

const closed = (game: State) => result(game, "Round closed");

const begin = (
  game: State,
  now: DateTime.Utc,
  [puzzle, ...deck]: readonly PuzzleData[]
) => {
  if (!puzzle) {
    return closed(game);
  }

  const start = DateTime.toEpochMillis(now) + 3000;

  return result(
    {
      phase: "Countdown",
      campaign: game.campaign,
      players: game.players,
      total: game.total,
      start,
      end: start + puzzle.seconds * 1000,
      deck,
      puzzle,
      score: 0,
      finds: [],
      target: target(puzzle.answers, puzzle.percent),
    },
    "OK"
  );
};

const guess = (
  game: State,
  player: string | null,
  roundName: string,
  word: string
) => {
  if (!player || !game.players.some((p) => p.name === player && p.online)) {
    return result(game, "Wrong role");
  }

  if (!GameState.isAnyOf(["Playing"])(game) || roundId(game) !== roundName) {
    return closed(game);
  }

  const { puzzle } = game;

  if (!puzzle.answers.includes(word) || !matchTiles(puzzle.tiles, word)) {
    return result(game, "Outside puzzle");
  }

  const earlier = game.finds.find((discovery) => discovery.word === word);

  if (earlier) {
    return result(game, "Already found", earlier.finder);
  }

  const award = points(word);
  const finds = [...game.finds, { finder: player, word }];

  const updated = {
    ...game,
    finds,
    score: game.score + award,
    total: game.total + award,
    puzzle: { ...puzzle, tiles: reveal(puzzle.tiles, word) },
    players: game.players.map((p) =>
      p.name === player
        ? { ...p, points: p.points + award, finds: p.finds + 1 }
        : p
    ),
  };

  return result(
    finds.length === puzzle.answers.length ? finish(updated) : updated,
    "Scored",
    player,
    award
  );
};

export const decide = (
  game: State,
  player: string | null,
  command: CommandData,
  now: DateTime.Utc,
  deck: readonly PuzzleData[] = [],
  nextCampaign = ""
): Decision => {
  const current = advance(game, now);

  if (
    current.campaign !== command.campaign ||
    GameState.isAnyOf(["Expired"])(current)
  ) {
    return closed(current);
  }

  if (player !== null && !Command.isAnyOf(["Leave", "SubmitGuess"])(command)) {
    return result(current, "Wrong role");
  }

  return Command.match(command, {
    StartCampaign: () => {
      if (!GameState.isAnyOf(["Lobby"])(current)) {
        return closed(current);
      }

      return current.players.some((p) => p.online)
        ? begin(current, now, deck)
        : result(current, "Wait for players");
    },
    NextLevel: ({ round: requested }) =>
      GameState.isAnyOf(["Results"])(current) && roundId(current) === requested
        ? begin(current, now, current.deck)
        : closed(current),
    PlayAgain: () =>
      GameState.isAnyOf(["Final"])(current) && nextCampaign
        ? result(lobby(nextCampaign, current.players), "OK")
        : closed(current),
    Leave: () =>
      result(
        player === null
          ? expire(current)
          : {
              ...current,
              players: current.players.map((p) =>
                p.name === player ? { ...p, online: false } : p
              ),
            },
        "Left"
      ),
    SubmitGuess: ({ word, round: requested }) =>
      guess(current, player, requested, word.trim().toUpperCase()),
  });
};

export const receipt = (
  id: string,
  revision: number,
  { outcome, finder, points: award }: Decision
) => Receipt.make({ version: 1, id, revision, outcome, finder, points: award });

const slots = (game: Active, finished: boolean) =>
  game.puzzle.answers.map((word) => {
    const finder =
      game.finds.find((find) => find.word === word)?.finder ?? null;

    const shown = finished || finder !== null;

    return {
      finder,
      length: word.length,
      word: shown ? word : null,
      points: shown ? points(word) : 0,
    };
  });

export const snapshot = (game: State, revision: number, now: DateTime.Utc) => {
  const info = {
    version: 1 as const,
    revision,
    now: DateTime.toEpochMillis(now),
    campaign: game.campaign,
    phase: game.phase,
    players: game.players,
    total: game.total,
  };

  if (
    GameState.isAnyOf(["Lobby"])(game) ||
    GameState.isAnyOf(["Expired"])(game)
  ) {
    return Snapshot.make({
      ...info,
      round: game.campaign,
      level: 0,
      start: 0,
      end: 0,
      tiles: [],
      slots: [],
      score: 0,
      target: 0,
      decoys: 0,
    });
  }

  const hidden = GameState.isAnyOf(["Countdown"])(game);

  const finished =
    GameState.isAnyOf(["Results"])(game) || GameState.isAnyOf(["Final"])(game);

  return Snapshot.make({
    ...info,
    round: roundId(game),
    level: game.puzzle.level,
    start: game.start,
    end: game.end,
    tiles: hidden ? [] : project(game.puzzle.tiles, finished),
    slots: hidden ? [] : slots(game, finished),
    score: game.score,
    target: hidden ? 0 : game.target,
    decoys: hidden ? 0 : game.puzzle.tiles.filter((t) => t.decoy).length,
  });
};
