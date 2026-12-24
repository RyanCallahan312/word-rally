import assert from "node:assert/strict";

import { BunPath, BunRuntime, BunStdio } from "@effect/platform-bun";
import { points } from "@word-rally/core/scoring";
import {
  Array as Arr,
  Console,
  Duration,
  Effect,
  Iterable,
  MutableList,
  Number as Num,
  Option,
  Path,
  Schema,
  Stdio,
  String as Str,
  pipe,
} from "effect";
import type { Page } from "playwright-core";

import {
  browser,
  click,
  diagnostics,
  join,
  playwright,
  readCode,
  readPuzzle,
  waitFor,
} from "./browser.ts";

const Target = Schema.Struct({
  origin: Schema.URLFromString,
  capture: Schema.NonEmptyString,
});

const Progress = Schema.Struct({
  total: Schema.Int,
  latency: Schema.Array(Schema.Duration),
});

const setup = Effect.gen(function* setup() {
  const stdio = yield* Stdio.Stdio;
  const path = yield* Path.Path;

  const [address = "http://127.0.0.1:6351", folder = "local"] =
    yield* stdio.args;

  const { origin: target, capture } = yield* Schema.decodeEffect(Target)({
    origin: address,
    capture: folder,
  });

  const edge = yield* browser;
  const issues = MutableList.make<string>();

  const page = Effect.fn("Campaign.page")(function* page(
    width: number,
    height: number,
    route = "/"
  ) {
    const p = yield* playwright(
      async () => await edge.newPage({ viewport: { width, height } })
    );

    yield* diagnostics(p, issues);
    p.setDefaultTimeout(15_000);
    yield* playwright(async () => await p.goto(target.origin + route));

    return p;
  });

  const shot = Effect.fn("Campaign.shot")(function* shot(
    p: Page,
    name: string
  ) {
    yield* playwright(
      async () => await p.evaluate(async () => await document.fonts.ready)
    );
    yield* playwright(
      async () =>
        await p.screenshot({
          path: path.join(".cache", capture, `${name}.png`),
        })
    );
    assert.ok(
      yield* playwright(
        async () =>
          await p.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth
          )
      ),
      name
    );
  });

  const host = yield* page(1280, 720);
  yield* shot(host, "home");
  yield* click(host, "Host a game");

  const code = yield* readCode(host);

  assert.ok(
    yield* playwright(
      async () =>
        await host.getByRole("button", { name: "Start game" }).isDisabled()
    )
  );

  const first = yield* page(360, 640, `/?room=${code}`);
  yield* join(first, "June");
  yield* waitFor(first.getByText("You're in, June!"));

  const second = yield* page(360, 640);
  yield* playwright(async () => {
    await second.getByLabel("Room code").fill(Str.toLowerCase(code));
  });
  yield* click(second, "Join by code");
  yield* join(second, "Jay");
  yield* waitFor(second.getByText("You're in, Jay!"));
  yield* waitFor(host.getByText("Jay", { exact: true }));
  yield* shot(host, "lobby");
  yield* click(host, "Start game");

  return { host, first, second, code, shot, capture, issues };
});

type Game = Effect.Success<typeof setup>;

const controls = Effect.fn("Campaign.controls")(function* controls(
  { first, shot }: Game,
  level: number
) {
  yield* shot(first, `phone-${level}`);

  if (level === 1) {
    yield* click(first, "Shuffle");
    const tile = first.locator(".tile").first();
    yield* playwright(async () => {
      await tile.click();
    });
    assert.ok(yield* playwright(async () => await tile.isDisabled()));
    yield* click(first, "Undo");
    assert.ok(yield* playwright(async () => await tile.isEnabled()));
    yield* playwright(async () => {
      await first.setViewportSize({ width: 360, height: 328 });
    });
    yield* shot(first, "keyboard");
    yield* playwright(async () => {
      await first.setViewportSize({ width: 360, height: 640 });
    });
  }

  if (level === 2) {
    yield* click(first, "Mystery letter");
    yield* playwright(async () => {
      await first.locator(".alphabet").getByText("A", { exact: true }).click();
    });
    assert.equal(
      yield* playwright(
        async () => await first.getByLabel("Your guess").inputValue()
      ),
      "A"
    );
    yield* click(first, "Clear");
  }
});

