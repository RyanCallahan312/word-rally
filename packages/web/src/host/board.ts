import type { SnapshotData } from "@starter/core/protocol";
import { Progress } from "effect/ui/kit";
import qr from "qrcode-generator";

import {
  Msg,
  counting,
  final,
  finished,
  playing,
  remaining,
  waiting,
} from "../room/model.ts";
import type { State, UI } from "../room/model.ts";

const qrImage = (url: string) => {
  const matrix = qr(0, "M");
  matrix.addData(url);
  matrix.make();

  return matrix.createDataURL(7, 28);
};

const status = (online: boolean) => (online ? "Ready" : "Offline");

const clue = (done: boolean, length: number) =>
  done ? "Missed" : `${length} letters`;

export const roster = (h: UI, b: SnapshotData) =>
  h.ul
    .class("roster")
    .children(
      ...b.players.map((p) =>
        h.li
          .class(p.online ? "member" : "member away")
          .children(
            h.b.class("avatar").children(p.name.slice(0, 1).toUpperCase()),
            h.span(p.name),
            h.small(
              waiting(b.phase)
                ? status(p.online)
                : `${p.finds} found · ${p.points} pts`
            )
          )
      )
    );

const lobby = (h: UI, s: State, b: SnapshotData, origin: string) => {
  const ready = b.players.some((p) => p.online);

  return h.section.class("lobby").children(
    h.div.class("card invitation").children(
      h.h2("Scan to join"),
      h.img.attrs({
        src: qrImage(`${origin}/?room=${s.code}`),
        alt: `Join room ${s.code}`,
      }),
      h.p("Or enter this code at ", h.b(new URL(origin).host)),
      h.strong.class("code").children(s.code)
    ),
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
      h.button
        .class("primary")
        .disabled(!ready || !s.online)
        .on("click", Msg.StartCampaign())
        .children("Start game →")
    )
  );
};

export const clock = (h: UI, s: State, b: SnapshotData) => {
  const seconds = remaining(s, b);

  return h.strong
    .class(seconds <= 10 ? "timer urgent" : "timer")
    .children(
      seconds <= 10 ? "Hurry! " : "",
      `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
    );
};

export const progress = (h: UI, b: SnapshotData) =>
  Progress(h, {
    props: { value: Math.min(b.score, b.target), max: b.target },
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
  const left = b.slots.filter((slot) => !slot.finder).length;

  return h.section.class(done ? "board done" : "board").children(
    h.div
      .class("stats")
      .children(
        h.h2(done ? resultTitle(b) : `Level ${b.level} / 5`),
        progress(h, b),
        done ? h.strong(`${b.total} total pts`) : clock(h, s, b)
      ),
    h.div
      .class("rack")
      .children(
        ...b.tiles.map((tile) =>
          h.div
            .class(tile.decoy ? "tile decoy" : "tile")
            .children(
              tile.face,
              h.small(tile.decoy ? "Decoy" : String(tile.value ?? ""))
            )
        )
      ),
    h.div
      .class("clue")
      .children(
        done
          ? `${b.slots.filter((a) => a.finder).length} of ${b.slots.length} found`
          : `${decoys(b.decoys)} · ${left} word${left === 1 ? "" : "s"} left`
      ),
    h.div
      .class("slots")
      .children(
        ...b.slots.map((slot) =>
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
      ),
    done
      ? h.div.class("results").children(
          roster(h, b),
          h.button
            .class("primary")
            .disabled(!s.online)
            .on("click", final(b.phase) ? Msg.PlayAgain() : Msg.NextLevel())
            .children(final(b.phase) ? "Play again" : "Next level →")
        )
      : null
  );
};

export const display = (h: UI, s: State, b: SnapshotData, origin: string) => {
  if (waiting(b.phase)) {
    return lobby(h, s, b, origin);
  }

  if (counting(b.phase)) {
    return countdown(h, s, b);
  }

  return playing(b.phase) || finished(b.phase)
    ? board(h, s, b)
    : h.h2("Room closed");
};
