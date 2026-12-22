import assert from "node:assert/strict";

import { advance, decide, lobby, snapshot } from "@word-rally/core/game";
import type { PlanningError } from "@word-rally/core/game";
import {
  Code,
  Command,
  Connection,
  messageJson,
} from "@word-rally/core/protocol";
import { make } from "@word-rally/core/puzzle";
import { DateTime, Deferred, Effect, FileSystem, Path, Schema } from "effect";
import type { Cause } from "effect";
import pixelmatch from "pixelmatch";
import { chromium } from "playwright-core";
import type { Page, WebSocketRoute } from "playwright-core";
import { PNG } from "pngjs";

import { click, join, playwright, waitFor } from "./browser.ts";
import type { PlaywrightError } from "./browser.ts";

export const visual = Effect.fn("Browser.visual")(function* visual(
  page: Page,
  name: string
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const filename = `${name}.png`;
  const baseline = path.join("test", "screenshots", filename);
  const actual = path.join(".cache", "matrix", filename);

  const capture = yield* playwright(
    async () =>
      await page.screenshot({
        path: actual,
        animations: "disabled",
        caret: "hide",
        scale: "css",
      })
  );

  const expected = PNG.sync.read(Buffer.from(yield* fs.readFile(baseline)));
  const current = PNG.sync.read(capture);
  const { width, height } = current;
  assert.equal(width, expected.width, name);
  assert.equal(height, expected.height, name);
  const diff = new PNG({ width, height });

  const changed = pixelmatch(
    expected.data,
    current.data,
    diff.data,
    width,
    height
  );

  // Why: Allow minor rasterization drift up to 0.1% of the frame; dimensions must still match exactly.
  const tolerance = Math.floor((width * height) / 1000);

  if (changed > tolerance) {
    const delta = path.join(".cache", "matrix", `${name}-diff.png`);
    yield* fs.writeFile(delta, PNG.sync.write(diff));
    assert.fail(
      `${changed} pixels changed in ${name} (limit: ${tolerance}). Inspect ${actual} and ${delta}.`
    );
  }
});

const gameTime = DateTime.fromEpochSeconds(3);
const player = "Uma";

// Why: a fixed clock and a real level-five projection keep every pixel under comparison, including the timer.
const frame = Effect.gen(function* frame() {
  const { state } = yield* decide(
    lobby("demo", [{ name: player, online: true, points: 0, finds: 0 }]),
    null,
    Command.cases.StartCampaign.make({ id: "start", campaign: "demo" }),
    DateTime.fromEpochSeconds(0),
    [
      make(
        5,
        "PICTUREXZ",
        "XZ",
        [2, 4],
        "CUT CUP PIE PET TIE PIT TIP CURE RICE TRIP PRICE PICTURE"
      ),
    ]
  );

  const playing = yield* advance(state, gameTime);

  return yield* Schema.encodeEffect(messageJson)(
    snapshot(playing, 1, gameTime)
  );
});

export const loadLevelFive: (
  page: Page,
  origin: string,
  phone: boolean
) => Effect.Effect<
  void,
  PlaywrightError | PlanningError | Schema.SchemaError | Cause.TimeoutError
> = Effect.fn("Browser.loadLevelFive")(
  function* loadLevelFive(page, origin, phone) {
    const code = Code.make("ABCD");

    const grant = Connection.make({
      code,
      player: phone ? player : null,
      credential: "demo",
      ticket: "sample",
      url: "/api/rooms/ABCD/socket",
      protocols: ["game"],
    });

    const message = yield* frame;
    const admitted = yield* Deferred.make<WebSocketRoute>();
    yield* playwright(
      async () =>
        await page.route(
          phone ? "**/ABCD/admissions" : "**/api/rooms",
          async (route) => {
            await route.fulfill({ json: grant });
          }
        )
    );
    yield* playwright(async () => {
      await page.routeWebSocket("**/ABCD/socket", (socket) => {
        socket.onMessage(() =>
          Deferred.doneUnsafe(admitted, Effect.succeed(socket))
        );
      });
    });

    // Why: only Chromium compares timer pixels. Leave the other browsers' clocks live during admission.
    if (page.context().browser()?.browserType() === chromium) {
      yield* playwright(async () => {
        await page.clock.setFixedTime(DateTime.toEpochMillis(gameTime));
      });
    }

    yield* playwright(
      async () => await page.goto(phone ? `${origin}/?room=${code}` : origin)
    );
    yield* phone ? join(page, player) : click(page, "Host a game");

    const client = yield* Deferred.await(admitted).pipe(
      Effect.timeout("15 seconds")
    );

    yield* waitFor(page.getByText("Connecting…", { exact: true }));
    client.send(message);
    yield* waitFor(page.locator(".tile").nth(8));
    yield* playwright(async () => {
      await page.mouse.move(0, 0);
    });
  }
);
