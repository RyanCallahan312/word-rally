import { Boolean as Bool, Effect, Schema, Stream, String as Str } from "effect";
import { Subscription } from "effect/ui";
import { Html } from "effect/ui/html";

import {
  EntryIntent,
  HomeMsg,
  HomeView,
  JoinCheck,
  Launch,
  isHostIntent,
  normalizeCode,
  validateJoin,
  warmEntry,
} from "#home/entry";
import { home } from "#home/home";
import type * as Invitation from "#host/invitation";
import type * as Boot from "#room/boot";
import type * as RoomLink from "#room/link";

const LandingModel = Schema.Struct({
  ...HomeView.fields,
  warmEntry: Schema.NullOr(EntryIntent),
  connecting: Schema.Boolean,
});

const warm = <A>(key: string, load: () => PromiseLike<A>) =>
  Subscription.make(
    key,
    Stream.fromEffect(
      Effect.tryPromise({
        try: load,
        catch: () => "unavailable" as const,
      }).pipe(Effect.ignore)
    ).pipe(Stream.drain)
  );

// Why: Preload room runtime, connection machine and QR code chunk in parallel on user intent.
const warmRoom = warm(
  "landing-room",
  (): PromiseLike<typeof Boot> => import("#room/boot")
);

const warmLink = warm(
  "landing-link",
  (): PromiseLike<typeof RoomLink> => import("#room/link")
);

const warmInvitation = warm(
  "landing-invitation",
  (): PromiseLike<typeof Invitation> => import("#host/invitation")
);

export const Landing = Html.component({
  name: "Landing",
  props: Schema.Struct({ code: Schema.String }),
  model: LandingModel,
  message: HomeMsg,
  events: Launch,
}).make({
  init: ({ props: { code } }) => ({
    code,
    name: "",
    joining: Str.isNonEmpty(code),
    help: false,
    feedback: "",
    warmEntry: Str.isNonEmpty(code) ? "join" : null,
    connecting: false,
  }),
  subscriptions: ({ model }) => [
    model.warmEntry !== null && warmRoom,
    model.warmEntry !== null && warmLink,
    model.warmEntry !== null && isHostIntent(model.warmEntry) && warmInvitation,
  ],
  update: {
    Code: ($, { value }) =>
      $.evolve({ code: normalizeCode(value), feedback: "" }),
    Name: ($, { value }) => $.evolve({ name: value, feedback: "" }),
    Help: ($) => $.evolve({ help: Bool.not }),
    Back: ($) => $.evolve({ joining: false, feedback: "", code: "" }),
    WarmEntry: ($, { intent }) => {
      const next = warmEntry($.model.warmEntry, intent);

      return next === $.model.warmEntry
        ? $.model
        : $.evolve({ warmEntry: next });
    },
    Host: ($) =>
      $.model.connecting
        ? $.model
        : $.evolve({
            code: "",
            name: "",
            feedback: "",
            warmEntry: "host",
            connecting: true,
          }).emit(Launch.Host()),
    Join: ($) => {
      if ($.model.connecting) {
        return $.model;
      }

      return JoinCheck.match(validateJoin($.model), {
        Invalid: ({ feedback }) => $.evolve({ feedback }),
        // Invariant: Code normalizes manual input; invitations start at naming with Join already warm.
        NeedName: () =>
          $.evolve({
            joining: true,
            warmEntry: warmEntry($.model.warmEntry, "join"),
          }),
        Ready: ({ code, name }) =>
          $.evolve({
            code,
            name,
            connecting: true,
          }).emit(Launch.Join({ code, name })),
      });
    },
  },
  view: (h, s) =>
    s.connecting
      ? h.main.class("home").children(h.h2("Connecting…"))
      : home(h, s, HomeMsg),
});
