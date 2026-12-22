import { Machine } from "@typeonce/effect-machine";
import {
  Array as Arr,
  DateTime,
  Effect,
  Function as Fn,
  Option,
  Record,
  Schema,
  SchemaTransformation,
  Struct,
  pipe,
} from "effect";
import type { Predicate, Types } from "effect";

import { Campaign, Events } from "#game/lifecycle";
import {
  Round,
  Standings,
  allFound,
  award,
  canAdvance,
  credit,
  identity,
  nextWake,
  reset,
  round,
  standings as currentStandings,
  validBoard,
  validCredit,
  validThemes,
} from "#game/round";
import { Command, Receipt, Snapshot, Theme } from "#protocol/wire";
import type { CommandData, PlayerData } from "#protocol/wire";
import { Puzzle, project } from "#puzzle/rack";
import type { PuzzleData } from "#puzzle/rack";
import { points } from "#scoring/points";

// Compat: v1 saved rooms used every theme from 01 through 80. Only stored
// IDs may fall back to Classic. Commands and snapshots use Theme directly.
const savedTheme = Schema.Union([
  Theme,
  Schema.String.check(Schema.isPattern(/^(?:0[1-9]|[1-7]\d|80)$/u)),
]).pipe(
  Schema.decodeTo(
    Theme,
    SchemaTransformation.transform({
      decode: (id) => (Schema.is(Theme)(id) ? id : "classic"),
      encode: Fn.identity,
    })
  )
);

const standings = {
  ...currentStandings,
  theme: Schema.optionalKey(savedTheme),
  themes: Schema.optionalKey(Schema.NonEmptyArray(savedTheme)),
  themeQueue: Schema.optionalKey(Schema.Array(savedTheme)),
};

// Compat: Retiring several IDs may merge distinct entries into Classic, even mid-bag.
type SavedStandings = Schema.Struct.Type<typeof standings>;

const normalizeThemes = <A extends SavedStandings>(game: A): A => {
  const restored: Types.Mutable<A> = { ...game };
  delete restored.themes;
  delete restored.themeQueue;

  if (game.themes) {
    const pool = Arr.dedupe(game.themes);

    const theme =
      game.theme && pool.includes(game.theme) ? game.theme : pool[0];

    restored.theme = theme;

    if (pool.length > 1) {
      restored.themes = pool;
    }

    const queue = Arr.dedupe(game.themeQueue ?? []).filter(
      (id) => id !== theme && pool.includes(id)
    );

    if (queue.length) {
      restored.themeQueue = queue;
    }
  }

  return restored;
};

const restoreThemes = <
  S extends Schema.Top & { readonly Type: SavedStandings },
>(
  schema: S
) =>
  schema
    .pipe(
      Schema.decode(
        SchemaTransformation.transform({
          decode: (game: S["Type"]) =>
            game.themes || game.themeQueue ? normalizeThemes(game) : game,
          encode: Fn.identity,
        })
      )
    )
    .check(validThemes);

const phase = <P extends string>(name: P) =>
  Schema.Struct({ phase: Schema.tag(name), ...standings, ...round }).check(
    validBoard,
    validCredit
  );

export const GameState = Schema.Union([
  Schema.Struct({ phase: Schema.tag("Lobby"), ...standings })
    .check(
      Schema.makeFilter(
        ({ total, players }) =>
          total === 0 &&
          pipe(
            players,
            Arr.every((p) => p.points === 0 && p.finds === 0)
          )
      )
    )
    .pipe(restoreThemes),
  phase("Countdown")
    .check(
      Schema.makeFilter(
        ({ finds, puzzle, revealed }) =>
          revealed !== true &&
          Arr.isReadonlyArrayEmpty(finds) &&
          Schema.is(Puzzle)(puzzle)
      )
    )
    .pipe(restoreThemes),
  phase("Playing")
    .check(Schema.makeFilter(({ finds, puzzle }) => !allFound(puzzle, finds)))
    .pipe(restoreThemes),
  phase("Results").check(Schema.makeFilter(canAdvance)).pipe(restoreThemes),
  phase("Final")
    .check(Schema.makeFilter((game) => !canAdvance(game)))
    .pipe(restoreThemes),
  Schema.Struct({ phase: Schema.tag("Expired"), ...standings })
    .check(
      Schema.makeFilter(
        ({ total, players }) => total === 0 && Arr.isReadonlyArrayEmpty(players)
      )
    )
    .pipe(restoreThemes),
]).pipe(Schema.toTaggedUnion("phase"));

export type State = typeof GameState.Type;

const inRound = GameState.isAnyOf(["Countdown", "Playing", "Results", "Final"]);
const finishedRound = GameState.isAnyOf(["Results", "Final"]);

type Active = Predicate.Refinement.Out<typeof inRound>;

export const DecisionSchema = Schema.Struct({ state: GameState, ...credit });

export type Decision = typeof DecisionSchema.Type;

export const lobby = (
  campaign: string,
  players: readonly PlayerData[] = []
): State => GameState.cases.Lobby.make(reset(campaign, players));

export const roundId = (game: Active) => identity(game.campaign, game.puzzle);

export const deadline = GameState.matchOrElse(
  {
    Countdown: (game) => game.start,
    Playing: nextWake,
  },
  Fn.constUndefined
);

