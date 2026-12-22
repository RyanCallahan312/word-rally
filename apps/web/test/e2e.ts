import assert from "node:assert/strict";

import { BunRuntime, BunStdio } from "@effect/platform-bun";
import { Theme } from "@word-rally/core/protocol";
import type { Code, ThemeData } from "@word-rally/core/protocol";
import { Console, Deferred, Effect, MutableList, String as Str } from "effect";
import type {
  ConsoleMessage,
  Locator,
  Page,
  Response,
  WebError,
} from "playwright-core";

import {
  browser,
  click,
  join,
  localOrigin,
  playwright,
  readCode,
  readPuzzle,
  waitFor,
} from "./browser.ts";

const emptyLobby = Effect.fn("E2E.emptyLobby")(function* emptyLobby(
  lobby: Locator,
  code: typeof Code.Type
) {
  yield* waitFor(
    lobby.getByRole("heading", { name: "Scan to join", level: 2, exact: true })
  );
  yield* waitFor(
    lobby.getByRole("img", { name: `Join room ${code}`, exact: true })
  );
  yield* waitFor(lobby.getByText(code, { exact: true }));
  yield* waitFor(
    lobby.getByRole("heading", {
      name: "Your team · 0/8",
      level: 2,
      exact: true,
    })
  );
  yield* waitFor(lobby.getByText("Waiting for players", { exact: true }));

  yield* waitFor(
    lobby.getByRole("button", {
      name: "Start game →",
      exact: true,
      disabled: true,
    })
  );
  assert.equal(
    yield* playwright(async () => await lobby.getByRole("listitem").count()),
    0
  );
});

const nameTaken = Effect.fn("E2E.nameTaken")(function* nameTaken(
  page: Page,
  code: typeof Code.Type
) {
  const main = page.getByRole("main");
  yield* waitFor(
    main.getByRole("alert").and(main.getByText("Name taken", { exact: true }))
  );
  yield* waitFor(
    main
      .getByRole("heading", { name: "Word Rally!", level: 1, exact: true })
      .getByRole("img", { name: "Word Rally!", exact: true })
  );
  yield* waitFor(
    main.getByRole("heading", { name: `Room ${code}`, level: 2, exact: true })
  );
  yield* waitFor(main.getByText("Your nickname", { exact: true }));

  const nickname = main
    .getByRole("textbox", { name: "Nickname", exact: true })
    .and(main.getByPlaceholder("Name", { exact: true }));

  assert.equal(
    yield* playwright(async () => await nickname.inputValue()),
    "kai"
  );

  for (const name of ["Join game", "Change room", "How to play"]) {
    yield* waitFor(
      main.getByRole("button", { name, exact: true, disabled: false })
    );
  }
});

const feedback = (page: Page, message: string) =>
  waitFor(
    page.getByRole("alert").and(page.getByText(message, { exact: true }))
  );

const themed = (page: Page, id: ThemeData) =>
  waitFor(page.locator(`.room[data-theme="${id}"]`));

const selectTheme = Effect.fn("E2E.selectTheme")(function* selectTheme(
  host: Page,
  name: string,
  id: ThemeData
) {
  yield* click(host, "Settings");
  const picker = host.getByRole("dialog", { name: "Room theme" });
  yield* waitFor(picker);
  assert.equal(
    yield* playwright(
      async () => await picker.locator(".swatch[aria-pressed]").count()
    ),
    Theme.literals.length
  );
  yield* playwright(async () => {
    await picker.getByRole("button", { name, exact: true }).click();
  });
  yield* themed(host, id);
  yield* waitFor(
    picker.getByRole("button", { name, exact: true, pressed: true })
  );
  yield* click(host, "Clear");
  yield* waitFor(picker.getByText("Pick more to shuffle", { exact: false }));
  yield* click(host, "Done");
});

const restyleRound = Effect.fn("E2E.restyleRound")(function* restyleRound(
  host: Page,
  phone: Page
) {
  const puzzle = yield* readPuzzle(host, phone, 1);
  const [word] = puzzle.answers;
  assert.ok(word !== undefined && word.length > 0);
  const guess = phone.getByLabel("Your guess");
  yield* playwright(async () => {
    await guess.fill(word);
  });
  yield* selectTheme(host, "Vault Heist", "22");
  yield* themed(phone, "22");
  assert.equal(yield* playwright(async () => await guess.inputValue()), word);
  yield* selectTheme(host, "Vertigo", "49");
  yield* themed(phone, "49");
  yield* waitFor(phone.locator(".tile:has(.prism)").first());
  assert.equal(yield* playwright(async () => await guess.inputValue()), word);
  yield* selectTheme(host, "Classic", "classic");
  yield* themed(phone, "classic");
  assert.equal(yield* playwright(async () => await guess.inputValue()), word);

  yield* selectTheme(host, "Kaiju Siege", "61");
  yield* waitFor(phone.locator('.room[data-scene="0"] > .story-art'));
  yield* click(phone, "Send");
  yield* waitFor(host.locator(".found").first());
  const scored = '.room[data-scene]:not([data-scene="0"])';
  yield* waitFor(host.locator(scored));

  const beat = yield* playwright(
    async () =>
      await host
        .locator(scored)
        .evaluate(({ dataset: { scene } }: HTMLElement) => scene)
  );

  assert.ok(beat !== undefined && beat.length > 0);
  const sameScene = `.room[data-scene="${beat}"] > .story-art`;

  yield* waitFor(phone.locator(sameScene));
  yield* selectTheme(host, "Lantern Express", "41");
  yield* themed(phone, "41");
  yield* waitFor(host.locator(sameScene));
  yield* waitFor(phone.locator(sameScene));
});

