import {
  Code,
  Command,
  Nickname,
  Outcome,
  Phase,
  Snapshot,
  Theme,
  Tile,
} from "@starter/core/protocol";
import type { ReceiptData, SnapshotData } from "@starter/core/protocol";
import {
  Array as Arr,
  Duration,
  Number as Num,
  Option,
  Schema,
  String as Str,
  Struct,
  flow,
  pipe,
} from "effect";
import { UiSchema, UiStruct } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Draft, fresh } from "../player/draft.ts";
import { Collection } from "../theme/styles.ts";
import { Entry } from "./admission.ts";
import { Sent, Signal } from "./session.ts";

const Pending = Command.cases.SubmitGuess.mapFields(
  Struct.pick(["id", "word"])
);

const validGuess = Schema.is(Pending.fields.word.check(Schema.isMinLength(3)));

export const Model = Schema.Struct({
  code: Schema.String,
  name: Schema.String,
  joining: Schema.Boolean,
  entry: Schema.NullOr(Entry),
  sequence: Schema.Int,
  board: Schema.NullOr(Snapshot),
  player: Signal.cases.Board.fields.player,
  online: Schema.Boolean,
  draft: Draft,
  controlId: Schema.NullOr(Command.cases.Leave.fields.id),
  pending: Schema.Array(Pending),
  feedback: Schema.String,
  announcement: Schema.String,
  time: Schema.Int,
  offset: Schema.Int,
  help: Schema.Boolean,
  settings: Schema.Boolean,
  collection: Collection,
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
  joining: Str.isNonEmpty(code),
  sequence: 0,
  board: null,
  entry: restore ? Entry.cases.Restore.make({}) : null,
  player: null,
  draft: fresh(),
  controlId: null,
  pending: [],
  feedback: "",
  announcement: "",
  time: 0,
  offset: 0,
  online: false,
  help: false,
  settings: false,
  collection: "All",
});

export const Msg = UiSchema.TaggedEnum({
  Code: { value: Schema.String },
  Name: { value: Schema.String },
  Join: {},
  Back: {},
  Host: {},
  Help: {},
  Settings: { open: Schema.Boolean },
  FilterThemes: { collection: Collection },
  SetTheme: { theme: Theme },
  StartCampaign: {},
  NextLevel: {},
  PlayAgain: {},
  Leave: {},
  SubmitGuess: {},
  Tap: Struct.pick(Tile.fields, ["id", "face"]),
  Typed: { value: Schema.String },
  Undo: {},
  Clear: {},
  Shuffle: {},
  Dismiss: {},
  Tick: { time: Schema.Int },
  Received: { signal: Signal },
  Reconnecting: {},
  Sent: Struct.pick(Sent.cases.Sent.fields, ["id", "ok", "reason"]),
  Focused: {},
});

export type UI = Html.H<typeof Msg.Type>;

export const playing = Schema.is(Phase.pick(["Playing"]));
export const waiting = Schema.is(Phase.pick(["Lobby"]));
export const counting = Schema.is(Phase.pick(["Countdown"]));
export const final = Schema.is(Phase.pick(["Final"]));
export const finished = Schema.is(Phase.pick(["Final", "Results"]));

export const remaining = (state: State, board: SnapshotData) => {
  const deadline = counting(board.phase) ? board.start : board.end;
  const millis = Num.max(0, deadline - state.time - state.offset);

  return Math.ceil(Duration.toSeconds(millis));
};

export const canAct = (state: State) =>
  state.online && state.controlId === null;

export const canSubmit = (state: State, board: SnapshotData, value: string) =>
  canAct(state) &&
  state.player !== null &&
  playing(board.phase) &&
  remaining(state, board) > 0 &&
  validGuess(value);

export const normalizeCode = flow(Str.trim, Str.toUpperCase);

export const host = (state: State): State => {
  const index = state.sequence + 1;

  return UiStruct.evolve(state, {
    code: "",
    name: "",
    entry: Entry.cases.Host.make({ index }),
    sequence: index,
    feedback: "",
  });
};

