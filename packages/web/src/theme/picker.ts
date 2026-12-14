import { Theme } from "@starter/core/protocol";
import type { ThemeData } from "@starter/core/protocol";
import { Array as Arr } from "effect";
import { Button } from "effect/ui/kit";

import { Msg } from "../room/model.ts";
import type { UI } from "../room/model.ts";
import { choices, Collection, dimensional } from "./styles.ts";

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
const animePreviews: readonly ThemeData[] = choices("Anime");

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

const option = (h: UI, id: ThemeData, selected: boolean, busy: boolean) =>
  Button(h, { onPress: Msg.SetTheme({ theme: id }) })
    .key(id)
    .class("swatch")
    .attrs({
      "aria-label": names[id],
      "aria-pressed": selected ? "true" : "false",
      "aria-disabled": busy ? "true" : "false",
    })
    .children(
      h.span
        .class("sample")
        .style(sample(id))
        .attr("aria-hidden", "true")
        .children(
          dimensional(id) ? h.span.class("depth-badge").children("3D") : null
        ),
      h.span.class("theme-name").children(names[id])
    );

const filters = (h: UI, current: typeof Collection.Type) =>
  h.div
    .class("collections")
    .attrs({ role: "group", "aria-label": "Theme collection" })
    .children(
      Collection.literals.map((collection) =>
        Button(h, { onPress: Msg.FilterThemes({ collection }) })
          .key(collection)
          .attr("aria-pressed", collection === current ? "true" : "false")
          .children(collection)
      )
    );

export const settings = (
  h: UI,
  active: ThemeData,
  busy: boolean,
  collection: typeof Collection.Type
) =>
  h.dialog
    .modal(true)
    .attrs({ id: "room-settings", "aria-labelledby": "settings-title" })
    .on("cancel", Msg.Settings({ open: false }))
    .children(
      h.div
        .class("settings-bar")
        .children(
          h.div(
            h.h2.attr("id", "settings-title").children("Room theme"),
            h.p
              .attr("aria-live", "polite")
              .children(names[active], " · Applies to everyone")
          ),
          h.lazy(filters, collection),
          Button(h, { onPress: Msg.Settings({ open: false }) }).children("Done")
        ),
      h.div
        .key(collection)
        .class("theme-grid")
        .children(
          Arr.map((id: ThemeData) => h.lazy(option, id, id === active, busy))(
            choices(collection)
          )
        )
    );
