import { Code, Connection, Receipt, Snapshot } from "@word-rally/core/protocol";
import { Schema } from "effect";
import { UiSchema } from "effect/ui";

export const Signal = UiSchema.TaggedEnum({
  Board: {
    board: Snapshot,
    code: Code,
    player: Connection.fields.player,
    time: Schema.Int,
  },
  Answer: { receipt: Receipt },
  Connecting: {},
  End: { reason: Schema.String },
});