export const join = (state: State) => {
  const code = normalizeCode(state.code);

  if (!Schema.is(Code)(code)) {
    return UiStruct.evolve(state, {
      feedback: "Enter the four letters on the display.",
    });
  }

  if (!state.joining) {
    return UiStruct.evolve(state, { code, joining: true, feedback: "" });
  }

  const name = Str.trim(state.name);

  if (!Schema.is(Nickname)(name)) {
    return UiStruct.evolve(state, {
      feedback: "Use 1–16 letters or numbers. Spaces, _ and - are fine inside.",
    });
  }

  const index = state.sequence + 1;

  return UiStruct.evolve(state, {
    code,
    name,
    entry: Entry.cases.Join.make({ code, name, index }),
    sequence: index,
    feedback: "",
  });
};

const announce = (previous: SnapshotData | null, board: SnapshotData) => {
  if (previous?.phase !== board.phase) {
    return board.phase;
  }

  const found = Arr.findFirst(
    board.slots,
    (slot, i) => slot.finder !== null && !previous.slots[i]?.finder
  ).pipe(
    Option.map(
      ({ finder, word, points }) =>
        `${finder} found ${word} for ${points} points.`
    )
  );

  const revealed = pipe(
    board.tiles,
    Arr.filter(
      (tile, i) => previous.tiles[i]?.value === null && tile.value !== null
    ),
    Arr.map(Struct.get("face")),
    Option.liftPredicate(Arr.isArrayNonEmpty),
    Option.map((faces) => `Revealed ${Arr.join(faces, ", ")}`)
  );

  return Arr.join(Arr.getSomes([found, revealed]), " ");
};

const accepted = Schema.is(Outcome.pick(["OK"]));

const feedback = (receipt: ReceiptData, submitted?: string) => {
  if (submitted === undefined) {
    return accepted(receipt.outcome) ? "" : receipt.outcome;
  }

  if (receipt.points) {
    return `${submitted}  +${receipt.points} pts`;
  }

  if (receipt.finder) {
    return `${submitted} · Found by ${receipt.finder}`;
  }

  return `${submitted} · ${receipt.outcome}`;
};

export const settleCommand = (
  state: State,
  id: string,
  message: (word?: string) => string
) => {
  if (state.controlId === id) {
    return UiStruct.evolve(state, { controlId: null, feedback: message() });
  }

  return Arr.findFirstWithIndex(state.pending, (guess) => guess.id === id).pipe(
    Option.match({
      onNone: () => state,
      onSome: ([guess, index]) =>
        UiStruct.evolve(state, {
          pending: Arr.remove(index),
          feedback: message(guess.word),
        }),
    })
  );
};

const keepDraft = (draft: State["draft"], board: SnapshotData) =>
  draft.picker !== null && board.tiles[draft.picker]?.value !== null
    ? UiStruct.evolve(draft, { picker: null })
    : draft;

export const receive = (state: State, signal: typeof Signal.Type): State =>
  Signal.match(signal, {
    Connecting: () => state,
    End: ({ reason }) =>
      UiStruct.evolve(state, {
        entry: null,
        settings: false,
        online: false,
        player: null,
        board: null,
        draft: fresh(),
        controlId: null,
        pending: [],
        feedback: reason,
        joining: Str.isNonEmpty(reason) && state.joining,
      }),
    Answer: ({ receipt }) =>
      settleCommand(state, receipt.id, (word) => feedback(receipt, word)),
    Board: ({ board, player, code, time }) => {
      if (state.board && board.revision < state.board.revision) {
        return state;
      }

      const samePhase =
        state.board?.round === board.round && state.board.phase === board.phase;

      const keep = samePhase && playing(board.phase);

      return UiStruct.evolve(state, {
        board,
        player,
        code,
        time,
        offset: board.now - time,
        online: true,
        draft: keep ? keepDraft(state.draft, board) : fresh(board.tiles),
        pending: keep ? state.pending : [],
        feedback: samePhase && state.online ? state.feedback : "",
        announcement: announce(state.board, board) || state.announcement,
      });
    },
  });
