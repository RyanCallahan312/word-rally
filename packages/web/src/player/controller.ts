import type { SnapshotData } from "@starter/core/protocol";
import { Html } from "effect/ui/html";

import {
  clock,
  countdown,
  decoys,
  progress,
  resultTitle,
  roster,
} from "../host/board.ts";
import { Msg, counting, finished, remaining, waiting } from "../room/model.ts";
import type { State, UI } from "../room/model.ts";
import { word } from "./draft.ts";

export const Field = Html.ref("guess", "input");

const picker = (h: UI, id: number) =>
  h.div
    .class("picker card")
    .children(
      h.h2("Try a letter"),
      h.div
        .class("alphabet")
        .children(
          ...[..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((face) =>
            h.button.on("click", Msg.Tap({ id, face })).children(face)
          )
        ),
      h.button.class("link").on("click", Msg.Dismiss()).children("Cancel")
    );

const controls = (h: UI, s: State, b: SnapshotData) => {
  const { draft } = s;
  const value = word(draft);

  return h.section.class("phone card").children(
    h.div
      .class("stats")
      .children(h.b(`Lv ${b.level}`), progress(h, b), clock(h, s, b)),
    h.div.class("rack").children(
      ...draft.order.map((id) => {
        const tile = b.tiles[id];

        if (!tile) {
          return null;
        }

        return h.button
          .class("tile")
          .disabled(draft.picked.some((p) => p.id === id))
          .attr(
            "aria-label",
            tile.value === null
              ? "Mystery letter"
              : `${tile.face} · ${tile.value} point${tile.value === 1 ? "" : "s"}`
          )
          .on("click", Msg.Tap({ id, face: tile.face }))
          .children(tile.face, h.small(String(tile.value ?? "")));
      })
    ),
    h.form
      .class("compose")
      .on("submit", Msg.SubmitGuess())
      .children(
        h.input
          .ref(Field)
          .attrs({
            "aria-label": "Your guess",
            type: "text",
            placeholder: "Type or tap",
            autocapitalize: "characters",
            autocomplete: "off",
            autocorrect: "off",
            spellcheck: "false",
            enterkeyhint: "send",
          })
          .value(value)
          .on("input", ({ value: text }) => Msg.Typed({ value: text })),
        h.button
          .class("primary")
          .attr("type", "submit")
          .disabled(value.length < 3 || !s.online || !remaining(s, b))
          .children("Send")
      ),
    h.div
      .class("tools")
      .children(
        h.button.on("click", Msg.Undo()).children("Undo"),
        h.button.on("click", Msg.Clear()).children("Clear"),
        h.button.on("click", Msg.Shuffle()).children("Shuffle")
      ),
    h.p
      .class("feedback")
      .attr("role", "status")
      .children(s.feedback || `3+ letters · ${decoys(b.decoys)}`),
    draft.picker === null ? null : picker(h, draft.picker)
  );
};

export const phone = (h: UI, s: State, b: SnapshotData) => {
  if (waiting(b.phase)) {
    return h.section
      .class("card ready")
      .children(
        h.h2(`You're in, ${s.player}!`),
        h.p("Look up at the shared screen. The host starts the round."),
        roster(h, b)
      );
  }

  if (counting(b.phase)) {
    return countdown(h, s, b);
  }

  const found = b.slots.filter((slot) => slot.finder === s.player);
  const player = b.players.find((p) => p.name === s.player);

  return h.main
    .class("controller")
    .children(
      finished(b.phase)
        ? h.section
            .class("card")
            .children(
              h.h2(resultTitle(b)),
              h.p(`Team · ${b.score} / ${b.target} pts this round`),
              h.p("Waiting for the host…")
            )
        : controls(h, s, b),
      h.div
        .class("personal")
        .children(
          h.b(`${s.player} · ${player?.points ?? 0} pts`),
          h.p(
            found.map((slot) => slot.word).join(" · ") ||
              "Your finds will appear here."
          )
        )
    );
};
