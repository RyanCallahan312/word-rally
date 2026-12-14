import { Array as Arr, Schema } from "effect";

export const Code = Schema.String.check(
  Schema.isPattern(/^(?!PING)[A-Z]{4}$/u)
).pipe(Schema.brand("Code"));

export const Nickname = Schema.String.check(
  Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,15}$/u)
);

export const Letter = Schema.String.check(Schema.isPattern(/^[A-Z]$/u));

const Identifier = Schema.NonEmptyString.check(Schema.isMaxLength(80));

// Why: A round appends a dot and a single level digit to the campaign identifier.
const RoundId = Schema.NonEmptyString.check(Schema.isMaxLength(82));
const Version = Schema.tag(1);

export const Admission = Schema.TaggedUnion({
  Create: {},
  Join: { name: Nickname },
  Resume: { credential: Identifier },
});

export type AdmissionData = typeof Admission.Type;

export const Failure = Schema.Literals([
  "Unknown room",
  "Room full",
  "Name taken",
  "Already playing",
  "Expired",
  "Try again",
  "Invalid input",
  "Unauthorized",
  "Room exists",
  "Too many attempts",
]);

export type FailureData = typeof Failure.Type;

export const Grant = Schema.Struct({
  code: Code,
  credential: Identifier,
  ticket: Identifier,
  player: Schema.NullOr(Nickname),
});

export type GrantData = typeof Grant.Type;

export const Connection = Schema.Struct({
  ...Grant.fields,
  url: Schema.NonEmptyString,
  protocols: Schema.Array(Schema.String),
});

export type ConnectionData = typeof Connection.Type;

export const AdmissionResponse = Schema.Union([Connection, Failure]);

export const Theme = Schema.Literals([
  "classic",
  "01",
  "02",
  "04",
  "05",
  "07",
  "14",
  "17",
  "18",
  "20",
  "22",
  "26",
  "27",
  "32",
  "33",
  "37",
  "40",
  "41",
  "49",
  "61",
  "62",
  "63",
  "64",
  "65",
]);

export type ThemeData = typeof Theme.Type;

export const ThemePool = Schema.NonEmptyArray(Theme).check(
  Schema.makeFilter((items) => Arr.dedupe(items).length === items.length, {
    message: "Selected themes must be unique",
  })
);

export type ThemePoolData = typeof ThemePool.Type;

const selection = {
  theme: Schema.optionalKey(Theme),
  themes: Schema.optionalKey(ThemePool),
};

const includesActive = Schema.makeFilter<Schema.Struct.Type<typeof selection>>(
  ({ theme, themes }) =>
    !themes || (theme !== undefined && Arr.contains(themes, theme)),
  { message: "Selected themes must include the active theme" }
);

const fields = {
  version: Version,
  id: Identifier,
  campaign: Identifier,
};

export const Command = Schema.Union([
  Schema.TaggedStruct("StartCampaign", fields),
  Schema.TaggedStruct("SetTheme", {
    ...fields,
    theme: Theme,
    themes: selection.themes,
  }).check(includesActive),
  Schema.TaggedStruct("NextLevel", { ...fields, round: RoundId }),
  Schema.TaggedStruct("PlayAgain", fields),
  Schema.TaggedStruct("SubmitGuess", {
    ...fields,
    round: RoundId,
    word: Schema.String.check(Schema.isMaxLength(24)),
  }),
  Schema.TaggedStruct("Leave", fields),
]).pipe(Schema.toTaggedUnion("_tag"));

export type CommandData = typeof Command.Type;

export const Admit = Schema.TaggedStruct("Admit", {
  version: Version,
  ticket: Identifier,
});

export const Outcome = Schema.Literals([
  "OK",
  "Scored",
  "Already found",
  "Outside puzzle",
  "Round closed",
  "Wrong role",
  "Wait for players",
  "Left",
  "Conflict",
  "Slow down",
]);

export type OutcomeData = typeof Outcome.Type;

export const Receipt = Schema.TaggedStruct("CommandResult", {
  version: Version,
  id: Identifier,
  revision: Schema.Int,
  outcome: Outcome,
  points: Schema.Int,
  finder: Schema.NullOr(Nickname),
});

export type ReceiptData = typeof Receipt.Type;

export const Player = Schema.Struct({
  name: Nickname,
  online: Schema.Boolean,
  points: Schema.Int,
  finds: Schema.Int,
});

export type PlayerData = typeof Player.Type;

export const Tile = Schema.Struct({
  id: Schema.Int,
  face: Schema.String,
  value: Schema.NullOr(Schema.Int),
  decoy: Schema.Boolean,
});

export type TileData = typeof Tile.Type;

const Slot = Schema.Struct({
  length: Schema.Int,
  word: Schema.NullOr(Schema.String),
  finder: Schema.NullOr(Nickname),
  points: Schema.Int,
});

export const Phase = Schema.Literals([
  "Lobby",
  "Countdown",
  "Playing",
  "Results",
  "Final",
  "Expired",
]);

export const Snapshot = Schema.TaggedStruct("RoomSnapshot", {
  version: Version,
  revision: Schema.Int,
  now: Schema.Int,
  campaign: Identifier,
  // Compat: v1 rooms and snapshots without a theme use classic.
  ...selection,
  round: RoundId,
  phase: Phase,
  level: Schema.Int,
  players: Schema.Array(Player),
  tiles: Schema.Array(Tile),
  slots: Schema.Array(Slot),
  start: Schema.Int,
  end: Schema.Int,
  decoys: Schema.Int,
  target: Schema.Int,
  score: Schema.Int,
  total: Schema.Int,
}).check(includesActive);

export type SnapshotData = typeof Snapshot.Type;

export const Message = Schema.Union([Snapshot, Receipt]).pipe(
  Schema.toTaggedUnion("_tag")
);

export type MessageData = typeof Message.Type;

export const messageJson = Schema.fromJsonString(Message);
export const commandJson = Schema.fromJsonString(Command);
export const admitJson = Schema.fromJsonString(Admit);
