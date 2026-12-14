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

const emptyLobby = (code: typeof Code.Type, address: string) =>
  `- heading "Scan to join" [level=2]
- img "Join room ${code}"
- paragraph: Or enter this code at ${address}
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

const feedback = (page: Page, message: string) =>
  waitFor(
    page.getByRole("alert").and(page.getByText(message, { exact: true }))
  );

const snapshot = (locator: Locator) => playwright(() => locator.ariaSnapshot());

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
    yield* playwright(() => picker.locator(".swatch[aria-pressed]").count()),
    Theme.literals.length
  );
  yield* playwright(() =>
    picker.getByRole("button", { name, exact: true }).click()
  );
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
  assert.ok(word);
  const guess = phone.getByLabel("Your guess");
  yield* playwright(() => guess.fill(word));
  yield* selectTheme(host, "Vault Heist", "22");
  yield* themed(phone, "22");
  assert.equal(yield* playwright(() => guess.inputValue()), word);
  yield* selectTheme(host, "Vertigo", "49");
  yield* themed(phone, "49");
  yield* waitFor(phone.locator(".tile:has(.prism)").first());
  assert.equal(yield* playwright(() => guess.inputValue()), word);
  yield* selectTheme(host, "Classic", "classic");
  yield* themed(phone, "classic");
  assert.equal(yield* playwright(() => guess.inputValue()), word);

  yield* selectTheme(host, "Kaiju Siege", "61");
  yield* waitFor(phone.locator('.room[data-scene="0"] > .story-art'));
  yield* click(phone, "Send");
  yield* waitFor(host.locator(".found").first());
  const scored = '.room[data-scene]:not([data-scene="0"])';
  yield* waitFor(host.locator(scored));

  const beat = yield* playwright(() =>
    host
      .locator(scored)
      .evaluate(({ dataset: { scene } }: HTMLElement) => scene)
  );

  assert.ok(beat);
  const sameScene = `.room[data-scene="${beat}"] > .story-art`;

  yield* waitFor(phone.locator(sameScene));
  yield* selectTheme(host, "Lantern Express", "41");
  yield* themed(phone, "41");
  yield* waitFor(host.locator(sameScene));
  yield* waitFor(phone.locator(sameScene));
});

const ready = Effect.fn("E2E.ready")(function* ready(page: Page) {
  yield* waitFor(page.getByRole("heading", { name: "You're in, Kai!" }));
  yield* themed(page, "07");
  assert.equal(
    yield* playwright(() =>
      page.getByRole("button", { name: "Settings" }).count()
    ),
    0
  );
  assert.equal(yield* snapshot(page.locator(".ready")), readyPhone);
});

const validate = Effect.fn("E2E.validate")(function* validate(
  page: Page,
  code: typeof Code.Type
) {
  const field = page.getByLabel("Room code");
  yield* playwright(() => field.fill("ping"));
  yield* click(page, "Join by code");
  yield* feedback(page, "Enter the four letters on the display.");
  yield* playwright(() => field.fill(Str.toLowerCase(code)));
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
      playwright(() =>
        page.evaluate(() => {
          window.open(location.href, "_blank");
        })
      ).pipe(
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
  const target = yield* localOrigin;
  const { origin } = target;
  const edge = yield* browser;
  const diagnostics = MutableList.make<string>();
  const admissions = MutableList.make<number>();

  const onError = (event: WebError) =>
    MutableList.append(diagnostics, event.error().message);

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
    const context = yield* playwright(() =>
      edge.newContext({ viewport: { width, height } })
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

    const page = yield* playwright(() => context.newPage());
    yield* playwright(() => page.goto(origin + path));

    return page;
  });

  const host = yield* open(1280, 720);
  yield* click(host, "Host a game");

  const code = yield* readCode(host);

  const lobby = host.locator(".lobby");
  assert.equal(yield* snapshot(lobby), emptyLobby(code, target.host));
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
  yield* feedback(other, "Name taken");
  assert.equal(yield* snapshot(other.getByRole("main")), nameTaken(code));

  const replacement = yield* transfer(first);
  assert.equal(yield* playwright(() => host.getByRole("listitem").count()), 1);
  yield* click(replacement, "Leave");
  yield* waitFor(replacement.getByLabel("Room code"));
  yield* waitFor(host.getByText("Waiting for players"));
  assert.equal(yield* snapshot(lobby), emptyLobby(code, target.host));

  yield* join(other, "Kai");
  yield* ready(other);
  yield* click(host, "Start game");
  yield* restyleRound(host, other);
  yield* join(first, "Pat");
  yield* feedback(first, "Already playing");
  yield* click(host, "Leave");
  yield* feedback(other, "Room closed");
  yield* waitFor(host.getByLabel("Room code"));
  yield* playwright(() => other.reload());
  yield* waitFor(other.getByLabel("Room code"));
  assert.equal(yield* playwright(() => other.getByRole("alert").count()), 0);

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
        "Host and phone snapshots, shared themes, draft preservation, validation, seat transfer, nickname reuse, late join and closure passed."
      )
    )
  )
);
