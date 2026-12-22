import assert from "node:assert/strict";

import { catalog } from "@word-rally/core/catalog";
import { Code } from "@word-rally/core/protocol";
import type { PuzzleData } from "@word-rally/core/puzzle";
import { target as scoreTarget } from "@word-rally/core/scoring";
import {
  Array as Arr,
  Effect,
  Function as Fn,
  MutableList,
  Option,
  Record,
  Schema,
  SchemaTransformation,
  Stdio,
  String as Str,
  Struct,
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

export const launchBrowser = (ignoreDefaultArgs: string[] = []) =>
  Effect.acquireRelease(
    playwright(
      async () =>
        await chromium.launch({
          channel: "msedge",
          headless: true,
          ignoreDefaultArgs,
        })
    ),
    (edge) =>
      playwright(async () => {
        await edge.close();
      }).pipe(Effect.orDie)
  );

export const browser = launchBrowser();

export const localOrigin = Effect.gen(function* localOrigin() {
  const stdio = yield* Stdio.Stdio;
  const [origin = "http://127.0.0.1:6351"] = yield* stdio.args;
  const target = yield* Schema.decodeEffect(Schema.URLFromString)(origin);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname));
  assert.equal(target.protocol, "http:");

  return target;
}).pipe(Effect.withSpan("Browser.localOrigin"));

export const click = (page: Page, name: string) =>
  playwright(async () => {
    await page.getByRole("button", { name }).click();
  });

export const waitFor = (locator: Locator) =>
  playwright(async () => {
    await locator.waitFor();
  });

export const readCode = (host: Page) =>
  playwright(async () => await host.locator(".code").textContent()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Code))
  );

export const join = Effect.fn("Browser.join")(function* join(
  page: Page,
  name: string
) {
  yield* playwright(async () => {
    await page.getByLabel("Nickname").fill(name);
  });
  yield* click(page, "Join game");
});

export const diagnostics = (
  page: Page,
  issues: MutableList.MutableList<string>
) => {
  const pageError = (error: Error) => {
    MutableList.append(issues, error.message);
  };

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

const MeterValue = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Meter = Schema.TemplateLiteralParser([
  MeterValue,
  " / ",
  MeterValue,
]).pipe(
  Schema.decodeTo(
    Schema.Struct({ score: MeterValue, goal: MeterValue }),
    SchemaTransformation.transform({
      decode: ([score, , goal]) => ({ score, goal }),
      encode: ({ score, goal }) => [score, " / ", goal] as const,
    })
  )
);

const countFaces = (faces: readonly string[]) =>
  Record.map(Arr.groupBy(faces, Fn.identity), Arr.length);

const faceCount = (counts: Readonly<Record<string, number>>, letter: string) =>
  Option.getOrElse(Record.get(counts, letter), () => 0);

export const matchesBoard = (
  candidate: PuzzleData,
  level: number,
  faces: readonly string[],
  slotLengths: readonly number[],
  goal: number
): boolean => {
  if (
    candidate.level !== level ||
    candidate.tiles.length !== faces.length ||
    candidate.answers.length !== slotLengths.length ||
    scoreTarget(candidate.answers, candidate.percent) !== goal ||
    !pipe(
      candidate.answers,
      Arr.every((answer, index) => answer.length === slotLengths[index])
    )
  ) {
    return false;
  }

  const hiddenCount = Arr.countBy(faces, (face) => face === "?");

  const visibleCounts = countFaces(
    pipe(
      faces,
      Arr.filter((face) => face !== "?")
    )
  );

  const playableFaces = pipe(
    candidate.tiles,
    Arr.filter((tile) => !tile.decoy),
    Arr.map(Struct.get("face"))
  );

  const playableCounts = countFaces(playableFaces);
  const decoyCount = candidate.tiles.length - playableFaces.length;

  const letters = Arr.dedupe([
    ...Record.keys(visibleCounts),
    ...Record.keys(playableCounts),
  ]);

  let extraVisible = 0;
  let missingPlayable = 0;

  for (const letter of letters) {
    const visible = faceCount(visibleCounts, letter);
    const playable = faceCount(playableCounts, letter);

    // Invariant: A decoy can never share a face with a playable tile.
    if (playable > 0 && visible > playable) {
      return false;
    }

    if (visible > playable) {
      extraVisible += visible - playable;
    } else {
      missingPlayable += playable - visible;
    }
  }

  return extraVisible === decoyCount && missingPlayable === hiddenCount;
};

export const readPuzzle = Effect.fn("Browser.readPuzzle")(function* readPuzzle(
  host: Page,
  first: Page,
  level: number
) {
  yield* waitFor(host.locator(".board:not(.done)"));
  yield* waitFor(first.getByLabel("Your guess"));

  const faces = yield* playwright(
    async () =>
      await host
        .locator(".tile")
        .evaluateAll((tiles) =>
          tiles.map((tile) => tile.textContent?.slice(0, 1) ?? "")
        )
  );

  const slotLengths = yield* playwright(
    async () =>
      await host
        .locator(".slot b")
        .evaluateAll((slots) =>
          slots.map((slot) => (slot.textContent ?? "").trim().length)
        )
  );

  const meterText = yield* playwright(
    async () => await host.locator(".meter b").textContent()
  );

  const { goal } = yield* Schema.decodeUnknownEffect(Meter)(
    meterText === null ? meterText : Str.trim(meterText)
  );

  const matches = pipe(
    catalog,
    Arr.filter((candidate) =>
      matchesBoard(candidate, level, faces, slotLengths, goal)
    )
  );

  assert.equal(
    matches.length,
    1,
    `Expected 1 level ${String(level)} puzzle for ${Arr.join(faces, "")}, got ${String(matches.length)}`
  );

  const [puzzle] = matches;
  assert.ok(puzzle);

  return puzzle;
});
