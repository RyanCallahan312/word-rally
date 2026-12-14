import type { SnapshotData } from "@word-rally/core/protocol";
import {
  Array as Arr,
  Duration,
  Match,
  Number as Num,
  Result,
  String as Str,
  flow,
  pipe,
} from "effect";
import { Url } from "effect/http";
import { Button, Progress } from "effect/ui/kit";
import qr from "qrcode-generator";

import {
  Msg,
  canAct,
  final,
  finished,
  remaining,
  waiting,
} from "../room/model.ts";
import type { State, UI } from "../room/model.ts";
import { prism } from "../theme/picker.ts";
import { hasDepth } from "../theme/styles.ts";

const qrImage = (url: URL) =>
  Result.try(() => {
    const matrix = qr(0, "M");
    matrix.addData(url.href);
    matrix.make();

    return { src: matrix.createDataURL(7, 28), host: url.host };
  });

const invitation = (h: UI, origin: string, code: string) =>
  h.div.class("card invitation").children(
    Url.fromString(origin).pipe(
      Result.map(Url.setUrlParams({ room: code })),
      Result.flatMap(qrImage),
      Result.match({
        onSuccess: ({ src, host }) => [
          h.h2("Scan to join"),
          h.img.attrs({ src, alt: `Join room ${code}` }),
          h.p("Or enter this code at ", h.b(host)),
        ],
        onFailure: () => [
          h.h2("Join by code"),
          h.p("Enter this code at ", h.b(origin)),
        ],
      })
    ),
    h.strong.class("code").children(code)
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
    h.lazy(invitation, origin, s.code),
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
  const left = Arr.countBy(b.slots, (slot) => !slot.finder);

  return h.section.class(done ? "board done" : "board").children(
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
    h.div
      .class("clue")
      .children(
        done
          ? `${b.slots.length - left} of ${b.slots.length} found`
          : `${decoys(b.decoys)} · ${left} word${left === 1 ? "" : "s"} left`
      ),
    h.div.class("slots").children(
      pipe(
        b.slots,
        Arr.map((slot) =>
          h.div
            .class(slot.finder ? "slot found" : "slot")
            .children(
              h.b(slot.word ?? "–".repeat(slot.length)),
              h.small(
                slot.finder
                  ? `${slot.finder} +${slot.points}`
                  : clue(done, slot.length)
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
