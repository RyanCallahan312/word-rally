import assert from "node:assert/strict";

import { catalog } from "@starter/core/catalog";
import { Code } from "@starter/core/protocol";
import {
  Array as Arr,
  Effect,
  Iterable,
  MutableList,
  Option,
  Order,
  Schema,
  Stdio,
  pipe,
} from "effect";
import { chromium } from "playwright-core";
import type { ConsoleMessage, Locator, Page } from "playwright-core";

export class PlaywrightError extends Schema.TaggedError<
  PlaywrightError,
  { readonly brand: unique symbol }
>()("PlaywrightError", { cause: Schema.Defect() }) {}

export const playwright = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new PlaywrightError({ cause }),
  });

export const browser = Effect.acquireRelease(
  playwright(() => chromium.launch({ channel: "msedge", headless: true })),
  (edge) => playwright(() => edge.close()).pipe(Effect.orDie)
);

export const localOrigin = Effect.gen(function* localOrigin() {
  const stdio = yield* Stdio.Stdio;
  const [origin = "http://127.0.0.1:6351"] = yield* stdio.args;
  const target = yield* Schema.decodeEffect(Schema.URLFromString)(origin);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname));
  assert.equal(target.protocol, "http:");

  return target;
});

export const click = (page: Page, name: string) =>
  playwright(() => page.getByRole("button", { name }).click());

export const waitFor = (locator: Locator) =>
  playwright(() => locator.waitFor());

export const readCode = (host: Page) =>
  playwright(() => host.locator(".code").textContent()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Code))
  );

export const join = Effect.fn("Browser.join")(function* join(
  page: Page,
  name: string
) {
  yield* playwright(() => page.getByLabel("Nickname").fill(name));
  yield* click(page, "Join game");
});

export const diagnostics = (
  page: Page,
  issues: MutableList.MutableList<string>
) => {
  const pageError = (error: Error) => MutableList.append(issues, error.message);

  const log = (event: ConsoleMessage) => {
    if (event.type() === "error" || event.type() === "warning") {
      MutableList.append(issues, event.text());
    }
  };

  return Effect.acquireRelease(
    Effect.sync(() => page.on("pageerror", pageError).on("console", log)),
    (source) =>
      Effect.sync(() => source.off("pageerror", pageError).off("console", log))
  );
};

const rack = (tiles: Iterable<string>) =>
  Arr.join(Arr.sort(tiles, Order.String), "");

export const readPuzzle = Effect.fn("Browser.readPuzzle")(function* readPuzzle(
  host: Page,
  first: Page,
  level: number
) {
  yield* waitFor(host.locator(".board:not(.done)"));
  yield* waitFor(first.getByLabel("Your guess"));

  const faces = yield* playwright(() =>
    host
      .locator(".tile")
      .evaluateAll((tiles) =>
        tiles.map((tile) => tile.textContent?.slice(0, 1) ?? "")
      )
  );

  const shown = rack(faces);

  const puzzle = Arr.findFirst(
    catalog,
    (candidate) =>
      candidate.level === level &&
      pipe(
        candidate.tiles,
        Iterable.map((tile) => (tile.hidden ? "?" : tile.face)),
        rack
      ) === shown
  );

  assert.ok(
    Option.isSome(puzzle),
    `Missing level ${level} for ${Arr.join(faces, "")}`
  );

  return puzzle.value;
});
