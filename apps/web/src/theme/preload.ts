import { Theme } from "@word-rally/core/protocol";
import type { ThemeData } from "@word-rally/core/protocol";
import { Array as Arr, Context, Effect, Schema, Stream } from "effect";
import { Subscription } from "effect/ui";
import { HtmlHead, HtmlImages } from "effect/ui/html";

import { Invitation } from "#host/board";
import { Entry } from "#room/admission";
import { EntryIntent } from "#room/model";
import type { State } from "#room/model";
import { preloadLink } from "#room/session";
import { preloadShader49 } from "#theme/browser";
import { hasSculpture, isAnime } from "#theme/styles";

const animeLayers = ["bg", "fg1", "fg2"] as const;
const smallPoolLimit = 6;
const isClassic = Schema.is(Theme.pick(["classic"]));
const isHostIntent = Schema.is(EntryIntent.pick(["host"]));

// Invariant: Each speculative loader handles failed imports; activation retries on demand.
const loaders = {
  "warm-link": preloadLink,
  "warm-invitation": Invitation.preload,
  "warm-shader49": preloadShader49,
};

export const Preloads = Context.Reference("web/Preloads", {
  defaultValue: () => loaders,
});

const warmPromise = (key: keyof typeof loaders) =>
  Subscription.make(
    key,
    Effect.service(Preloads).pipe(
      Effect.map((service) => service[key]),
      Effect.flatMap(Effect.promise),
      Stream.fromEffect,
      Stream.drain
    )
  );

const warmLink = warmPromise("warm-link");
const warmInvitation = warmPromise("warm-invitation");
const warmShader49 = warmPromise("warm-shader49");

const warmPreview = Subscription.make(
  "warm-preview",
  Stream.fromEffect(
    Effect.service(HtmlImages.Images).pipe(
      Effect.flatMap((images) => images.load({ src: "/themes.webp" }))
    )
  ).pipe(Stream.drain)
);

const artworkLinks = (theme: ThemeData): readonly HtmlHead.Link[] =>
  isAnime(theme)
    ? animeLayers.map((layer) =>
        HtmlHead.link({
          rel: "prefetch",
          href: `/theme-${theme}-${layer}.webp`,
          as: "image",
        })
      )
    : [];

export const preloadHead = (model: State): readonly HtmlHead.Link[] => {
  const { board } = model;

  if (!board) {
    return [];
  }

  const active = board.theme ?? "classic";
  const pool: readonly ThemeData[] = board.themes ?? [];

  const candidates = Arr.dedupe([...model.warmedThemes, ...pool]).filter(
    (theme) => !isClassic(theme) && theme !== active
  );

  const links: HtmlHead.Link[] = [];
  const preloadPoolArt = pool.length <= smallPoolLimit;

  for (const theme of candidates) {
    links.push(
      HtmlHead.link({
        rel: "prefetch",
        href: `/theme-${theme}.css`,
        as: "style",
      })
    );

    if (model.warmedThemes.includes(theme) || preloadPoolArt) {
      links.push(...artworkLinks(theme));
    }
  }

  if (candidates.some(hasSculpture)) {
    links.push(
      HtmlHead.link({
        rel: "prefetch",
        href: "/sculpture.js",
        as: "script",
      })
    );
  }

  return links;
};

export const warmSubscriptions = (model: State) => {
  const active = model.board?.theme ?? "classic";
  const pool: readonly ThemeData[] = model.board?.themes ?? [];

  const needsShader49 =
    active !== "49" &&
    (model.warmedThemes.includes("49") || pool.includes("49"));

  return [
    model.warmEntry !== null && warmLink,
    ((model.warmEntry !== null && isHostIntent(model.warmEntry)) ||
      (model.entry !== null && Entry.guards.Host(model.entry))) &&
      warmInvitation,
    model.warmSettings &&
      model.player === null &&
      model.board !== null &&
      warmPreview,
    needsShader49 && warmShader49,
  ];
};
