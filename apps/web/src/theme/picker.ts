import { Theme } from "@word-rally/core/protocol";
import type { ThemeData, ThemePoolData } from "@word-rally/core/protocol";
import { Array as Arr } from "effect";
import { Button } from "effect/ui/kit";

import { Msg } from "#room/model";
import type { UI } from "#room/model";
import { dimensional, isAnime } from "#theme/styles";

const names = {
  "14": "Parlor Table",
  "17": "Grand Tour",
  "18": "Cosmic Drift",
  "20": "Beat Machine",
  "22": "Vault Heist",
  "26": "Cloud Citadel",
  "27": "Arcane Library",
  "32": "Punk Zine",
  "33": "Desktop '95",
  "37": "Mochi Kittens",
  "40": "Jolly Kraken",
  "41": "Lantern Express",
  "49": "Vertigo",
  "61": "Kaiju Siege",
  "62": "Subway Exorcist",
  "63": "Kitsune Shrine",
  "64": "Beam Clash",
  "65": "Starfighter",
  classic: "Classic",
  "01": "Grand Prix",
  "02": "Synthwave",
  "04": "Night Circuit",
  "05": "Pixel Roadtrip",
  "07": "Desert Highway",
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
  const depth = dimensional(id);

  const badges = [depth ? "3D" : "", current ? "Now" : ""]
    .filter(Boolean)
    .join(", ");

  return Button(h, {
    props: pending(busy),
    onPress: toggle(active, selected, id),
  })
    .key(id)
    .class("swatch")
    .on("pointerenter", Msg.WarmTheme({ theme: id }))
    .on("focus", Msg.WarmTheme({ theme: id }))
    .attrs({
      "aria-label": names[id],
      "aria-description": badges || undefined,
      "aria-pressed": selected.includes(id) ? "true" : "false",
      "data-active": current ? "true" : "false",
    })
    .children(
      h.span
        .class("sample")
        .style(sample(id))
        .attr("aria-hidden", "true")
        .children(
          depth ? h.span.class("depth-badge").attr("data-badge", "3D") : null,
          current ? h.span.class("now-badge").attr("data-badge", "Now") : null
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
