import { Command } from "@word-rally/core/protocol";
import type { CommandData, SnapshotData } from "@word-rally/core/protocol";
import { Array as Arr, Boolean as Bool, Clock, Equal, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Subscription, UiStruct } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { Button } from "effect/ui/kit";

import { home } from "#home/home";
import { display } from "#host/board";
import { Field, phone } from "#player/controller";
import { shuffle, tap, typeWord, word } from "#player/draft";
import type { DraftData } from "#player/draft";
import {
  Model,
  Msg,
  Props,
  canAct,
  canSubmit,
  counting,
  host,
  initial,
  join,
  normalizeCode,
  playing,
  receive,
  settleCommand,
  warmEntry,
  warmTheme,
} from "#room/model";
import { Frames, Send } from "#room/session";
import { settings } from "#theme/picker";
import { preloadHead, warmSubscriptions } from "#theme/preload";
import { scene, stage } from "#theme/scene";
import { hasStory } from "#theme/styles";
import { themeSubscription } from "#theme/surface";

const tick = Subscription.make(
  "clock",
  Stream.tick("200 millis").pipe(
    Stream.mapEffect(() => Clock.currentTimeMillis),
    Stream.map((time) => Msg.Tick({ time }))
  )
);

const App = Html.component({
  name: "WordRally",
  model: Model,
  message: Msg,
  props: Props,
  queries: {
    room: {
      query: Frames,
      args: ({ model }) => model.entry ?? undefined,
      onChange: (result): typeof Msg.Type | undefined => {
        if (!AsyncResult.isSuccess(result)) {
          return undefined;
        }

        return result.waiting
          ? Msg.Reconnecting()
          : Msg.Received({ signal: result.value });
      },
    },
  },
});

const clearDraft = UiStruct.evolve<DraftData>({ picked: [], picker: null });
const connectionLost = "Connection lost. Try again.";

const fields = (tab: string, sequence: number, board: SnapshotData) => ({
  id: `${tab}.${sequence}`,
  campaign: board.campaign,
  round: board.round,
});

const send = (make: (data: ReturnType<typeof fields>) => CommandData) =>
  App.update(($) => {
    const { board } = $.model;

    if (!board || !canAct($.model)) {
      return $.model;
    }

    const sequence = $.model.sequence + 1;
    const action = make(fields($.props.tab, sequence, board));

    return $.evolve({ sequence, controlId: action.id, feedback: "" }).run(
      Send.make({ action })
    );
  });

const changeTheme = App.update("SetTheme", ($, msg) => {
  const { player, board } = $.model;
  const { theme, themes } = msg;

  if (player !== null || !board || (themes && !themes.includes(theme))) {
    return $.model;
  }

  const pool = themes && themes.length > 1 ? themes : undefined;

  if (
    (board.theme ?? "classic") === theme &&
    Equal.equals(board.themes, pool)
  ) {
    return $.model;
  }

  return send(({ id, campaign }) => {
    const choice = { id, campaign, theme };

    return Command.cases.SetTheme.make(
      pool ? { ...choice, themes: pool } : choice
    );
  })($, msg);
});

const focusGuess = HtmlCommand.focus(Field, () => Msg.Focused(), {
  preventScroll: true,
});

const submit = App.update("SubmitGuess", ($) => {
  const { board, draft } = $.model;
  const value = word(draft);

  if (!board || !canSubmit($.model, board, value)) {
    return $.model;
  }

  const sequence = $.model.sequence + 1;

  const action = Command.cases.SubmitGuess.make({
    ...fields($.props.tab, sequence, board),
    word: value,
  });

  return $.evolve({
    sequence,
    pending: Arr.append({ id: action.id, word: action.word }),
    draft: clearDraft,
  })
    .run(Send.make({ action }))
    .run(focusGuess);
});

