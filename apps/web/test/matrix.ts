import assert from "node:assert/strict";

import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Admission, Receipt } from "@word-rally/core/protocol";
import { points } from "@word-rally/core/scoring";
import axeSource from "axe-core";
import { Console, Deferred, Effect, MutableList, Schema } from "effect";
import { chromium, firefox, webkit } from "playwright-core";
import type { BrowserType, Page, Route, WebSocketRoute } from "playwright-core";

import {
  click,
  diagnostics,
  localOrigin,
  playwright,
  readCode,
  readPuzzle,
  waitFor,
} from "./browser.ts";
import { loadLevelFive, visual } from "./visual.ts";

declare const axe: typeof axeSource;

const audit = Effect.fn("Browser.audit")(function* audit(
  page: Page,
  screen: string
) {
  const result = yield* playwright(
    async () =>
      await page.evaluate(async () => {
        await document.fonts.ready;

        const checks = await axe.run({
          runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
          resultTypes: ["violations"],
        });

        return {
          clipped: document.documentElement.scrollWidth > innerWidth,
          passes: checks.passes.length,
          violations: checks.violations.map(({ id, nodes }) => ({
            id,
            nodes: nodes.map((node) => [node.target, node.failureSummary]),
          })),
        };
      })
  );

  assert.equal(result.clipped, false, screen);
  assert.ok(result.passes > 0, screen);
  assert.deepEqual(
    result.violations,
    [],
    `${screen} ${JSON.stringify(result.violations)}`
  );
});

const enter = (page: Page, name: string, text: string) =>
  playwright(async () => {
    const field = page.getByLabel(name);
    await field.fill(text);
    await field.press("Enter");
  });

const intercept = Effect.fn("Browser.intercept")(function* intercept(
  phone: Page
) {
  const first =
    yield* Deferred.make<readonly [WebSocketRoute, WebSocketRoute]>();

  yield* playwright(async () => {
    await phone.routeWebSocket("**/*", (client) => {
      const server = client.connectToServer();
      Deferred.doneUnsafe(first, Effect.succeed([client, server] as const));
    });
  });

  return {
    connected: Deferred.await(first).pipe(Effect.timeout("15 seconds")),
  };
});

const playAndResume = Effect.fn("Browser.playAndResume")(
  function* playAndResume(
    host: Page,
    phone: Page,
    [socket, server]: readonly [WebSocketRoute, WebSocketRoute]
  ) {
    yield* click(host, "Start game");
    const puzzle = yield* readPuzzle(host, phone, 1);
    const [word, next] = puzzle.answers;
    assert.ok(
      word !== undefined &&
        word.length > 0 &&
        next !== undefined &&
        next.length > 0
    );
    yield* audit(host, "board");
    yield* audit(phone, "controller");
    const field = phone.getByLabel("Your guess");
    const send = phone.getByRole("button", { name: "Send" });

    const tapLetter = (letter: string) =>
      playwright(async () => {
        await phone
          .locator(".tile:enabled")
          .filter({ hasText: letter })
          .first()
          .tap();
      });

    yield* Effect.forEach(word, tapLetter, { concurrency: 1 });
    assert.equal(yield* playwright(async () => await field.inputValue()), word);

    // Why: let the actor commit the find but withhold its snapshot and acknowledgement.
    const dropped = yield* Deferred.make<string>();
    server.onMessage((frame) =>
      Deferred.doneUnsafe(dropped, Effect.succeed(String(frame)))
    );
    const admission = yield* Deferred.make<Route>();
    yield* playwright(
      async () =>
        await phone.route(
          "**/admissions",
          (route) => {
            Deferred.doneUnsafe(admission, Effect.succeed(route));
          },
          { times: 1 }
        )
    );
    yield* playwright(async () => {
      await send.tap();
    });
    yield* waitFor(host.locator(".found").getByText(word, { exact: true }));

    const receipt = yield* Deferred.await(dropped).pipe(
      Effect.timeout("15 seconds"),
      Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Receipt)))
    );

    assert.equal(receipt.outcome, "Scored");
    assert.equal(receipt.points, points(word));
    yield* waitFor(phone.getByText("Uma · 0 pts"));
    yield* playwright(async () => {
      await socket.close({ code: 3012, reason: "test interruption" });
    });
    yield* playwright(async () => {
      await server.close({ code: 3012, reason: "test interruption" });
    });

    const retry = yield* Deferred.await(admission).pipe(
      Effect.timeout("15 seconds")
    );

    const request = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Admission)
    )(retry.request().postData());

    assert.ok(Admission.guards.Resume(request));

    yield* waitFor(phone.getByText("Reconnecting…", { exact: true }).first());
    yield* playwright(async () => {
      await field.fill(next);
    });
    assert.ok(yield* playwright(async () => await send.isDisabled()));
    yield* playwright(async () => {
      await field.press("Enter");
    });
    assert.equal(yield* playwright(async () => await field.inputValue()), next);
    yield* playwright(async () => {
      await retry.continue();
    });
    yield* waitFor(phone.getByText(`Uma · ${points(word)} pts`));
    yield* waitFor(phone.locator(".personal").getByText(word, { exact: true }));
    assert.equal(yield* playwright(async () => await field.inputValue()), next);
    yield* playwright(async () => {
      await field.press("Enter");
    });
    yield* waitFor(host.locator(".found").getByText(next, { exact: true }));
    yield* waitFor(phone.getByText(`Uma · ${points(word) + points(next)} pts`));
    yield* enter(phone, "Your guess", word);
    yield* waitFor(
      phone.getByRole("status").and(phone.getByText(`${word} · Found by Uma`))
    );
    assert.equal(
      yield* playwright(async () => await host.locator(".found").count()),
      2
    );
  }
);

