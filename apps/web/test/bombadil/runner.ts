import assert from "node:assert/strict";

import { BunRuntime, BunStdio } from "@effect/platform-bun";
import {
  Config,
  Console,
  Deferred,
  Effect,
  Match,
  Random,
  Schema,
} from "effect";
import type { Route, WebSocketRoute } from "playwright-core";

import {
  click,
  join,
  launchBrowser,
  localOrigin,
  playwright,
  readCode,
  readPuzzle,
  waitFor,
} from "../browser.ts";
import { monitor } from "./spec.ts";

// A finite weighted bag draws without replacement. Even a smoke run exercises
// both navigation paths and both ways out of the mystery picker.
const Action = Schema.Literals([
  "tap",
  "type",
  "backspace",
  "shuffle",
  "submit",
  "theme",
  "resize",
  "reload",
  "history",
  "pick",
  "escape",
]);

type ActionName = typeof Action.Type;

const weights = {
  tap: 4,
  type: 4,
  backspace: 2,
  shuffle: 2,
  submit: 2,
  theme: 3,
  resize: 3,
  reload: 1,
  history: 1,
  pick: 1,
  escape: 1,
} satisfies Record<ActionName, number>;

const open = Effect.fn("Explorer.open")(function* open(
  edge: Effect.Success<ReturnType<typeof launchBrowser>>,
  url: string,
  width: number,
  height: number,
  errors: string[]
) {
  const page = yield* playwright(
    async () => await edge.newPage({ viewport: { width, height } })
  );

  page.setDefaultTimeout(10_000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("crash", () => errors.push("Page crashed"));
  page.on("console", (event) => {
    if (event.type() === "error" || event.type() === "warning") {
      errors.push(event.text());
    }
  });

  yield* playwright(
    async () =>
      await page.addInitScript(() => {
        document.addEventListener(
          "webglcontextlost",
          (event) => {
            if (
              [...document.querySelectorAll("canvas")].some(
                (canvas) => canvas === event.target
              )
            ) {
              throw new Error("Live WebGL context lost");
            }
          },
          true
        );
      })
  );
  yield* playwright(async () => await page.goto(url));

  return page;
});

const setup = Effect.gen(function* setup() {
  const { origin } = yield* localOrigin;
  const edge = yield* launchBrowser(["--disable-back-forward-cache"]);
  const errors: string[] = [];
  const host = yield* open(edge, origin, 1280, 720, errors);
  yield* click(host, "Host a game");
  const code = yield* readCode(host);
  const phone = yield* open(edge, `${origin}/?room=${code}`, 360, 640, errors);
  const watch = monitor(host, phone, code, errors);
  const empty = yield* watch.sample();
  assert.ok(empty.host.lobby);
  assert.equal(empty.host.players, 0);
  yield* join(phone, "QA7");
  yield* waitFor(host.getByText("QA7", { exact: true }));
  yield* waitFor(phone.locator(".ready"));
  const joined = yield* watch.sample();
  assert.equal(joined.host.players, 1);
  yield* click(host, "Start game");
  yield* watch.sample(true);

  return { host, phone, ...watch };
});

type Room = Effect.Success<typeof setup>;

const submit = Effect.fn("Explorer.submit")(function* submit(room: Room) {
  const { phone, secret, sample, eventually } = room;
  const word = yield* Random.choice(secret);
  yield* playwright(async () => {
    await phone.getByLabel("Your guess").fill(word);
  });
  const before = yield* sample();
  assert.equal(before.phone.draft, word);
  assert.equal(before.phone.sendDisabled, false);
  yield* click(phone, "Send");
  secret.delete(word);
  yield* eventually(
    `receipt and discovery for ${word}`,
    (state) =>
      state.host.found.includes(word) &&
      (state.phone.feedback.startsWith(`${word} `) ||
        (secret.size === 0 && !state.phone.playing && state.phone.online))
  );
});

const switchTheme = Effect.fn("Explorer.theme")(function* switchTheme(
  room: Room
) {
  const { host, phone, sample, eventually } = room;
  const field = phone.getByLabel("Your guess");
  const word = yield* Random.choice(room.secret);
  yield* playwright(async () => {
    await field.fill(word.slice(0, 3));
  });
  const before = yield* sample();
  assert.equal(before.phone.draft.length, 3);

  const [id, name] = Match.value(before.host.theme).pipe(
    Match.when("49", () => ["37", "Mochi Kittens"] as const),
    Match.when("37", () => ["40", "Jolly Kraken"] as const),
    Match.when("40", () => ["61", "Kaiju Siege"] as const),
    Match.orElse(() => ["49", "Vertigo"] as const)
  );

  yield* click(host, "Settings");
  const dialog = host.getByRole("dialog", { name: "Room theme" });
  yield* waitFor(dialog);
  const opened = yield* sample();
  assert.ok(opened.host.settingsOpen);
  yield* playwright(async () => {
    await dialog.getByRole("button", { name, exact: true }).click();
  });
  yield* eventually(`both screens show ${name}`, (state) => {
    assert.equal(state.phone.draft, before.phone.draft);

    return state.host.theme === id && state.phone.theme === id;
  });
  yield* click(host, "Clear");
  yield* waitFor(dialog.getByText("Pick more to shuffle", { exact: false }));
  yield* id === "37"
    ? playwright(async () => {
        await host.keyboard.press("Escape");
      })
    : click(host, "Done");
  yield* eventually("settings closed", (state) => !state.host.settingsOpen);
  assert.equal((yield* sample()).phone.draft, before.phone.draft);
});

const mystery = Effect.fn("Explorer.mystery")(function* mystery(
  room: Room,
  escape: boolean
) {
  const { phone, sample, eventually } = room;
  yield* click(phone, "Clear");
  yield* click(phone, "Mystery letter");
  yield* eventually("mystery choices", (state) => state.phone.picker);
  const face = yield* Random.choice("ABCDEFGHIJKLMNOPQRSTUVWXYZ");

  yield* escape
    ? playwright(async () => {
        await phone.keyboard.press("Escape");
      })
    : playwright(async () => {
        await phone
          .locator(".alphabet")
          .getByRole("button", { name: face, exact: true })
          .click();
      });

  yield* eventually("mystery picker dismissed", (state) => !state.phone.picker);
  assert.equal((yield* sample()).phone.draft, escape ? "" : face);
});

const resume = Effect.fn("Explorer.resume")(function* resume(
  room: Room,
  history: boolean
) {
  const { phone } = room;

  if (history) {
    yield* playwright(async () => await phone.goto("about:blank"));
    yield* playwright(async () => await phone.goBack({ waitUntil: "commit" }));
  } else {
    yield* playwright(async () => await phone.reload());
  }

  yield* waitFor(phone.getByLabel("Your guess"));
  yield* room.eventually(
    "phone restored",
    (state) => state.phone.online && state.phone.playing
  );
});

// Hold admission after a transport loss, so even a very fast local server
// exposes the offline state with a complete, otherwise sendable draft.
const disconnect = Effect.fn("Explorer.disconnect")(function* disconnect(
  room: Room
) {
  const { phone, eventually, secret } = room;

  const socket =
    yield* Deferred.make<readonly [WebSocketRoute, WebSocketRoute]>();

  const reconnect = yield* Deferred.make<Route>();

  // Playwright has no unrouteWebSocket. Retire the matcher after the probe;
  // later sockets go directly to the server without interception.
  let intercept = true;
  let held: Route | undefined;

  const hold = (route: Route) => {
    held = route;
    Deferred.doneUnsafe(reconnect, Effect.succeed(route));
  };

  yield* Effect.acquireUseRelease(
    playwright(async () => {
      await phone.routeWebSocket(
        () => intercept,
        (client) => {
          const server = client.connectToServer();
          Deferred.doneUnsafe(
            socket,
            Effect.succeed([client, server] as const)
          );
        }
      );
    }),
    () =>
      Effect.gen(function* probe() {
        yield* resume(room, false);

        const pair = yield* Deferred.await(socket).pipe(
          Effect.timeout("6 seconds")
        );

        const word = yield* Random.choice(secret);
        yield* playwright(async () => {
          await phone.getByLabel("Your guess").fill(word);
        });

        yield* Effect.acquireUseRelease(
          playwright(
            async () => await phone.route("**/admissions", hold, { times: 1 })
          ),
          () =>
            Effect.gen(function* interrupt() {
              for (const side of pair) {
                yield* playwright(async () => {
                  await side.close({
                    code: 3012,
                    reason: "test interruption",
                  });
                });
              }

              const retry = yield* Deferred.await(reconnect).pipe(
                Effect.timeout("6 seconds")
              );

              yield* eventually(
                "offline draft",
                ({ phone: view }) =>
                  view.playing && !view.online && view.draft === word
              );
              yield* playwright(async () => {
                await retry.continue();
                held = undefined;
              }).pipe(Effect.uninterruptible);
              yield* eventually(
                "reconnected draft",
                ({ phone: view }) => view.online && view.draft === word
              );
            }),
          () =>
            playwright(async () => {
              await phone.unroute("**/admissions", hold);
              await held?.abort();
            }).pipe(Effect.orDie)
        );
      }),
    () =>
      Effect.sync(() => {
        intercept = false;
      })
  );
});

const explore = Effect.fn("Explorer.explore")(function* explore(room: Room) {
  const { host, phone, sample, secret } = room;
  const field = phone.getByLabel("Your guess");
  const tiles = phone.locator(".rack button:enabled");

  const chooseTile = Effect.gen(function* chooseTile() {
    if ((yield* playwright(async () => await tiles.count())) === 0) {
      yield* click(phone, "Clear");
    }

    const available = yield* playwright(async () => await tiles.all());

    return yield* Random.choice(available);
  });

  const actions = {
    tap: chooseTile.pipe(
      Effect.flatMap((tile) =>
        playwright(async () => {
          await tile.click();
        })
      )
    ),
    type: chooseTile.pipe(
      Effect.flatMap((tile) =>
        playwright(async () => {
          const label = await tile.getAttribute("aria-label");
          const face = label?.at(0);
          assert.ok(face !== undefined);
          await field.press("End");
          await field.press(face);
        })
      )
    ),
    backspace: playwright(async () => {
      await field.press("Backspace");
    }),
    shuffle: click(phone, "Shuffle"),
    submit: submit(room),
    theme: switchTheme(room),
    resize: Random.choice([
      { width: 320, height: 568 },
      { width: 390, height: 400 },
      { width: 640, height: 360 },
    ]).pipe(
      Effect.flatMap((size) =>
        playwright(async () => {
          await phone.setViewportSize(size);
        })
      )
    ),
    reload: resume(room, false),
    history: resume(room, true),
    pick: mystery(room, false),
    escape: mystery(room, true),
  };

  const round = Effect.fnUntraced(function* round(level: number) {
    const puzzle = yield* readPuzzle(host, phone, level);

    for (const word of puzzle.answers) {
      secret.add(word);
    }

    yield* room.eventually(
      "round themes agree",
      ({ host: board, phone: controller }) => board.theme === controller.theme
    );
  });

  yield* round(1);

  const plan = yield* Random.shuffle(
    Action.literals.flatMap((action) =>
      Array.from({ length: weights[action] }, () => action)
    )
  );

  // Only the second rack has a mystery tile. Finish the first one via the
  // same checked submissions, then exercise both picker exits before reveal.
  const hidden = Schema.is(Action.pick(["pick", "escape"]));

  for (const action of plan.filter((item) => !hidden(item))) {
    yield* actions[action].pipe(Effect.withSpan(`Explorer.${action}`));
    yield* sample();
  }

  yield* disconnect(room);

  while (secret.size > 0) {
    yield* submit(room);
  }

  yield* waitFor(host.locator(".board.done"));
  yield* click(host, "Next level");
  yield* round(2);
  yield* actions.theme;
  yield* actions.resize;
  yield* actions.shuffle;
  yield* sample();

  for (const action of plan.filter(hidden)) {
    yield* actions[action];
    yield* sample();
  }

  yield* submit(room);
  yield* click(host, "Leave");
  yield* waitFor(phone.getByRole("alert").and(phone.getByText("Room closed")));
  yield* waitFor(host.getByLabel("Room code"));
  yield* sample();

  return plan.length + 3;
});

const run = Effect.gen(function* run() {
  const seed = yield* Config.String("BOMBADIL_SEED").pipe(
    Config.withDefault("42")
  );

  yield* Console.log(`Word Rally browser exploration: seed ${seed}`);
  const room = yield* setup;
  const count = yield* explore(room).pipe(Random.withSeed(seed));
  yield* Console.log(
    `${count} weighted actions, two rounds and all temporal checks passed.`
  );
});

BunRuntime.runMain(
  run.pipe(
    Effect.timeout("2 minutes"),
    Effect.scoped,
    Effect.provide(BunStdio.layer)
  )
);
