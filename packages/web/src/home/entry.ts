import { Code, Nickname } from "@word-rally/core/protocol";
import { Schema, String as Str, flow } from "effect";
import { UiSchema } from "effect/ui";

export const SeatKey = "word-rally.room.v1";

export const SavedSeat = Schema.fromJsonString(Schema.Struct({ code: Code }));

export const EntryIntent = Schema.Literals(["host", "join"]);

export const isHostIntent = Schema.is(EntryIntent.pick(["host"]));

export const HomeView = Schema.Struct({
  code: Schema.String,
  name: Schema.String,
  joining: Schema.Boolean,
  help: Schema.Boolean,
  feedback: Schema.String,
});

export const HomeInput = Schema.Struct({ value: Schema.String });
export const HomeWarm = Schema.Struct({ intent: EntryIntent });

export const HomeMsg = UiSchema.TaggedEnum({
  Code: HomeInput.fields,
  Name: HomeInput.fields,
  Join: {},
  Back: {},
  Host: {},
  Help: {},
  WarmEntry: HomeWarm.fields,
});

export const normalizeCode = flow(Str.trim, Str.toUpperCase);

export const warmEntry = (
  current: typeof EntryIntent.Type | null,
  next: typeof EntryIntent.Type
): typeof EntryIntent.Type =>
  current !== null && isHostIntent(current) ? "host" : next;

export const Launch = UiSchema.TaggedEnum({
  Host: {},
  Join: { code: Code, name: Nickname },
});

export const JoinCheck = UiSchema.TaggedEnum({
  Invalid: { feedback: Schema.String },
  NeedName: { code: Code },
  Ready: { code: Code, name: Nickname },
});

export const validateJoin = (
  state: Pick<typeof HomeView.Type, "code" | "name" | "joining">
) => {
  const code = normalizeCode(state.code);

  if (!Schema.is(Code)(code)) {
    return JoinCheck.Invalid({
      feedback: "Enter the four letters on the display.",
    });
  }

  if (!state.joining) {
    return JoinCheck.NeedName({ code });
  }

  const name = Str.trim(state.name);

  if (!Schema.is(Nickname)(name)) {
    return JoinCheck.Invalid({
      feedback: "Use 1–16 letters or numbers. Spaces, _ and - are fine inside.",
    });
  }

  return JoinCheck.Ready({ code, name });
};