export const Game = App.make({
  init: ($) => initial($.props),
  head: ({ model }) => preloadHead(model),
  subscriptions: ({ model }) => [
    themeSubscription(model.board?.theme),
    ...warmSubscriptions(model),
    model.board &&
      (playing(model.board.phase) || counting(model.board.phase)) &&
      tick,
  ],
  update: {
    Code: ($, { value }) =>
      $.evolve({ code: normalizeCode(value), feedback: "" }),
    Name: ($, { value }) => $.evolve({ name: value, feedback: "" }),
    Host: ($) => host($.model),
    Join: ($) => join($.model),
    Help: ($) => $.evolve({ help: Bool.not }),
    Settings: ($, { open }) =>
      $.evolve({
        settings: open && $.model.player === null && $.model.board !== null,
      }),
    SetTheme: changeTheme,
    WarmEntry: ($, { intent }) => {
      const next = warmEntry($.model.warmEntry, intent);

      return next === $.model.warmEntry
        ? $.model
        : $.evolve({ warmEntry: next });
    },
    WarmSettings: ($) =>
      $.model.warmSettings || $.model.player !== null || $.model.board === null
        ? $.model
        : $.evolve({ warmSettings: true }),
    WarmTheme: ($, { theme }) => {
      const next = warmTheme($.model.warmedThemes, theme);

      return next === $.model.warmedThemes
        ? $.model
        : $.evolve({ warmedThemes: next });
    },
    Back: ($) => $.evolve({ joining: false, feedback: "", code: "" }),
    Received: ($, { signal }) => receive($.model, signal),
    Reconnecting: ($) =>
      $.evolve({
        online: false,
        controlId: null,
        pending: [],
        feedback: "Reconnecting…",
      }),
    Tick: ($, { time }) => $.evolve({ time }),
    StartCampaign: send((data) => Command.cases.StartCampaign.make(data)),
    PlayAgain: send((data) => Command.cases.PlayAgain.make(data)),
    NextLevel: send((data) => Command.cases.NextLevel.make(data)),
    Leave: send((data) => Command.cases.Leave.make(data)),
    SubmitGuess: submit,
    Focused: ($) => $.model,
    Sent: ($, { id, ok, reason }) =>
      ok ? $.model : settleCommand($.model, id, () => reason ?? connectionLost),
    Typed: ($, { value }) =>
      $.evolve({
        draft: (draft) => typeWord($.model.board?.tiles ?? [], draft, value),
      }),
    Tap: ($, { id, face }) => {
      const tile = $.model.board?.tiles[id];
      const picking = tile?.value === null && $.model.draft.picker === id;

      if (tile?.decoy === true || (tile?.face !== face && !picking)) {
        return $.model;
      }

      const draft = tap($.model.draft, id, face);
      const next = $.evolve({ draft });

      return picking && draft.picker === null ? next.run(focusGuess) : next;
    },
    Undo: ($) =>
      $.evolve({ draft: UiStruct.evolve({ picked: Arr.dropRight(1) }) }),
    Clear: ($) => $.evolve({ draft: clearDraft }),
    Shuffle: ($) => $.evolve({ draft: shuffle }),
    Dismiss: ($) => $.evolve({ draft: UiStruct.evolve({ picker: null }) }),
  },
  view: (h, s) => {
    if (!s.entry) {
      return home(h, s, Msg);
    }

    if (!s.board) {
      return h.main.class("home").children(h.h2(s.feedback || "Connecting…"));
    }

    const current = s.board.theme ?? "classic";
    const frame = scene(s.board);

    const leave = Button(h, {
      props: { disabled: !canAct(s) },
      onPress: Msg.Leave(),
    })
      .class("link")
      .children("Leave");

    return h.div
      .class(s.player === null ? "room" : "room small")
      .attrs({
        "data-theme": current,
        "data-scene": String(frame.beat),
        "data-found": String(
          Arr.countBy(s.board.slots, (slot) => slot.finder !== null)
        ),
        "data-total": String(s.board.slots.length),
      })
      .style({
        "--charge": String(frame.charge),
        "--story": String(frame.story),
        "--score": String(s.board.score),
      })
      .children(
        h.header(
          h.b("Word Rally!"),
          h.span(s.online ? s.code : "Reconnecting…"),
          s.player === null
            ? h.div.class("room-actions").children(
                Button(h, { onPress: Msg.Settings({ open: true }) })
                  .class("link settings")
                  .attr("aria-haspopup", "dialog")
                  .on("pointerenter", Msg.WarmSettings())
                  .on("focus", Msg.WarmSettings())
                  .children("Settings"),
                leave
              )
            : leave
        ),
        s.feedback && s.online && (s.player === null || !playing(s.board.phase))
          ? h.p.class("warning").attr("role", "status").children(s.feedback)
          : null,
        h.div.class("sr").attr("aria-live", "polite").children(s.announcement),
        s.player === null
          ? display(h, s, s.board, h.props.origin)
          : phone(h, s, s.board),
        hasStory(current) ? h.lazy(stage) : null,
        s.settings && s.player === null
          ? h.lazy(settings, current, s.board.themes ?? [current], !canAct(s))
          : null
      );
  },
});
