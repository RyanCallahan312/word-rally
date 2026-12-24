import type { SnapshotData } from "@word-rally/core/protocol";
import {
  Array as Arr,
  Duration,
  Effect,
  Match,
  Number as Num,
  String as Str,
  flow,
  pipe,
} from "effect";
import { Component } from "effect/ui";
import { Button, Progress } from "effect/ui/kit";

import type * as InvitationModule from "#host/invitation";
import { Msg, canAct, final, finished, remaining, waiting } from "#room/model";
import type { State, UI } from "#room/model";
import { prism } from "#theme/picker";
import { hasDepth } from "#theme/styles";

export const Invitation = Component.lazy(
  "Invitation",
  Effect.fnUntraced(function* loadInvitation() {
    const loaded = yield* Effect.tryPromise({
      try: (): PromiseLike<typeof InvitationModule> =>
        import("#host/invitation"),
      catch: String,
    });

    return loaded.Invitation;
  }, Effect.runPromise)
);

const status = (online: boolean) => (online ? "Ready" : "Offline");
const initial = flow(Str.takeLeft(1), Str.toUpperCase);

const clue = (done: boolean, length: number) =>
  done ? "Missed" : `${length} letters`;

export const roster = (h: UI, b: SnapshotData) =>
  h.ul.class("roster").children(
    pipe(
      b.players,
      Arr.map((p) =>
        h.li
          .key(p.name)
          .class(p.online ? "member" : "member away")
          .children(
            h.b.class("avatar").children(initial(p.name)),
            h.span(p.name),
            h.small(
              waiting(b.phase)
                ? status(p.online)
                : `${p.finds} found · ${p.points} pts`
            )
          )
      )
    )
  );

const lobby = (h: UI, s: State, b: SnapshotData, origin: string) => {
  const ready = pipe(
    b.players,
    Arr.some((p) => p.online)
  );

  return h.section.class("lobby").children(
    Invitation(h, {
      key: s.code,
      props: { origin, code: s.code },
      fallback: () =>
        h.div
          .class("card invitation")
          .attr("aria-busy", "true")
          .children(h.h2("Join by code")),
    }),
    h.div.class("card team").children(
      h.h2(`Your team · ${b.players.length}/8`),
      ready
        ? roster(h, b)
        : h.div
            .class("empty")
            .children(
              h.b("Waiting for players"),
              h.p("Join from at least one phone to start.")
            ),
      Button(h, {
        props: { disabled: !ready || !canAct(s) },
        onPress: Msg.StartCampaign(),
      })
        .class("primary")
        .children("Start game →")
    )
  );
};

export const clock = (h: UI, s: State, b: SnapshotData) => {
  const left = remaining(s, b);
  const { minutes, seconds } = Duration.parts(Duration.seconds(left));

  return h.strong
    .class(left <= 10 ? "timer urgent" : "timer")
    .children(
      left <= 10 ? "Hurry! " : "",
      `${minutes}:${Str.padStart(String(seconds), 2, "0")}`
    );
};

export const progress = (h: UI, b: SnapshotData) =>
  Progress(h, {
    props: { value: Num.min(b.score, b.target), max: b.target },
    view: (bar) =>
      bar
        .root(h.div.class("meter"))
        .children(
          bar
            .label(h.span)
            .children(
              b.score >= b.target
                ? "Level secured"
                : `${b.target - b.score} ${b.target - b.score === 1 ? "pt" : "pts"} to go`
            ),
          h.b(`${b.score} / ${b.target}`),
          bar
            .track(h.div.class("track"))
            .children(bar.indicator(h.div.class("fill")))
        ),
  });

export const countdown = (h: UI, s: State, b: SnapshotData) =>
  h.div
    .class("countdown")
    .children(
      h.h2(`Level ${b.level} · Get ready`),
      h.strong(String(remaining(s, b) || "Go!"))
    );

export const resultTitle = (b: SnapshotData) => {
  if (!final(b.phase)) {
    return "Level secured!";
  }

  return b.score >= b.target
    ? "Five for five!"
    : `Run ended · Level ${b.level}`;
};

export const decoys = (count: number) =>
  `${count} decoy${count === 1 ? "" : "s"}`;

const board = (h: UI, s: State, b: SnapshotData) => {
  const done = finished(b.phase);
  const left = Arr.countBy(b.slots, (slot) => slot.finder === null);
  const found = b.slots.length - left;
  // Invariant: All answers fit in 16 cards; later slots are bonus finds in discovery order.
  const [cards, bonus] = Arr.splitAt(b.slots, 16);

  return h.section
    .class(done ? "board done" : "board")
    .style({
      "--solved": String(found),
      "--total": String(Math.max(1, b.slots.length)),
    })
    .children(
      h.div
        .class("stats")
        .children(
          h.h2(done ? resultTitle(b) : `Level ${b.level} / 5`),
          progress(h, b),
          done ? h.strong(`${b.total} total pts`) : clock(h, s, b)
        ),
      h.div.class("rack").children(
        pipe(
          b.tiles,
          Arr.map((tile) =>
            h.div
              .key(String(tile.id))
              .class(tile.decoy ? "tile decoy" : "tile")
              .children(
                tile.face,
                h.small(tile.decoy ? "Decoy" : String(tile.value ?? "")),
                hasDepth(b.theme) ? prism(h) : null
              )
          )
        )
      ),
      h.div.class("clue").children(
        done
          ? `${found} of ${b.slots.length} found`
          : `${decoys(b.decoys)} · ${left} word${left === 1 ? "" : "s"} left`,
        bonus.length
          ? h.span.class("bonus").children(
              `+${bonus.length} bonus`,
              pipe(
                bonus,
                Arr.takeRight(2),
                Arr.reverse,
                Arr.map((slot) => ` · ${slot.word} +${slot.points}`),
                Arr.join("")
              )
            )
          : null
      ),
      h.div.class("slots").children(
        pipe(
          cards,
          Arr.map((slot) =>
            h.div
              .class(slot.finder === null ? "slot" : "slot found")
              .children(
                h.b(slot.word ?? "–".repeat(slot.length)),
                h.small(
                  slot.finder === null
                    ? clue(done, slot.length)
                    : `${slot.finder} +${slot.points}`
                )
              )
          )
        )
      ),
      done
        ? h.div.class("results").children(
            roster(h, b),
            Button(h, {
              props: { disabled: !canAct(s) },
              onPress: final(b.phase) ? Msg.PlayAgain() : Msg.NextLevel(),
            })
              .class("primary")
              .children(final(b.phase) ? "Play again" : "Next level →")
          )
        : null
    );
};

export const display = Match.fn(
  (_h: UI, _s: State, b: SnapshotData, _origin: string) => b.phase
).pipe(
  Match.when("Lobby", (_, h, s, b, origin) => lobby(h, s, b, origin)),
  Match.when("Countdown", (_, h, s, b) => countdown(h, s, b)),
  Match.whenOr("Playing", "Results", "Final", (_, h, s, b) => board(h, s, b)),
  Match.when("Expired", (_, h) => h.h2("Room closed")),
  Match.exhaustive
);
