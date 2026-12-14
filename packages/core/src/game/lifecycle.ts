import { Machine } from "@typeonce/effect-machine";
import { Array as Arr, DateTime, Schema, Struct, pipe } from "effect";

import { Command, Nickname } from "../protocol/wire.ts";
import { reveal } from "../puzzle/rack.ts";
import {
  Round,
  Standings,
  award,
  begin,
  canAdvance,
  credit,
  discover,
  identity,
  nextWake,
  reset,
  round,
  standings,
} from "./round.ts";

const Root = Machine.state({
  schema: Standings,
  states: {
    Lobby: {},
    Countdown: Round,
    Playing: Round,
    Results: Round,
    Final: Round,
    Expired: { type: "final" },
  },
});

export const Events = Machine.events({
  SetTheme: { theme: Command.cases.SetTheme.fields.theme },
  StartCampaign: { now: Schema.DateTimeUtc, deck: round.deck },
  Wake: { now: Schema.DateTimeUtc },
  SubmitGuess: {
    player: Nickname,
    ...Struct.pick(Command.cases.SubmitGuess.fields, ["round", "word"]),
  },
  NextLevel: {
    now: Schema.DateTimeUtc,
    round: Command.cases.NextLevel.fields.round,
  },
  PlayAgain: { campaign: standings.campaign },
  Depart: { player: Nickname },
  Expire: {},
});

const Internal = Machine.internalEvents({ Finish: {}, Closed: {} });
const Reply = Machine.emittedEvents({ Credit: credit });

const online = (game: typeof Standings.Type, name: string) =>
  pipe(
    game.players,
    Arr.some((p) => p.name === name && p.online)
  );

export const Campaign = Machine.make({
  id: "Campaign",
  root: Root,
  input: Schema.Struct(
    Struct.pick(standings, ["campaign", "players", "theme"])
  ),
  events: Events,
  internalEvents: Internal,
  emittedEvents: Reply,
}).handle({
  root: ({ input }) => ({
    ...Struct.pick(input, ["theme"]),
    ...reset(input.campaign, input.players),
  }),
  initial: { target: "Lobby" },
  on: {
    SetTheme: {
      update: {
        root: ({ root, event }) => ({ ...root, theme: event.theme }),
      },
      commands: (_, enqueue) => enqueue.emit(Reply.Credit(award("OK"))),
    },
    SubmitGuess: {
      guard: ({ root, event }) => !online(root, event.player),
      stay: true,
      commands: (_, enqueue) => enqueue.emit(Reply.Credit(award("Wrong role"))),
    },
    Expire: {
      update: {
        root: ({ root }) => ({ ...root, ...reset(root.campaign, []) }),
      },
      commands: (_, enqueue) => {
        enqueue.emit(Reply.Credit(award("Left")));
        enqueue.raise(Internal.Closed());
      },
    },
    Closed: {
      target: "Expired",
    },
    Depart: {
      update: {
        root: ({ root, event }) => ({
          ...root,
          players: pipe(
            root.players,
            Arr.map((p) =>
              p.name === event.player ? { ...p, online: false } : p
            )
          ),
        }),
      },
      commands: (_, enqueue) => enqueue.emit(Reply.Credit(award("Left"))),
    },
  },
  states: {
    Lobby: {
      on: {
        StartCampaign: {
          branches: [
            { target: "Countdown" },
            { stay: true },
            { decline: true },
          ],
          resolve: ({ event, root, select }, enqueue) => {
            if (!pipe(root.players, Arr.some(Struct.get("online")))) {
              enqueue.emit(Reply.Credit(award("Wait for players")));

              return select.stay();
            }

            if (!Arr.isReadonlyArrayNonEmpty(event.deck)) {
              return select.decline();
            }

            enqueue.emit(Reply.Credit(award("OK")));

            return select.target("Countdown", {
              data: begin(event.now, event.deck),
            });
          },
        },
      },
    },
    Countdown: {
      on: {
        Wake: {
          guard: ({ event, state }) =>
            DateTime.toEpochMillis(event.now) >= state.start,
          target: "Playing",
          data: ({ state }) => state,
          // Why: A single delayed wake can cross the start, reveal and end deadlines.
          commands: ({ event }, enqueue) => enqueue.raise(event),
        },
      },
    },
    Playing: {
      on: {
        Wake: {
          branches: [{ decline: true }, { stay: true }, { update: "Playing" }],
          resolve: ({ state, event, select }, enqueue) => {
            const now = DateTime.toEpochMillis(event.now);

            if (now < nextWake(state)) {
              return select.decline();
            }

            if (now >= state.end) {
              enqueue.raise(Internal.Finish());

              return select.stay();
            }

            return select.update({
              Playing: {
                ...state,
                puzzle: { ...state.puzzle, tiles: reveal(state.puzzle.tiles) },
              },
            });
          },
        },
        SubmitGuess: {
          branches: [
            { decline: true },
            { stay: true },
            { target: "Playing", update: "root" },
          ],
          resolve: ({ event, state, root, select }, enqueue) => {
            if (
              !online(root, event.player) ||
              identity(root.campaign, state.puzzle) !== event.round
            ) {
              return select.decline();
            }

            const found = discover(root, state, event.player, event.word);
            enqueue.emit(Reply.Credit(found.credit));

            if (!found.board) {
              return select.stay();
            }

            if (found.board.finds.length === state.puzzle.answers.length) {
              enqueue.raise(Internal.Finish());
            }

            return select.target("Playing", {
              data: found.board,
              update: { root: found.standings },
            });
          },
        },
        Finish: {
          branches: [{ target: "Results" }, { target: "Final" }],
          resolve: ({ state, select }) =>
            canAdvance(state)
              ? select.target("Results", { data: state })
              : select.target("Final", { data: state }),
        },
      },
    },
    Results: {
      on: {
        NextLevel: {
          branches: [{ target: "Countdown" }, { decline: true }],
          resolve: ({ event, state, root, select }, enqueue) => {
            if (
              identity(root.campaign, state.puzzle) !== event.round ||
              !Arr.isReadonlyArrayNonEmpty(state.deck)
            ) {
              return select.decline();
            }

            enqueue.emit(Reply.Credit(award("OK")));

            return select.target("Countdown", {
              data: begin(event.now, state.deck),
            });
          },
        },
      },
    },
    Final: {
      on: {
        PlayAgain: {
          guard: ({ root, event }) => event.campaign !== root.campaign,
          initialize: ({ root, event }) => ({
            campaign: event.campaign,
            ...Struct.pick(root, ["players", "theme"]),
          }),
          commands: (_, enqueue) => enqueue.emit(Reply.Credit(award("OK"))),
        },
      },
    },
  },
});
