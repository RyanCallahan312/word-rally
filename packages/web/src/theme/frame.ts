import { Schema } from "effect";

const ElementNode = Schema.declare<HTMLElement>((value): value is HTMLElement =>
  Schema.is(Schema.instanceOf(HTMLElement))(value)
);

export const Frame = Schema.Struct({
  t: Schema.Finite,
  tiles: Schema.Array(ElementNode),
  slots: Schema.Array(ElementNode),
  count: Schema.Finite,
  total: Schema.Finite,
  x: Schema.Finite,
  y: Schema.Finite,
  focus: Schema.Finite,
  hit: Schema.Finite,
  press: Schema.Finite,
  still: Schema.Boolean,
});

export type ThemeFrame = typeof Frame.Type;
