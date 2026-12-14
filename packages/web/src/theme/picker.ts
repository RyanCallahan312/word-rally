import { Theme } from "@starter/core/protocol";
import type { ThemeData, ThemePoolData } from "@starter/core/protocol";
import { Array as Arr } from "effect";
import { Button } from "effect/ui/kit";

import { Msg } from "../room/model.ts";
import type { UI } from "../room/model.ts";
import { dimensional, isAnime } from "./styles.ts";

const names = {
  "14": "Clubhouse",
  "17": "Brass & Boost",
  "18": "Hyperdrive",
  "20": "Bass Boost",
  "22": "Safecracker",
  "26": "Sky Steps",
  "27": "Spellbound",
  "32": "Rip Riot",
  "33": "Rally OS",
  "37": "Mochi Mews",
  "40": "Kraken Cove",
  "41": "Moonrail",
  "49": "Afterimage",
  "61": "Cityfall",
  "62": "Last Train Curse",
  "63": "Sunfox",
  "64": "Scarlet Vow",
  "65": "Burning Orbit",
  classic: "Classic",
  "01": "Redline Relay",
  "02": "Turbo Nights",
  "04": "Ghost Circuit",
  "05": "Pocket Rally",
  "07": "Canyon Run",
} satisfies Record<ThemeData, string>;

export const prism = (h: UI) =>
  h.i
    .class("prism")
    .attr("aria-hidden", "true")
    .children(h.i(), h.i(), h.i(), h.i(), h.i());

// Invariant: Anime occupies the last row of the preview sheet, even with gaps in earlier rows.
const animePreviews: readonly ThemeData[] = Theme.literals.filter(isAnime);

const sample = (id: ThemeData) => {
  const columns = 5;
  const rows = 5;
  const anime = animePreviews.indexOf(id);

  const index =
    anime === -1 ? Theme.literals.indexOf(id) : (rows - 1) * columns + anime;

  return {
    backgroundPosition: `${((index % columns) * 100) / (columns - 1)}% ${(Math.floor(index / columns) * 100) / (rows - 1)}%`,
    backgroundSize: `${columns * 100}% ${rows * 100}%`,
  };
};

const toggle = (active: ThemeData, selected: ThemePoolData, id: ThemeData) => {
  const removing = selected.includes(id);

  const themes = Theme.literals.filter((theme) =>
    theme === id ? !removing : selected.includes(theme)
  );

  if (!Arr.isArrayNonEmpty(themes)) {
    return Msg.SetTheme({ theme: active });
  }

  const remaining = active === id ? themes[0] : active;

  return Msg.SetTheme({ theme: removing ? remaining : id, themes });
};

const pending = (busy: boolean) => ({
  disabled: busy,
  focusableWhenDisabled: true,
});

const option = (
  h: UI,
  id: ThemeData,
  active: ThemeData,
  selected: ThemePoolData,
  busy: boolean
) => {
  const current = selected.length > 1 && id === active;

  return Button(h, {
    props: pending(busy),
    onPress: toggle(active, selected, id),
  })
    .key(id)
    .class("swatch")
    .attrs({
      "aria-label": names[id],
      "aria-pressed": selected.includes(id) ? "true" : "false",
      "data-active": current ? "true" : "false",
    })
    .children(
      h.span
        .class("sample")
        .style(sample(id))
        .attr("aria-hidden", "true")
        .children(
          dimensional(id) ? h.span.class("depth-badge").children("3D") : null,
          current ? h.span.class("now-badge").children("Now") : null
        ),
      h.span.class("theme-name").children(names[id])
    );
};

export const settings = (
  h: UI,
  active: ThemeData,
  selected: ThemePoolData,
  busy: boolean
) =>
  h.dialog
    .modal(true)
    .attrs({ id: "room-settings", "aria-labelledby": "settings-title" })
    .on("cancel", Msg.Settings({ open: false }))
    .children(
      h.div.class("settings-bar").children(
        h.div(
          h.h2.attr("id", "settings-title").children("Room theme"),
          h.p
            .attr("aria-live", "polite")
            .children(
              selected.length === 1
                ? `${names[active]} · Pick more to shuffle each round`
                : [
                    `${selected.length} themes · Shuffles each round · `,
                    h.span(`Now: ${names[active]}`),
                  ]
            )
        ),
        h.div.class("settings-actions").children(
          selected.length < Theme.literals.length
            ? Button(h, {
                props: pending(busy),
                onPress: Msg.SetTheme({
                  theme: active,
                  themes: Theme.literals,
                }),
              })
                .key("all")
                .children("Select all")
            : null,
          selected.length > 1
            ? Button(h, {
                props: pending(busy),
                onPress: Msg.SetTheme({ theme: active }),
              })
                .key("clear")
                .children("Clear")
            : null,
          Button(h, { onPress: Msg.Settings({ open: false }) })
            .key("done")
            .class("done")
            .children("Done")
        )
      ),
      h.div
        .class("theme-grid")
        .children(
          Theme.literals.map((id) => option(h, id, active, selected, busy))
        )
    );
