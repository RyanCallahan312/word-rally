import type { Html } from "effect/ui/html";
import { Button, Input } from "effect/ui/kit";

import type { HomeInput, HomeView, HomeWarm } from "#home/entry";

export type HomeState = typeof HomeView.Type;

export interface HomeActions<Msg> {
  readonly Code: (event: typeof HomeInput.Type) => Msg;
  readonly Name: (event: typeof HomeInput.Type) => Msg;
  readonly Join: () => Msg;
  readonly Back: () => Msg;
  readonly Host: () => Msg;
  readonly Help: () => Msg;
  readonly WarmEntry: (args: typeof HomeWarm.Type) => Msg;
}

const logo = <Msg>(h: Html.H<Msg>) =>
  h.h1.class("logo").children(
    h.img.attrs({
      src: "/word-rally.svg",
      alt: "Word Rally!",
      width: "700",
      height: "356",
      fetchpriority: "high",
      decoding: "async",
    })
  );

const how = <Msg>(h: Html.H<Msg>, actions: HomeActions<Msg>) =>
  h.section
    .class("card instructions")
    .children(
      h.h2("How to play"),
      h.ol(
        h.li(
          "Host on the big screen. Everyone joins on a phone, including the host if they want to play."
        ),
        h.li(
          "Race the clock together. Type or tap letters to make a word that fits an answer slot. Each tile works once per guess."
        ),
        h.li(
          "The first finder scores for everyone. Reach the target in all five levels to win."
        ),
        h.li(
          "Watch for decoys. Two-thirds of the way through, any ? tiles and decoys reveal themselves—and solving a word that needs a ? reveals it early."
        )
      ),
      Button(h, { onPress: actions.Help() }).class("primary").children("Got it")
    );

const join = <Msg>(h: Html.H<Msg>, s: HomeState, actions: HomeActions<Msg>) =>
  h.form
    .class("join")
    .on("submit", actions.Join())
    .children(
      h.label
        .attr("for", "entry")
        .children(s.joining ? "Your nickname" : "Room code"),
      h.div.class("joinrow").children(
        Input(h, {
          props: { value: s.joining ? s.name : s.code },
          onUpdate: s.joining ? actions.Name : actions.Code,
        })
          .id("entry")
          .on("focus", actions.WarmEntry({ intent: "join" }))
          .attrs({
            type: "text",
            maxlength: s.joining ? "16" : "4",
            autocomplete: "off",
            autocorrect: "off",
            spellcheck: "false",
            placeholder: s.joining ? "Name" : "ABCD",
            "aria-label": s.joining ? "Nickname" : "Room code",
          }),
        Button(h, { props: { type: "submit" } })
          .class("secondary")
          .on("pointerenter", actions.WarmEntry({ intent: "join" }))
          .on("focus", actions.WarmEntry({ intent: "join" }))
          .children(s.joining ? "Join game" : "Join by code")
      )
    );

export const home = <Msg>(
  h: Html.H<Msg>,
  s: HomeState,
  actions: HomeActions<Msg>
) =>
  h.main.class("home").children(
    logo(h),
    s.help
      ? how(h, actions)
      : h.section.class("card entry").children(
          s.joining
            ? h.h2(`Room ${s.code}`)
            : h.div.class("host-action").children(
                h.p("One screen. Up to 8 players."),
                Button(h, { onPress: actions.Host() })
                  .class("primary")
                  .on("pointerenter", actions.WarmEntry({ intent: "host" }))
                  .on("focus", actions.WarmEntry({ intent: "host" }))
                  .children("Host a game", h.span(" →")),
                h.div.class("divider").children("or join on your phone")
              ),
          join(h, s, actions),
          s.feedback
            ? h.p.class("warning").attr("role", "alert").children(s.feedback)
            : null,
          s.joining
            ? Button(h, { onPress: actions.Back() })
                .class("link")
                .children("Change room")
            : null
        ),
    s.help
      ? null
      : Button(h, { onPress: actions.Help() })
          .class("link")
          .children("How to play")
  );
