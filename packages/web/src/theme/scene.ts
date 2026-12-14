import type { SnapshotData } from "@word-rally/core/protocol";
import { Schema } from "effect";

import type { UI } from "../room/model.ts";

export const Scene = Schema.Struct({
  beat: Schema.Literals([0, 1, 2, 3, 4]),
  charge: Schema.Finite,
  story: Schema.Finite,
});

const beat = (ratio: number): typeof Scene.Type.beat => {
  if (ratio >= 1.5) {
    return 4;
  }

  if (ratio >= 1) {
    return 3;
  }

  if (ratio >= 0.5) {
    return 2;
  }

  return ratio > 0 ? 1 : 0;
};

// Invariant: the actor's current round is the whole timeline. A new seat,
// reconnect or theme switch must not rely on seeing any previous scores.
export const scene = ({
  score,
  target,
}: Pick<SnapshotData, "score" | "target">): typeof Scene.Type => {
  const ratio = target > 0 ? score / target : 0;

  return {
    beat: beat(ratio),
    charge: Math.min(1, ratio),
    story: Math.min(1, ratio / 1.5),
  };
};

export const stage = (h: UI) =>
  h.div
    .class("story-art")
    .attr("aria-hidden", "true")
    .children(h.i(), h.i(), h.i(), h.i(), h.i(), h.i());
