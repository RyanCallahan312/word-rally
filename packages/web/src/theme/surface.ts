import type { ThemeData } from "@starter/core/protocol";
import { Context, Effect, Stream, Schema } from "effect";
import type { Scope } from "effect";
import { Subscription } from "effect/ui";

import type { browserScreen } from "./browser.ts";
import { hasDepth, hasStory, hasSculpture, numberedThemes } from "./styles.ts";

const isNumbered = Schema.is(Schema.Literals(numberedThemes));

export type Numbered = (typeof numberedThemes)[number];

type Release = () => void;

type Surface = ReturnType<typeof browserScreen>;

// Why: a headless component instance has no screen to decorate.
export const Screen = Context.Reference<Surface | null>("web/Screen", {
  defaultValue: () => null,
});

const own = (
  mount: () => Release
): Effect.Effect<Release, never, Scope.Scope> =>
  Effect.acquireRelease(Effect.sync(mount), (release) => Effect.sync(release));

// Invariant: a keyed subscription closes the previous scope before the next sheet is attached.
// The module fetch stays interruptible so an old import cannot draw over a newer choice.
export const present = Effect.fn("Theme.present")(function* present(
  theme: Numbered,
  screen: Surface
) {
  yield* own(() => screen.attach(theme));

  if (hasSculpture(theme) || theme === "60") {
    const create = yield* screen.load;
    yield* own(create ? () => create(Number(theme)) : screen.animate);
  } else if (
    hasDepth(theme) ||
    hasStory(theme) ||
    theme === "32" ||
    theme === "33"
  ) {
    yield* own(screen.animate);
  }

  return yield* Effect.never;
}, Effect.scoped);

export const themeSubscription = (theme: ThemeData | undefined) =>
  isNumbered(theme) &&
  Subscription.make("theme", theme, (id) =>
    Stream.fromEffect(
      Effect.service(Screen).pipe(
        Effect.flatMap((screen) =>
          screen ? present(id, screen) : Effect.never
        )
      )
    )
  );
