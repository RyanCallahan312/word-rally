import {
  Command,
  Outcome,
  Phase,
  Snapshot,
  Theme,
  ThemePool,
  Tile,
} from "@word-rally/core/protocol";
import type { ReceiptData, SnapshotData } from "@word-rally/core/protocol";
import {
  Array as Arr,
  Duration,
  Number as Num,
  Option,
  Schema,
  String as Str,
  Struct,
  pipe,
} from "effect";
import { UiSchema, UiStruct } from "effect/ui";
import type { Html } from "effect/ui/html";

import { EntryIntent, JoinCheck, validateJoin } from "#home/entry";
import { Draft, fresh } from "#player/draft";
import { Entry } from "#room/admission";
import { Sent, Signal } from "#room/session";

export { EntryIntent, normalizeCode, warmEntry } from "#home/entry";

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
  warmEntry: Schema.NullOr(EntryIntent),
  warmSettings: Schema.Boolean,
  warmedThemes: Schema.Array(Theme),
});

export type State = typeof Model.Type;

export const Props = Schema.Struct({
  origin: Schema.String,
  code: Schema.String,
  restore: Schema.Boolean,
  tab: Schema.String,
  entry: Schema.optional(Entry),
  name: Schema.optional(Schema.String),
});

export const initial = ({
  code,
  restore,
  entry,
  name,
}: typeof Props.Type): State => {
  const initialEntry = entry ?? (restore ? Entry.cases.Restore.make({}) : null);

  return {
    code,
    name: name ?? "",
    joining: Str.isNonEmpty(code),
    sequence: entry ? 1 : 0,
    board: null,
    entry: initialEntry,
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
    warmEntry: Str.isNonEmpty(code) ? "join" : null,
    warmSettings: false,
    warmedThemes: [],
  };
};

export const Msg = UiSchema.TaggedEnum({
  Code: { value: Schema.String },
  Name: { value: Schema.String },
  Join: {},
  Back: {},
  Host: {},
  Help: {},
  Settings: { open: Schema.Boolean },
  SetTheme: { theme: Theme, themes: Schema.optionalKey(ThemePool) },
  WarmEntry: { intent: EntryIntent },
  WarmSettings: {},
  WarmTheme: { theme: Theme },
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

export const join = (state: State) =>
  JoinCheck.match(validateJoin(state), {
    Invalid: ({ feedback }) => UiStruct.evolve(state, { feedback }),
    NeedName: ({ code }) =>
      UiStruct.evolve(state, { code, joining: true, feedback: "" }),
    Ready: ({ code, name }) => {
      const index = state.sequence + 1;

      return UiStruct.evolve(state, {
        code,
        name,
        entry: Entry.cases.Join.make({ code, name, index }),
        sequence: index,
        feedback: "",
      });
    },
  });

const announce = (previous: SnapshotData, board: SnapshotData) => {
  const found = Arr.findFirst(
    board.slots,
    (slot, i) =>
      slot.finder !== null && (previous.slots[i]?.finder ?? null) === null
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

  if (receipt.finder !== null) {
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
  UiStruct.evolve(draft, {
    picked: (picked) =>
      picked.filter(({ id }) => board.tiles[id]?.decoy !== true),
    picker:
      draft.picker !== null && board.tiles[draft.picker]?.value === null
        ? draft.picker
        : null,
  });

const isClassic = Schema.is(Theme.pick(["classic"]));

export const warmTheme = (
  current: readonly (typeof Theme.Type)[],
  theme: typeof Theme.Type
): readonly (typeof Theme.Type)[] =>
  isClassic(theme) || current.includes(theme)
    ? current
    : Arr.append(current, theme);

export const receive = (state: State, signal: typeof Signal.Type): State =>
  Signal.match(signal, {
    Connecting: () => state,
    End: ({ reason }) =>
      UiStruct.evolve(state, {
        entry: null,
        settings: false,
        warmSettings: false,
        warmedThemes: [],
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
        announcement: samePhase
          ? announce(state.board, board) || state.announcement
          : board.phase,
      });
    },
  });