const resume = Effect.fn("Campaign.resume")(function* resume({
  host,
  first,
}: Game) {
  yield* playwright(async () => await first.reload());
  yield* waitFor(first.getByLabel("Your guess"));
  yield* playwright(async () => await host.reload());
  yield* waitFor(host.locator(".found").nth(3));
  assert.equal(
    yield* playwright(async () => await host.locator(".found").count()),
    4
  );
});

const guess = Effect.fn("Campaign.guess")(function* guess(
  host: Page,
  phone: Page,
  word: string
) {
  const field = phone.getByLabel("Your guess");
  yield* playwright(async () => {
    await field.fill(word);
  });
  assert.equal(yield* playwright(async () => await field.inputValue()), word);

  const [elapsed] = yield* playwright(async () => {
    await field.press("Enter");
  }).pipe(
    Effect.andThen(
      waitFor(host.locator(".found").getByText(word, { exact: true }))
    ),
    Effect.timed
  );

  return elapsed;
});

const play = Effect.gen(function* play() {
  const game = yield* setup;
  const { host, first, second, code, shot } = game;

  const round = Effect.fn("Campaign.round")(function* round(
    previous: typeof Progress.Type,
    level: number
  ) {
    const puzzle = yield* readPuzzle(host, first, level);
    yield* controls(game, level);

    const find = Effect.fnUntraced(function* find(word: string, index: number) {
      const elapsed = yield* guess(host, index % 2 ? second : first, word);

      if (index === 3) {
        yield* shot(host, `board-${level}`);

        if (level === 1) {
          yield* resume(game);
        }
      }

      return elapsed;
    });

    const latency = yield* Effect.forEach(puzzle.answers, find, {
      concurrency: 1,
    });

    const total =
      previous.total + pipe(puzzle.answers, Iterable.map(points), Num.sumAll);

    yield* waitFor(host.locator(".done"));
    yield* waitFor(host.getByText(`${total} total pts`));
    yield* shot(host, `result-${level}`);
    assert.ok(
      yield* playwright(
        async () =>
          await host.evaluate(
            () => document.documentElement.scrollHeight <= innerHeight
          )
      )
    );
    yield* click(host, level === 5 ? "Play again" : "Next level");

    return Progress.make({
      total,
      latency: Arr.appendAll(previous.latency, latency),
    });
  });

  const { total, latency } = yield* Effect.reduce(
    Arr.range(1, 5),
    () => Progress.make({ total: 0, latency: [] }),
    round
  );

  yield* waitFor(host.locator(".lobby"));
  assert.equal(yield* readCode(host), code);
  assert.equal(
    yield* playwright(async () => await host.locator(".member").count()),
    2
  );
  yield* shot(host, "replay");
  yield* click(host, "Leave");
  yield* waitFor(first.locator(".home"));
  yield* waitFor(second.locator(".home"));
  assert.deepEqual(MutableList.toArray(game.issues), []);

  const sorted = Arr.sort(latency, Duration.Order);

  const percentile = (fraction: number) => {
    const sample = Arr.get(sorted, Math.floor(sorted.length * fraction));
    assert.ok(Option.isSome(sample));

    return Duration.toMillis(sample.value).toFixed(0);
  };

  yield* Console.log(
    `${game.capture} • 5 levels, ${total} points, ${sorted.length} finds. Enter to visible discovery p50 ${percentile(0.5)} ms, p95 ${percentile(0.95)} ms. Resume, replay and exit passed.`
  );
});

BunRuntime.runMain(
  play.pipe(Effect.scoped, Effect.provide([BunPath.layer, BunStdio.layer]))
);
