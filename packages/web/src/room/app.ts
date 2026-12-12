import { Command } from "@starter/core/protocol";
import type { CommandData } from "@starter/core/protocol";
import { Clock, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Subscription } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";

import { home } from "../home/home.ts";
import { display } from "../host/board.ts";
import { Field, phone } from "../player/controller.ts";
import { shuffle, tap, typeWord, word } from "../player/draft.ts";
import {
  Model,
  Msg,
  Props,
  counting,
  enter,
  initial,
  playing,
  receive,
  remaining,
} from "./model.ts";
import { Frames, Send } from "./session.ts";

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
      onChange: (result) =>
        AsyncResult.isSuccess(result)
          ? Msg.Received({ signal: result.value })
          : undefined,
    },
  },
});

export const Game = App.make({
  init: ($) => initial($.props),
  subscriptions: ({ model }) => [
    !!model.board &&
      (playing(model.board.phase) || counting(model.board.phase)) &&
      tick,
  ],
  update: ($, event) => {
    const s = $.model;
    const { draft, board } = s;
    const sequence = s.sequence + 1;
    const id = `${$.props.tab}.${sequence}`;

    const fields = {
      id,
      version: 1 as const,
      campaign: board?.campaign ?? "",
      round: board?.round ?? "",
    };

    const send = (action: CommandData) => {
      if (!s.online || !board) {
        return s;
      }

      if (!Command.guards.SubmitGuess(action)) {
        return $.set({ ...s, sequence }).run(Send.make({ action }));
      }

      if (
        action.word.length < 3 ||
        !playing(board.phase) ||
        remaining(s, board) <= 0
      ) {
        return s;
      }

      return $.set({
        ...s,
        sequence,
        pending: [...s.pending, { id, word: action.word }],
        draft: { ...draft, picked: [], picker: null },
      })
        .run(Send.make({ action }))
        .run(
          HtmlCommand.focus(Field, () => Msg.Focused(), { preventScroll: true })
        );
    };

    return Msg.match(event, {
      Code: ({ value }) => ({
        ...s,
        code: value.toUpperCase().trim(),
        feedback: "",
      }),
      Name: ({ value }) => ({ ...s, name: value, feedback: "" }),
      Host: () => enter(s, true),
      Join: () => enter(s, false),
      Help: () => ({ ...s, help: !s.help }),
      Back: () => ({ ...s, joining: false, feedback: "", code: "" }),
      Received: ({ signal }) => receive(s, signal),
      Tick: ({ time }) => ({ ...s, time }),
      StartCampaign: () => send(Command.cases.StartCampaign.make(fields)),
      PlayAgain: () => send(Command.cases.PlayAgain.make(fields)),
      NextLevel: () => send(Command.cases.NextLevel.make(fields)),
      Leave: () => send(Command.cases.Leave.make(fields)),
      SubmitGuess: () =>
        send(Command.cases.SubmitGuess.make({ ...fields, word: word(draft) })),
      Focused: () => s,
      Sent: ({ ok, id: sent }) =>
        ok
          ? s
          : {
              ...s,
              pending: s.pending.filter((p) => p.id !== sent),
              feedback: "Connection lost. Try again.",
            },
      Typed: ({ value }) => ({
        ...s,
        draft: typeWord(board?.tiles ?? [], draft, value),
      }),
      Tap: ({ id: tile, face }) => ({ ...s, draft: tap(draft, tile, face) }),
      Undo: () => ({
        ...s,
        draft: { ...draft, picked: draft.picked.slice(0, -1) },
      }),
      Clear: () => ({ ...s, draft: { ...draft, picked: [], picker: null } }),
      Shuffle: () => ({ ...s, draft: shuffle(draft) }),
      Dismiss: () => ({ ...s, draft: { ...draft, picker: null } }),
    });
  },
  view: (h, s) => {
    if (!s.entry) {
      return home(h, s);
    }

    if (!s.board) {
      return h.main.class("home").children(h.h2(s.feedback || "Connecting…"));
    }

    return h.div
      .class(s.player ? "room small" : "room")
      .children(
        h.header(
          h.b("Word Rally!"),
          h.span(s.online ? s.code : "Reconnecting…"),
          h.button
            .class("link")
            .disabled(!s.online)
            .on("click", Msg.Leave())
            .children("Leave")
        ),
        h.div.class("sr").attr("aria-live", "polite").children(s.announcement),
        s.player ? phone(h, s, s.board) : display(h, s, s.board, h.props.origin)
      );
  },
});
