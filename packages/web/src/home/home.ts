import { Msg } from "../room/model.ts";
import type { State, UI } from "../room/model.ts";

const logo = (h: UI) =>
  h.h1.class("logo").children(
    h.img.attrs({
      src: "/word-rally.svg",
      alt: "Word Rally!",
      width: "700",
      height: "356",
    })
  );

const how = (h: UI) =>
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
          "Watch for decoys. A ? reveals itself halfway through or when you solve a word that needs it."
        )
      ),
      h.button.class("primary").on("click", Msg.Help()).children("Got it")
    );

const join = (h: UI, s: State) =>
  h.form
    .class("join")
    .on("submit", Msg.Join())
    .children(
      h.label
        .attr("for", "entry")
        .children(s.joining ? "Your nickname" : "Room code"),
      h.div.class("joinrow").children(
        h.input
          .id("entry")
          .attrs({
            type: "text",
            maxlength: s.joining ? "16" : "4",
            autocomplete: "off",
            autocorrect: "off",
            spellcheck: "false",
            placeholder: s.joining ? "Name" : "ABCD",
            "aria-label": s.joining ? "Nickname" : "Room code",
          })
          .value(s.joining ? s.name : s.code)
          .on("input", ({ value }) =>
            s.joining ? Msg.Name({ value }) : Msg.Code({ value })
          ),
        h.button
          .class("secondary")
          .attr("type", "submit")
          .children(s.joining ? "Join game" : "Join by code")
      )
    );

export const home = (h: UI, s: State) =>
  h.main
    .class("home")
    .children(
      logo(h),
      s.help
        ? how(h)
        : h.section
            .class("card entry")
            .children(
              s.joining
                ? h.h2(`Room ${s.code}`)
                : h.div
                    .class("host-action")
                    .children(
                      h.p("One screen. Up to 8 players."),
                      h.button
                        .class("primary")
                        .on("click", Msg.Host())
                        .children("Host a game", h.span(" →")),
                      h.div.class("divider").children("or join on your phone")
                    ),
              join(h, s),
              s.feedback
                ? h.p
                    .class("warning")
                    .attr("role", "alert")
                    .children(s.feedback)
                : null,
              s.joining
                ? h.button
                    .class("link")
                    .on("click", Msg.Back())
                    .children("Change room")
                : null
            ),
      s.help
        ? null
        : h.button.class("link").on("click", Msg.Help()).children("How to play")
    );