// Compat: GameRoom stores the flat, phase-tagged room. No machine internals cross that boundary.
type Position = Machine.Snapshot<typeof Campaign>;

const position = (game: State): Position => ({
  path: "",
  value: Standings.make(game),
  state: inRound(game)
    ? { path: game.phase, value: Round.make(game) }
    : { path: game.phase, value: undefined },
});

const stored = ({ value, state }: Position): State => {
  const shared = Struct.pick(value, Struct.keys(standings));

  return state.value === undefined
    ? { ...shared, phase: state.path }
    : {
        ...shared,
        phase: state.path,
        ...Struct.pick(state.value, Struct.keys(round)),
      };
};

const plan = (
  game: State,
  event: Machine.Machine.EventInput<Machine.EventOf<typeof Events>>
) =>
  Machine.plan(Campaign, position(game), event).pipe(
    Effect.map(({ next, emittedEvents }): Decision => {
      const [reply] = emittedEvents;

      const reward = reply
        ? Struct.pick(reply, Struct.keys(credit))
        : award("Round closed");

      return {
        ...reward,
        state: stored(next),
      };
    })
  );

export type PlanningError = Effect.Error<ReturnType<typeof plan>>;

export const expire = (game: State): Effect.Effect<State, PlanningError> =>
  plan(game, Events.Expire()).pipe(Effect.map(Struct.get("state")));

export const advance = (
  game: State,
  now: DateTime.Utc
): Effect.Effect<State, PlanningError> => {
  const due = deadline(game);
  const time = DateTime.toEpochMillis(now);

  return due === undefined || time < due
    ? Effect.succeed(game)
    : plan(game, Events.Wake({ now })).pipe(Effect.map(Struct.get("state")));
};

export const decide = Effect.fnUntraced(function* decide(
  game: State,
  player: string | null,
  command: CommandData,
  now: DateTime.Utc,
  deck: readonly PuzzleData[] = [],
  nextCampaign?: string
) {
  const current = yield* advance(game, now);

  const denied = (outcome: "Wrong role" | "Round closed"): Decision => ({
    state: current,
    ...award(outcome),
  });

  if (
    current.campaign !== command.campaign ||
    GameState.isAnyOf(["Expired"])(current)
  ) {
    return denied("Round closed");
  }

  if (player !== null && !Command.isAnyOf(["Leave", "SubmitGuess"])(command)) {
    return denied("Wrong role");
  }

  return yield* Command.match(command, {
    SetTheme: (choice) =>
      plan(current, Events.SetTheme(Struct.pick(choice, ["theme", "themes"]))),
    Leave: () =>
      plan(
        current,
        player === null ? Events.Expire() : Events.Depart({ player })
      ),
    SubmitGuess: ({ round: requested, word }) => {
      if (player === null || player === "") {
        return Effect.succeed(denied("Wrong role"));
      }

      return plan(
        current,
        Events.SubmitGuess({ player, round: requested, word })
      );
    },
    StartCampaign: () => plan(current, Events.StartCampaign({ now, deck })),
    NextLevel: ({ round: requested }) =>
      plan(current, Events.NextLevel({ now, round: requested })),
    PlayAgain: () =>
      nextCampaign === undefined || nextCampaign === ""
        ? Effect.succeed(denied("Round closed"))
        : plan(current, Events.PlayAgain({ campaign: nextCampaign })),
  });
});

export const receipt = (
  id: string,
  revision: number,
  { outcome, finder, points: value }: Decision
) => Receipt.make({ id, revision, outcome, finder, points: value });

const slots = (game: Active, finished: boolean) => {
  const finders = Record.fromIterableWith(game.finds, ({ word, finder }) => [
    word,
    finder,
  ]);

  const boardWords = new Set(game.puzzle.answers);

  const main = pipe(
    game.puzzle.answers,
    Arr.map((word) => {
      const finder = Option.getOrNull(Record.get(finders, word));
      const shown = finished || finder !== null;

      return {
        finder,
        length: word.length,
        word: shown ? word : null,
        points: shown ? points(word) : 0,
      };
    })
  );

  const bonus = pipe(
    game.finds,
    Arr.filter(({ word }) => !boardWords.has(word)),
    Arr.map(({ word, finder }) => ({
      finder,
      length: word.length,
      word,
      points: points(word),
    }))
  );

  return Arr.appendAll(main, bonus);
};

export const snapshot = (game: State, revision: number, now: DateTime.Utc) => {
  const info = {
    revision,
    now: DateTime.toEpochMillis(now),
    ...Struct.pick(game, [
      "campaign",
      "phase",
      "players",
      "theme",
      "themes",
      "total",
    ]),
  };

  if (!inRound(game)) {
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

  const finished = finishedRound(game);

  return Snapshot.make({
    ...info,
    round: roundId(game),
    level: game.puzzle.level,
    start: game.start,
    end: game.end,
    tiles: hidden
      ? []
      : project(game.puzzle.tiles, finished, Boolean(game.revealed)),
    slots: hidden ? [] : slots(game, finished),
    score: game.score,
    target: hidden ? 0 : game.target,
    decoys: hidden ? 0 : Arr.countBy(game.puzzle.tiles, Struct.get("decoy")),
  });
};