const ready = Effect.fn("E2E.ready")(function* ready(page: Page) {
  const panel = page.locator(".ready");
  yield* waitFor(
    panel.getByRole("heading", {
      name: "You're in, Kai!",
      level: 2,
      exact: true,
    })
  );
  yield* themed(page, "07");
  assert.equal(
    yield* playwright(
      async () => await page.getByRole("button", { name: "Settings" }).count()
    ),
    0
  );
  yield* waitFor(
    panel.getByText(
      "Look up at the shared screen. The host starts the round.",
      { exact: true }
    )
  );
  const member = panel.getByRole("list").getByRole("listitem");

  for (const text of ["K", "Kai", "Ready"]) {
    yield* waitFor(member.getByText(text, { exact: true }));
  }

  assert.equal(yield* playwright(async () => await member.count()), 1);
});

const validate = Effect.fn("E2E.validate")(function* validate(
  page: Page,
  code: typeof Code.Type
) {
  const field = page.getByLabel("Room code");
  yield* playwright(async () => {
    await field.fill("ping");
  });
  yield* click(page, "Join by code");
  yield* feedback(page, "Enter the four letters on the display.");
  yield* playwright(async () => {
    await field.fill(Str.toLowerCase(code));
  });
  yield* click(page, "Join by code");
  yield* join(page, "!Kai");
  yield* feedback(
    page,
    "Use 1–16 letters or numbers. Spaces, _ and - are fine inside."
  );
});

const transfer = Effect.fn("E2E.transfer")(function* transfer(page: Page) {
  const opened = yield* Deferred.make<Page>();

  const onPopup = (popup: Page) => {
    Deferred.doneUnsafe(opened, Effect.succeed(popup));
  };

  // The same-origin popup inherits the opener's tab storage. Listen before opening it.
  const replacement = yield* Effect.acquireUseRelease(
    Effect.sync(() => page.once("popup", onPopup)),
    () =>
      playwright(async () => {
        await page.evaluate(() => {
          window.open(location.href, "_blank");
        });
      }).pipe(
        Effect.andThen(Deferred.await(opened)),
        Effect.timeout("15 seconds")
      ),
    () => Effect.sync(() => page.off("popup", onPopup))
  );

  yield* ready(replacement);
  yield* feedback(page, "Seat opened elsewhere");

  return replacement;
});

const exercise = Effect.gen(function* exercise() {
  const { origin } = yield* localOrigin;
  const edge = yield* browser;
  const diagnostics = MutableList.make<string>();
  const admissions = MutableList.make<number>();

  const onError = (event: WebError) => {
    MutableList.append(diagnostics, event.error().message);
  };

  const onConsole = (event: ConsoleMessage) => {
    if (event.type() === "warning" || event.type() === "error") {
      MutableList.append(
        diagnostics,
        event.type() === "error" && event.text().includes("409 (Conflict)")
          ? event.location().url
          : event.text()
      );
    }
  };

  const onResponse = (response: Response) => {
    if (response.url().endsWith("/admissions")) {
      MutableList.append(admissions, response.status());
    }
  };

  const open = Effect.fn("E2E.open")(function* open(
    width: number,
    height: number,
    path = "/"
  ) {
    const context = yield* playwright(
      async () => await edge.newContext({ viewport: { width, height } })
    );

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        context.setDefaultTimeout(15_000);
        context.on("weberror", onError);
        context.on("console", onConsole);
        context.on("response", onResponse);
      }),
      () =>
        Effect.sync(() => {
          context.off("weberror", onError);
          context.off("console", onConsole);
          context.off("response", onResponse);
        })
    );

    const page = yield* playwright(async () => await context.newPage());
    yield* playwright(async () => await page.goto(origin + path));

    return page;
  });

  const host = yield* open(1280, 720);
  yield* click(host, "Host a game");

  const code = yield* readCode(host);

  const lobby = host.locator(".lobby");
  yield* emptyLobby(lobby, code);
  yield* themed(host, "classic");
  yield* selectTheme(host, "Desert Highway", "07");

  const first = yield* open(360, 640, `/?room=${code}`);
  yield* join(first, "Kai");
  yield* ready(first);
  yield* waitFor(host.getByText("Kai", { exact: true }));
  const other = yield* open(320, 568);
  yield* validate(other, code);
  assert.deepEqual(MutableList.toArray(admissions), [200]);
  yield* join(other, "kai");
  yield* nameTaken(other, code);

  const replacement = yield* transfer(first);
  assert.equal(
    yield* playwright(async () => await host.getByRole("listitem").count()),
    1
  );
  yield* click(replacement, "Leave");
  yield* waitFor(replacement.getByLabel("Room code"));
  yield* emptyLobby(lobby, code);

  yield* join(other, "Kai");
  yield* ready(other);
  yield* click(host, "Start game");
  yield* restyleRound(host, other);
  yield* join(first, "Pat");
  yield* feedback(first, "Already playing");
  yield* click(host, "Leave");
  yield* feedback(other, "Room closed");
  yield* waitFor(host.getByLabel("Room code"));
  yield* playwright(async () => await other.reload());
  yield* waitFor(other.getByLabel("Room code"));
  assert.equal(
    yield* playwright(async () => await other.getByRole("alert").count()),
    0
  );

  const url = `${origin}/api/rooms/${code}/admissions`;
  assert.deepEqual(MutableList.toArray(admissions), [200, 409, 200, 200, 409]);
  assert.deepEqual(MutableList.toArray(diagnostics), [url, url]);
});

BunRuntime.runMain(
  exercise.pipe(
    Effect.scoped,
    Effect.provide(BunStdio.layer),
    Effect.andThen(
      Console.log(
        "Host and phone accessibility checks, shared themes, draft preservation, validation, seat transfer, nickname reuse, late join and closure passed."
      )
    )
  )
);
