import { Code, Nickname, Phase, Snapshot } from "@starter/core/protocol";
import type { ReceiptData, SnapshotData } from "@starter/core/protocol";
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Draft, fresh } from "../player/draft.ts";
import { Entry, Signal } from "./session.ts";

export const Model = Schema.Struct({
  code: Schema.String,
  name: Schema.String,
  joining: Schema.Boolean,
  entry: Schema.NullOr(Entry),
  sequence: Schema.Int,
  board: Schema.NullOr(Snapshot),
  player: Schema.NullOr(Schema.String),
  online: Schema.Boolean,
  draft: Draft,
  pending: Schema.Array(
    Schema.Struct({ id: Schema.String, word: Schema.String })
  ),
  feedback: Schema.String,
  announcement: Schema.String,
  time: Schema.Int,
  offset: Schema.Int,
  help: Schema.Boolean,
});

export type State = typeof Model.Type;

export const Props = Schema.Struct({
  origin: Schema.String,
  code: Schema.String,
  restore: Schema.Boolean,
  tab: Schema.String,
});

export const initial = ({ code, restore }: typeof Props.Type): State => ({
  code,
  name: "",
  joining: !!code,
  sequence: 0,
  board: null,
  entry: restore ? { code, restore: true, name: "", index: 0 } : null,
  player: null,
  draft: fresh(),
  pending: [],
  feedback: "",
  announcement: "",
  time: 0,
  offset: 0,
  online: false,
  help: false,
});

export const Msg = UiSchema.TaggedEnum({
  Code: { value: Schema.String },
  Name: { value: Schema.String },
  Join: {},
  Back: {},
  Host: {},
  Help: {},
  StartCampaign: {},
  NextLevel: {},
  PlayAgain: {},
  Leave: {},
  SubmitGuess: {},
  Tap: { id: Schema.Int, face: Schema.String },
  Typed: { value: Schema.String },
  Undo: {},
  Clear: {},
  Shuffle: {},
  Dismiss: {},
  Tick: { time: Schema.Int },
  Received: { signal: Signal },
  Sent: { id: Schema.String, ok: Schema.Boolean },
  Focused: {},
});

export type UI = Html.H<typeof Msg.Type>;

export const playing = Schema.is(Phase.pick(["Playing"]));
export const waiting = Schema.is(Phase.pick(["Lobby"]));
export const counting = Schema.is(Phase.pick(["Countdown"]));
export const final = Schema.is(Phase.pick(["Final"]));
export const finished = Schema.is(Phase.pick(["Final", "Results"]));

export const remaining = (state: State, board: SnapshotData) =>
  Math.max(
    0,
    Math.ceil(
      ((counting(board.phase) ? board.start : board.end) -
        state.time -
        state.offset) /
        1000
    )
  );

export const enter = (state: State, host: boolean): State => {
  const code = host ? "" : state.code.trim().toUpperCase();
  const name = host ? "" : state.name.trim();

  if (!host && !Schema.is(Code)(code)) {
    return { ...state, feedback: "Enter the four letters on the display." };
  }

  if (!host && !state.joining) {
    return { ...state, code, joining: true, feedback: "" };
  }

  if (!host && !Schema.is(Nickname)(name)) {
    return {
      ...state,
      feedback: "Use 1–16 letters or numbers. Spaces, _ and - are fine inside.",
    };
  }

  const index = state.sequence + 1;

  return {
    ...state,
    code,
    name,
    entry: { code, name, index, restore: false },
    sequence: index,
    feedback: "",
  };
};

const announce = (previous: SnapshotData | null, board: SnapshotData) => {
  if (previous?.phase !== board.phase) {
    return board.phase;
  }

  const found = board.slots.find(
    (slot, i) => slot.finder && !previous.slots[i]?.finder
  );

  const reveals = board.tiles
    .filter(
      (tile, i) => previous.tiles[i]?.value === null && tile.value !== null
    )
    .map((tile) => tile.face);

  return [
    found
      ? `${found.finder} found ${found.word} for ${found.points} points.`
      : "",
    reveals.length ? `Revealed ${reveals.join(", ")}` : "",
  ]
    .join(" ")
    .trim();
};

const feedback = (receipt: ReceiptData, submitted: string) => {
  if (receipt.points) {
    return `${submitted}  +${receipt.points} pts`;
  }

  if (receipt.finder) {
    return `${submitted} · Found by ${receipt.finder}`;
  }

  return submitted ? `${submitted} · ${receipt.outcome}` : receipt.outcome;
};

export const receive = (state: State, signal: typeof Signal.Type): State =>
  Signal.match(signal, {
    Retry: () => ({
      ...state,
      online: false,
      pending: [],
      feedback: "Reconnecting…",
    }),
    End: ({ reason }) => ({
      ...state,
      entry: null,
      online: false,
      player: null,
      board: null,
      draft: fresh(),
      pending: [],
      feedback: reason,
      joining: !!reason && state.joining,
    }),
    Answer: ({ receipt }) => {
      const found = state.pending.find((p) => p.id === receipt.id);

      return found
        ? {
            ...state,
            pending: state.pending.filter((p) => p !== found),
            feedback: feedback(receipt, found.word),
          }
        : state;
    },
    Board: ({ board, player, code, time }) => {
      if (state.board && board.revision < state.board.revision) {
        return state;
      }

      const keep =
        playing(board.phase) &&
        state.board?.round === board.round &&
        playing(state.board.phase);

      return {
        ...state,
        board,
        player,
        code,
        time,
        offset: board.now - time,
        online: true,
        draft: keep ? state.draft : fresh(board.tiles),
        pending: keep ? state.pending : [],
        feedback: keep && state.online ? state.feedback : "",
        announcement: announce(state.board, board) || state.announcement,
      };
    },
  });
