import assert from "node:assert/strict";

import { catalog } from "@starter/core/catalog";
import { points } from "@starter/core/scoring";
import { Cause, Effect } from "effect";
import { chromium } from "playwright-core";
import type { Page } from "playwright-core";

const origin = Bun.argv[2] ?? "http://127.0.0.1:6351";
const capture = Bun.argv[3] ?? "local";
const browser = await chromium.launch({ channel: "msedge", headless: true });
const issues: string[] = [];

const page = async (width: number, height: number, path = "/") => {
  const p = await browser.newPage({ viewport: { width, height } });
  p.on("pageerror", (error) => issues.push(error.message));
  p.on("console", (event) => {
    if (["error", "warning"].includes(event.type())) {
      issues.push(event.type());
    }
  });
  p.setDefaultTimeout(15_000);
  await p.goto(origin + path);

  return p;
};

const shot = async (p: Page, name: string) => {
  await p.evaluate(() => document.fonts.ready);
  await p.screenshot({ path: `.cache/${capture}/${name}.png` });
  assert.ok(
    await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    name
  );
};

const click = async (p: Page, name: string) =>
  await p.getByRole("button", { name }).click();

const join = async (p: Page, name: string) => {
  await p.getByLabel("Nickname").fill(name);
  await click(p, "Join game");
  await p.getByText(`You're in, ${name}!`).waitFor();
};

const rack = (tiles: readonly string[]) => tiles.toSorted().join("");
const latency: number[] = [];

const sequence = <A>(
  items: readonly A[],
  step: (item: A, index: number) => Promise<void>
) =>
  Effect.runPromise(
    Effect.forEach(
      items,
      (item, index) =>
        Effect.tryPromise({
          try: () => step(item, index),
          catch: (cause) => new Cause.UnknownError(cause),
        }),
      { concurrency: 1, discard: true }
    )
  );

const play = async () => {
  const host = await page(1280, 720);
  await shot(host, "home");
  await click(host, "Host a game");
  const code = await host.locator(".code").textContent();
  assert.ok(code);
  assert.ok(
    await host.getByRole("button", { name: "Start game" }).isDisabled()
  );
  const first = await page(360, 640, `/?room=${code}`);
  await join(first, "June");
  const second = await page(360, 640);
  await second.getByLabel("Room code").fill(code.toLowerCase());
  await click(second, "Join by code");
  await join(second, "Jay");
  await host.getByText("Jay", { exact: true }).waitFor();
  await shot(host, "lobby");
  await click(host, "Start game");
  let total = 0;

  const round = async (level: number) => {
    await host.locator(".board:not(.done)").waitFor();
    await first.getByLabel("Your guess").waitFor();

    const faces = await host
      .locator(".tile")
      .evaluateAll((tiles) =>
        tiles.map((t) => t.textContent?.slice(0, 1) ?? "")
      );

    const puzzle = catalog.find(
      (p) =>
        p.level === level &&
        rack(p.tiles.map((t) => (t.hidden ? "?" : t.face))) === rack(faces)
    );

    assert.ok(puzzle, `Missing level ${level} for ${faces.join("")}`);
    await shot(first, `phone-${level}`);

    if (level === 1) {
      await click(first, "Shuffle");
      const tile = first.locator(".tile").first();
      await tile.click();
      assert.ok(await tile.isDisabled());
      await click(first, "Undo");
      assert.ok(await tile.isEnabled());
      await first.setViewportSize({ width: 360, height: 328 });
      await shot(first, "keyboard");
      await first.setViewportSize({ width: 360, height: 640 });
    }

    if (level === 2) {
      await click(first, "Mystery letter");
      await first.locator(".alphabet").getByText("A", { exact: true }).click();
      assert.equal(await first.getByLabel("Your guess").inputValue(), "A");
      await click(first, "Clear");
    }

    const find = async (word: string, index: number) => {
      const phone = index % 2 ? second : first;
      const field = phone.getByLabel("Your guess");
      await field.fill(word);
      assert.equal(await field.inputValue(), word);
      const start = performance.now();
      await field.press("Enter");
      await host.locator(".found").getByText(word, { exact: true }).waitFor();
      latency.push(performance.now() - start);
      total += points(word);

      if (index === 3) {
        await shot(host, `board-${level}`);

        if (level === 1) {
          await first.reload();
          await first.getByLabel("Your guess").waitFor();
          await host.reload();
          await host.locator(".found").nth(3).waitFor();
          assert.equal(await host.locator(".found").count(), 4);
        }
      }
    };

    await sequence(puzzle.answers, find);
    await host.locator(".done").waitFor();
    await host.getByText(`${total} total pts`).waitFor();
    await shot(host, `result-${level}`);
    assert.ok(
      await host.evaluate(
        () => document.documentElement.scrollHeight <= innerHeight
      )
    );
    await click(host, level === 5 ? "Play again" : "Next level");
  };

  await sequence([1, 2, 3, 4, 5], round);
  await host.locator(".lobby").waitFor();
  assert.equal(await host.locator(".code").textContent(), code);
  assert.equal(await host.locator(".member").count(), 2);
  await shot(host, "replay");
  await click(host, "Leave");
  await first.locator(".home").waitFor();
  await second.locator(".home").waitFor();
  assert.deepEqual(issues, []);
  const sorted = latency.toSorted((a, b) => a - b);
  process.stdout.write(
    `${capture} • 5 levels, ${total} points, ${sorted.length} finds. Enter to visible discovery p50 ${sorted[Math.floor(sorted.length / 2)]?.toFixed(0)} ms, p95 ${sorted[Math.floor(sorted.length * 0.95)]?.toFixed(0)} ms. Resume, replay and exit passed.\n`
  );
};

try {
  await play();
} finally {
  await browser.close();
}
