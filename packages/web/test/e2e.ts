import assert from "node:assert/strict";

import { BunRuntime } from "@effect/platform-bun";
import { Code } from "@starter/core/protocol";
import { Cause, Console, Effect, Schema } from "effect";
import { chromium } from "playwright-core";
import type { Browser, Page } from "playwright-core";

const origin = "http://127.0.0.1:6351";

const emptyLobby = (code: typeof Code.Type) =>
  `- heading "Scan to join" [level=2]
- img "Join room ${code}"
- paragraph: Or enter this code at 127.0.0.1:6351
- strong: ${code}
- heading "Your team · 0/8" [level=2]
- text: Waiting for players
- paragraph: Join from at least one phone to start.
- button "Start game →" [disabled]`;

const readyPhone = `- heading "You're in, Kai!" [level=2]
- paragraph: Look up at the shared screen. The host starts the round.
- list:
  - listitem: K Kai Ready`;

const nameTaken = (code: typeof Code.Type) =>
  `- main:
  - heading "Word Rally!" [level=1]:
    - img "Word Rally!"
  - heading "Room ${code}" [level=2]
  - text: Your nickname
  - textbox "Nickname":
    - /placeholder: Name
    - text: kai
  - button "Join game"
  - alert: Name taken
  - button "Change room"
  - button "How to play"`;

const click = (page: Page, name: string) =>
  page.getByRole("button", { name }).click();

const feedback = (page: Page, message: string) =>
  page
    .getByRole("alert")
    .and(page.getByText(message, { exact: true }))
    .waitFor();

const join = async (page: Page, name: string) => {
  await page.getByLabel("Nickname").fill(name);
  await click(page, "Join game");
};

const ready = async (page: Page) => {
  await page.getByRole("heading", { name: "You're in, Kai!" }).waitFor();
  assert.equal(await page.locator(".ready").ariaSnapshot(), readyPhone);
};

const validate = async (page: Page, code: typeof Code.Type) => {
  const field = page.getByLabel("Room code");
  await field.fill("ping");
  await click(page, "Join by code");
  await feedback(page, "Enter the four letters on the display.");
  await field.fill(code.toLowerCase());
  await click(page, "Join by code");
  await join(page, "!Kai");
  await feedback(
    page,
    "Use 1–16 letters or numbers. Spaces, _ and - are fine inside."
  );
};

const transfer = async (page: Page) => {
  // A same-origin popup inherits the opener's tab storage, just like a duplicated tab.
  const opened = page.waitForEvent("popup");
  await page.evaluate(() => {
    window.open(location.href, "_blank");
  });
  const replacement = await opened;
  await ready(replacement);
  await feedback(page, "Seat opened elsewhere");

  return replacement;
};

const exercise = async (browser: Browser) => {
  const diagnostics: string[] = [];
  const admissions: number[] = [];

  const open = async (width: number, height: number, path = "/") => {
    const context = await browser.newContext({ viewport: { width, height } });
    context.setDefaultTimeout(15_000);
    context.on("weberror", (event) => diagnostics.push(event.error().message));
    context.on("console", (event) => {
      if (event.type() === "warning" || event.type() === "error") {
        diagnostics.push(
          event.type() === "error" && event.text().includes("409 (Conflict)")
            ? event.location().url
            : event.text()
        );
      }
    });
    context.on("response", (response) => {
      if (response.url().endsWith("/admissions")) {
        admissions.push(response.status());
      }
    });
    const page = await context.newPage();
    await page.goto(origin + path);

    return page;
  };

  const host = await open(1280, 720);
  await click(host, "Host a game");

  const code = Schema.decodeUnknownSync(Code)(
    await host.locator(".code").textContent()
  );

  const lobby = host.locator(".lobby");
  assert.equal(await lobby.ariaSnapshot(), emptyLobby(code));

  const first = await open(360, 640, `/?room=${code}`);
  await join(first, "Kai");
  await ready(first);
  await host.getByText("Kai", { exact: true }).waitFor();
  const other = await open(320, 568);
  await validate(other, code);
  assert.deepEqual(admissions, [200]);
  await join(other, "kai");
  await feedback(other, "Name taken");
  assert.equal(await other.getByRole("main").ariaSnapshot(), nameTaken(code));

  const replacement = await transfer(first);
  assert.equal(await host.getByRole("listitem").count(), 1);
  await click(replacement, "Leave");
  await replacement.getByLabel("Room code").waitFor();
  await host.getByText("Waiting for players").waitFor();
  assert.equal(await lobby.ariaSnapshot(), emptyLobby(code));

  await join(other, "Kai");
  await ready(other);
  await click(host, "Start game");
  await other.getByLabel("Your guess").waitFor();
  await join(first, "Pat");
  await feedback(first, "Already playing");
  await click(host, "Leave");
  await feedback(other, "Room closed");
  await host.getByLabel("Room code").waitFor();
  await other.reload();
  await other.getByLabel("Room code").waitFor();
  assert.equal(await other.getByRole("alert").count(), 0);

  const url = `${origin}/api/rooms/${code}/admissions`;
  assert.deepEqual(admissions, [200, 409, 200, 200, 409]);
  assert.deepEqual(diagnostics, [url, url]);
};

const playwright = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new Cause.UnknownError(cause),
  });

BunRuntime.runMain(
  Effect.acquireUseRelease(
    playwright(() => chromium.launch({ channel: "msedge", headless: true })),
    (browser) => playwright(() => exercise(browser)),
    (browser) => playwright(() => browser.close()).pipe(Effect.orDie)
  ).pipe(
    Effect.andThen(
      Console.log(
        "Host and phone snapshots, validation, seat transfer, nickname reuse, late join and closure passed."
      )
    )
  )
);