const checkPicker = Effect.fn("Browser.checkPicker")(function* checkPicker(
  page: Page
) {
  yield* click(page, "Settings");
  const dialog = page.getByRole("dialog", { name: "Room theme" });
  yield* waitFor(dialog);
  const swatches = dialog.locator(".theme-grid > .swatch");
  const pressed = dialog.locator('.swatch[aria-pressed="true"]');
  assert.equal(yield* playwright(async () => await swatches.count()), 24);
  assert.equal(
    yield* playwright(async () => await dialog.getByRole("button").count()),
    26
  );
  assert.equal(yield* playwright(async () => await pressed.count()), 1);
  yield* waitFor(dialog.getByText("Classic · Pick more to shuffle each round"));

  const preview = dialog
    .getByRole("button", { name: "Starfighter" })
    .locator(".sample");

  assert.equal(
    yield* playwright(
      async () =>
        await preview.evaluate(
          (element) => getComputedStyle(element).backgroundPosition
        )
    ),
    "100% 100%"
  );

  const select = (name: string, count: number, active: string) =>
    playwright(async () => {
      await dialog.getByRole("button", { name, exact: true }).click();

      const status =
        count === 1
          ? `${active} · Pick more to shuffle each round`
          : `${count} themes · Shuffles each round · Now: ${active}`;

      await dialog.getByText(status, { exact: true }).waitFor();
      await dialog
        .locator('.swatch[aria-disabled="true"]')
        .first()
        .waitFor({ state: "detached" });
      assert.equal(await pressed.count(), count);
    });

  yield* select("Synthwave", 2, "Synthwave");
  yield* select("Night Circuit", 3, "Night Circuit");
  yield* select("Vault Heist", 4, "Vault Heist");
  const active = dialog.locator('.swatch[data-active="true"]');
  yield* waitFor(active.locator(".now-badge"));
  assert.deepEqual(
    yield* playwright(
      async () =>
        await active.locator("[data-badge]").evaluateAll((badges) =>
          badges.map((badge) => ({
            label: getComputedStyle(badge, "::before").content,
            visible: badge.clientWidth > 0 && badge.clientHeight > 0,
          }))
        )
    ),
    [
      { label: '"3D"', visible: true },
      { label: '"Now"', visible: true },
    ]
  );
  yield* playwright(async () => {
    await page.mouse.move(0, 0);
  });

  for (const viewport of [
    { width: 360, height: 640 },
    { width: 375, height: 812 },
    { width: 1440, height: 900 },
    { width: 2560, height: 1440 },
    { width: 3440, height: 1440 },
    { width: 1280, height: 720 },
  ]) {
    yield* playwright(async () => {
      await page.setViewportSize(viewport);
    });
    yield* audit(page, `settings ${viewport.width}`);
    assert.equal(
      yield* playwright(
        async () =>
          await active
            .locator(".theme-name")
            .evaluate((label) => getComputedStyle(label).fontSize)
      ),
      viewport.width <= 580 ? "13px" : "15px"
    );

    const overflow = yield* playwright(
      async () =>
        await dialog.evaluate((element) =>
          [
            element,
            ...element.querySelectorAll(
              ".settings-bar, .settings-actions, button, .theme-grid"
            ),
          ].flatMap((node) => {
            if (
              node.scrollWidth > node.clientWidth ||
              (!node.classList.contains("theme-grid") &&
                node.scrollHeight > node.clientHeight)
            ) {
              const classAttr = node.getAttribute("class");

              return [
                classAttr !== null && classAttr.length > 0
                  ? classAttr
                  : node.id,
              ];
            }

            return [];
          })
        )
    );

    assert.deepEqual(overflow, []);
  }

  yield* select("Select all", 24, "Vault Heist");
  yield* select("Clear", 1, "Vault Heist");
  yield* select("Classic", 2, "Classic");
  yield* select("Clear", 1, "Classic");
  yield* click(page, "Done");
  yield* playwright(async () => {
    await dialog.waitFor({ state: "detached" });
  });
});

