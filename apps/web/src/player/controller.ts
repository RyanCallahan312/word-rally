import type { SnapshotData, TileData } from "@word-rally/core/protocol";
import { Array as Arr, Match, Option, Order, Struct, pipe } from "effect";
import { Html, HtmlKeyboard } from "effect/ui/html";
import { Button, Input } from "effect/ui/kit";

import {
  clock,
  countdown,
  decoys,
  progress,
  resultTitle,
  roster,
} from "#host/board";
import { isPicked, word } from "#player/draft";
import { Msg, canSubmit, finished } from "#room/model";
import type { State, UI } from "#room/model";
import { prism } from "#theme/picker";
import { hasDepth } from "#theme/styles";

export const Field = Html.ref("guess", "input");

const alphabet = Arr.fromIterable("ABCDEFGHIJKLMNOPQRSTUVWXYZ");

const minWordLength = (b: SnapshotData) =>
  pipe(
    b.slots,
    Arr.map(Struct.get("length")),
    Arr.match({
      onEmpty: () => 3,
      onNonEmpty: Arr.min(Order.Number),
    })
  );

const picker = (h: UI, id: number) =>
  h.div.class("picker card").children(
    h.h2("Try a letter"),
    h.div.class("alphabet").children(
      pipe(
        alphabet,
        Arr.map((face) =>
          Button(h, { onPress: Msg.Tap({ id, face }) })
            .key(face)
            .children(face)
        )
      )
    ),
    Button(h, { onPress: Msg.Dismiss() }).class("link").children("Cancel")
  );

const tileLabel = (tile: TileData) => {
  if (tile.decoy) {
    return `${tile.face} · Decoy`;
  }

  return tile.value === null
    ? "Mystery letter"
    : `${tile.face} · ${tile.value} point${tile.value === 1 ? "" : "s"}`;
};

// Why: A word boundary lets assistive tools match the visible face and points to the button name.
const tileDetail = (tile: TileData) => {
  if (tile.decoy) {
    return " Decoy";
  }

  return tile.value === null ? "" : ` ${tile.value}`;
};

const tileButton = (h: UI, tile: TileData, disabled: boolean, depth: boolean) =>
  Button(h, {
    props: { disabled: disabled || tile.decoy },
    onPress: Msg.Tap({ id: tile.id, face: tile.face }),
  })
    .key(String(tile.id))
    .class(tile.decoy ? "tile decoy" : "tile")
    .attr("aria-label", tileLabel(tile))
    .children(tile.face, h.small(tileDetail(tile)), depth ? prism(h) : null);

const dismissPicker = HtmlKeyboard.shortcuts([
  { key: "Escape", message: Msg.Dismiss(), whileTyping: true },
]);

const controls = (h: UI, s: State, b: SnapshotData) => {
  const { draft } = s;
  const value = word(draft);

  const panel = h.section
    .class("phone card")
    .on("keydown", (event) =>
      draft.picker === null ? undefined : dismissPicker(event)
    );

  return panel.children(
    h.div
      .class("stats")
      .children(h.b(`Lv ${b.level}`), progress(h, b), clock(h, s, b)),
    h.div.class("rack").children(
      pipe(
        draft.order,
        Arr.map((id) => Arr.get(b.tiles, id)),
        Arr.getSomes,
        Arr.map((tile) =>
          h.lazy(
            tileButton,
            tile,
            isPicked(draft.picked, tile.id),
            hasDepth(b.theme)
          )
        )
      )
    ),
    h.form
      .class("compose")
      .on("submit", Msg.SubmitGuess())
      .children(
        Input(h, { props: { value }, onUpdate: Msg.Typed }).ref(Field).attrs({
          "aria-label": "Your guess",
          type: "text",
          placeholder: "Type or tap",
          autocapitalize: "characters",
          autocomplete: "off",
          autocorrect: "off",
          spellcheck: "false",
          enterkeyhint: "send",
        }),
        Button(h, {
          props: { type: "submit", disabled: !canSubmit(s, b, value) },
        })
          .class("primary")
          .children("Send")
      ),
    h.div
      .class("tools")
      .children(
        Button(h, { onPress: Msg.Undo() }).children("Undo"),
        Button(h, { onPress: Msg.Clear() }).children("Clear"),
        Button(h, { onPress: Msg.Shuffle() }).children("Shuffle")
      ),
    h.p
      .class("feedback")
      .attr("role", "status")
      .children(
        s.feedback || `${minWordLength(b)}+ letters · ${decoys(b.decoys)}`
      ),
    draft.picker === null ? null : h.lazy(picker, draft.picker)
  );
};

const controller = (h: UI, s: State, b: SnapshotData) => {
  const found = pipe(
    b.slots,
    Arr.filter((slot) => slot.finder === s.player),
    Arr.map((slot) => Option.fromNullOr(slot.word)),
    Arr.getSomes,
    Arr.join(" · ")
  );

  const points = Arr.findFirst(b.players, (p) => p.name === s.player).pipe(
    Option.map((player) => player.points),
    Option.getOrElse(() => 0)
  );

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
          h.b(`${s.player} · ${points} pts`),
          h.p(found || "Your finds will appear here.")
        )
    );
};

export const phone = Match.fn(
  (_h: UI, _s: State, b: SnapshotData) => b.phase
).pipe(
  Match.when("Lobby", (_, h, s, b) =>
    h.section
      .class("card ready")
      .children(
        h.h2(`You're in, ${s.player}!`),
        h.p("Look up at the shared screen. The host starts the round."),
        roster(h, b)
      )
  ),
  Match.when("Countdown", (_, h, s, b) => countdown(h, s, b)),
  Match.whenOr("Playing", "Results", "Final", (_, h, s, b) =>
    controller(h, s, b)
  ),
  Match.when("Expired", (_, h) => h.h2("Room closed")),
  Match.exhaustive
);