const run = Effect.fn("Browser.run")(function* run(
  engine: BrowserType,
  target: URL
) {
  const browser = yield* Effect.acquireRelease(
    playwright(async () => await engine.launch({ headless: true })),
    (current) =>
      playwright(async () => {
        await current.close();
      }).pipe(Effect.orDie)
  );

  const issues = MutableList.make<string>();

  const createPage = Effect.fn("Browser.createPage")(function* createPage(
    hasTouch: boolean
  ) {
    const page = yield* playwright(
      async () =>
        await browser.newPage({
          viewport: hasTouch
            ? { width: 360, height: 640 }
            : { width: 1280, height: 720 },
          hasTouch,
          deviceScaleFactor: 1,
          reducedMotion: "reduce",
          locale: "en-US",
        })
    );

    yield* diagnostics(page, issues);
    page.setDefaultTimeout(15_000);
    yield* playwright(
      async () => await page.addInitScript({ content: axeSource.source })
    );

    return page;
  });

  const open = Effect.fn("Browser.open")(function* open(hasTouch: boolean) {
    const page = yield* createPage(hasTouch);
    const wire = hasTouch ? yield* intercept(page) : null;
    yield* playwright(async () => await page.goto(target.origin));
    yield* waitFor(page.getByLabel("Room code"));
    const name = hasTouch ? "phone" : "desktop";
    yield* audit(page, name);

    if (engine === chromium) {
      yield* visual(page, name);
    }

    return { page, wire };
  });

  const { page: host } = yield* open(false);
  const { page: phone, wire } = yield* open(true);
  assert.ok(wire);
  yield* click(host, "Host a game");
  const code = yield* readCode(host);
  yield* enter(phone, "Room code", code);
  yield* waitFor(phone.getByLabel("Nickname"));
  yield* audit(phone, "nickname");
  yield* enter(phone, "Nickname", "Uma");
  yield* waitFor(host.getByText("Uma", { exact: true }));
  yield* waitFor(phone.getByText("You're in, Uma!"));
  yield* audit(host, "lobby");
  yield* audit(phone, "ready");
  yield* checkPicker(host);
  yield* playAndResume(host, phone, yield* wire.connected);
  yield* click(host, "Leave");
  yield* waitFor(phone.getByRole("alert").and(phone.getByText("Room closed")));
  yield* waitFor(host.getByLabel("Room code"));

  for (const touch of [false, true]) {
    const page = yield* createPage(touch);
    const name = touch ? "controller" : "board";
    yield* loadLevelFive(page, target.origin, touch);
    yield* audit(page, name);

    if (engine === chromium) {
      yield* visual(page, name);
    }

    if (!touch) {
      yield* click(page, "Settings");
      yield* waitFor(page.getByRole("dialog", { name: "Room theme" }));
      yield* audit(page, "settings");
      yield* playwright(async () => {
        await page.mouse.move(0, 0);
      });

      if (engine === chromium) {
        yield* playwright(async () => {
          await page.evaluate(async () => {
            const previews = new Image();
            previews.src = "/themes.webp";
            await previews.decode();
          });
        });
        yield* visual(page, "settings");
      }

      yield* playwright(async () => {
        await page.keyboard.press("Escape");
      });
      yield* playwright(async () => {
        await page.getByRole("dialog").waitFor({ state: "detached" });
      });
    }
  }

  assert.deepEqual(MutableList.toArray(issues), []);
  yield* Console.log(
    `${engine.name()} ${browser.version()} passed gameplay, socket recovery, accessibility and layout checks.`
  );
});

const matrix = Effect.gen(function* matrix() {
  const origin = yield* localOrigin;
  yield* Effect.forEach(
    [chromium, firefox, webkit],
    (engine) => run(engine, origin).pipe(Effect.scoped),
    { concurrency: 3, discard: true }
  );
});

BunRuntime.runMain(matrix.pipe(Effect.provide(BunServices.layer)));
