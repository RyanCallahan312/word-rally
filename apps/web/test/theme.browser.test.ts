// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"handleDisabledFileLoadingAsSuccess":true}}

import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import {
  TestAnimationFrames,
  TestGlobalEvents,
  TestMediaQueries,
} from "effect/ui/html/testing";

import { observeScreen } from "#theme/browser";

const preference = "(prefers-reduced-motion: reduce)";

const sources = Layer.mergeAll(
  TestAnimationFrames.layer,
  TestGlobalEvents.layer,
  TestMediaQueries.layer
);

// The DOM queues observer callbacks at the next microtask checkpoint.
const flush = Effect.tryPromise({
  try: async () => {
    await Promise.resolve();
  },
  catch: String,
});

const tick = TestAnimationFrames.fire;
const root = document.documentElement;
const css = (name: string) => root.style.getPropertyValue(`--${name}`);

const animations = () =>
  [...document.body.querySelectorAll("*")].flatMap((node) =>
    node.getAnimations()
  );

const setup = Effect.gen(function* setup() {
  const room = document.createElement("main");
  room.className = "room";
  room.dataset["theme"] = "61";
  document.body.append(room);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      room.remove();

      for (const link of document.head.querySelectorAll("link")) {
        link.remove();
      }

      root.removeAttribute("style");

      for (const attr of ["data-flip", "data-hit", "data-press"]) {
        root.removeAttribute(attr);
      }
    })
  );

  const screen = yield* observeScreen(window);

  // Settle Happy DOM's eagerly created finished promises before screen teardown,
  // even if a failed assertion interrupted the test mid-transition.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const item of animations()) {
        item.finish();
      }
    })
  );

  return { room, screen };
});

const element = (selector: string) => {
  const node = document.querySelector<HTMLElement>(selector);
  assert.ok(node, `missing ${selector}`);

  return node;
};

const bursts = () => ["hit" in root.dataset, "press" in root.dataset];

const position = () => [css("mx"), css("my")];

const sheets = () =>
  [...document.head.querySelectorAll("link[rel=stylesheet]")].map((link) =>
    link.getAttribute("href")
  );

// Happy DOM creates finished promises eagerly. Check that teardown cancels
// every pending animation, including those on the outgoing clone.
const cancellation = () => {
  const pending = animations();

  assert.ok(pending.length > 0);

  const results = pending.map(async (item) => {
    await assert.rejects(item.finished, { name: "AbortError" });
  });

  return Effect.forEach(
    results,
    (result) =>
      Effect.tryPromise({
        try: async () => {
          await result;
        },
        catch: String,
      }),
    { concurrency: 1, discard: true }
  );
};

const animation = (selector: string) => {
  const [item] = element(selector).getAnimations();
  assert.ok(item, `missing animation on ${selector}`);
  const { effect } = item;
  assert.ok(Schema.is(Schema.instanceOf(KeyframeEffect))(effect));

  return {
    item,
    timing: effect.getTiming(),
    frames: effect.getKeyframes(),
    composite: effect.composite,
  };
};

it.layer(sources, { buildPerTest: true })((suite) => {
  suite.effect(
    "CSS themes publish live rack and guess state, restarting only fresh hit and press bursts",
    () =>
      Effect.gen(function* rack() {
        const { room, screen } = yield* setup;
        room.innerHTML = `<div class="rack"><button class="tile"></button><button class="tile decoy" disabled></button></div>
        <div class="slots"><div class="slot"></div><div class="slot"></div></div>`;
        const stop = screen.animate();
        yield* tick(1);
        assert.deepEqual(
          ["found", "picked", "progress", "guess", "letters"].map(css),
          ["0", "0", "0", "0", "2"]
        );
        assert.deepEqual(
          [...room.querySelectorAll<HTMLElement>(".tile, .slot")].map((node) =>
            node.style.getPropertyValue("--index")
          ),
          ["0", "1", "0", "1"]
        );

        assert.deepEqual(bursts(), [false, false]);
        element(".tile").setAttribute("disabled", "");
        room.dataset["found"] = "1";
        room.dataset["total"] = "4";
        yield* flush;
        yield* tick(1);
        assert.deepEqual(["found", "picked", "progress", "guess"].map(css), [
          "1",
          "1",
          "0.25",
          "1",
        ]);
        assert.deepEqual(bursts(), [true, true]);
        yield* tick(239);
        assert.deepEqual(bursts(), [true, true]);
        yield* tick(1);
        assert.deepEqual(bursts(), [true, false]);
        room.dataset["found"] = "2";
        yield* flush;
        yield* tick(1);
        assert.equal(css("progress"), "0.5");
        yield* tick(459);
        assert.deepEqual(bursts(), [true, false]);
        yield* tick(1);
        assert.deepEqual(bursts(), [false, false]);
        room.dataset["total"] = "8";
        yield* flush;
        yield* tick(1);
        assert.equal(css("progress"), "0.25");
        const compose = document.createElement("div");
        compose.className = "compose";
        const input = document.createElement("input");
        compose.append(input);
        room.append(compose);
        yield* flush;
        yield* tick(1);
        assert.equal(css("guess"), "0");
        input.value = "ABC";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        yield* tick(1);
        assert.equal(css("guess"), "3");
        yield* TestMediaQueries.set(preference, true);
        room.dataset["found"] = "3";
        element(".decoy").classList.remove("decoy");
        yield* flush;
        yield* tick(1);
        assert.deepEqual(bursts(), [false, false]);
        assert.equal(css("picked"), "2");
        yield* TestMediaQueries.set(preference, false);
        yield* tick(1);
        assert.deepEqual(bursts(), [true, true]);
        stop();
        yield* tick(1);
        assert.deepEqual(bursts(), [false, false]);
        assert.deepEqual(
          ["mx", "my", "found", "picked", "progress", "letters", "guess"].map(
            css
          ),
          Array.from({ length: 7 }, () => "")
        );

        for (const node of room.querySelectorAll<HTMLElement>(".tile, .slot")) {
          assert.equal(node.style.getPropertyValue("--index"), "");
        }
      })
  );

  suite.effect(
    "pointer motion eases toward viewport coordinates, recenters on blur and respects reduced motion",
    () =>
      Effect.gen(function* pointer() {
        const { room, screen } = yield* setup;
        const stop = screen.animate();
        yield* tick(1);

        assert.deepEqual(position(), ["0.000", "0.000"]);
        room.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            clientX: window.innerWidth,
            clientY: window.innerHeight / 4,
          })
        );
        yield* tick(100);
        assert.deepEqual(position(), ["0.347", "-0.174"]);
        yield* tick(16);
        assert.deepEqual(position(), ["0.473", "-0.236"]);

        for (let i = 0; i < 20; i += 1) {
          yield* tick(32);
        }

        assert.deepEqual(position(), ["1.000", "-0.500"]);
        yield* TestGlobalEvents.fire("window", "blur");
        yield* tick(32);
        assert.deepEqual(position(), ["0.652", "-0.326"]);
        yield* TestMediaQueries.set(preference, true);
        yield* tick(16);
        assert.deepEqual(position(), ["0.000", "0.000"]);
        window.dispatchEvent(
          new PointerEvent("pointerdown", {
            clientX: 0,
            clientY: window.innerHeight,
          })
        );
        yield* tick(16);
        assert.deepEqual(position(), ["0.000", "0.000"]);
        yield* TestMediaQueries.set(preference, false);
        yield* tick(32);
        assert.deepEqual(position(), ["-0.347", "0.347"]);
        stop();
      })
  );

  suite.effect(
    "retain only the outgoing sheet until its successor loads or fails; release Classic on the next microtask",
    () =>
      Effect.gen(function* switchSheet() {
        const { screen } = yield* setup;

        // Deliver the CSS completion events explicitly, after the handoff.
        const attach = (theme: "01" | "02" | "04") => {
          document.head.addEventListener(
            "load",
            (event) => {
              event.stopPropagation();
            },
            { capture: true, once: true }
          );

          return screen.attach(theme);
        };

        const first = attach("01");
        assert.equal("flip" in root.dataset, true);
        first();
        const second = attach("02");
        yield* flush;
        assert.deepEqual(sheets(), ["/theme-01.css", "/theme-02.css"]);
        element("link").dispatchEvent(new Event("load"));
        assert.equal(sheets().length, 2);
        element("link:last-child").dispatchEvent(new Event("load"));
        assert.deepEqual(sheets(), ["/theme-02.css"]);
        second();
        const third = attach("04");
        assert.equal(sheets().length, 2);
        element("link:last-child").dispatchEvent(new Event("error"));
        assert.deepEqual(sheets(), ["/theme-04.css"]);
        third();
        assert.equal("flip" in root.dataset, false);
        yield* flush;
        assert.deepEqual(sheets(), []);
      })
  );
  suite.effect(
    "story handoff keeps the countdown anchored and inaccessible while the board enters in reading order",
    () =>
      Effect.gen(function* handoff() {
        const { room } = yield* setup;
        room.innerHTML = `<div class="story-art" style="opacity:0.4;filter:blur(4px);inset:2px"></div><div class="countdown"><span>3</span></div>`;
        const digit = element(".countdown");
        digit.getBoundingClientRect = () => new DOMRect(23, 47, 110, 124);
        yield* flush;
        digit.remove();
        room.insertAdjacentHTML(
          "beforeend",
          `<div class="board"><div class="stats"></div><div class="rack"></div><div class="clue"></div><div class="slots"></div></div>`
        );
        yield* flush;
        const overlay = element(".round-handoff");
        assert.equal(overlay.inert, true);
        assert.equal(overlay.getAttribute("aria-hidden"), "true");
        const copy = element(".round-handoff .countdown");
        assert.equal(copy.textContent, "3");
        const { left, top, width, height } = copy.style;
        assert.deepEqual(
          [left, top, width, height],
          ["23px", "47px", "110px", "124px"]
        );
        const exit = animation(".round-handoff .countdown");
        assert.equal(exit.timing.duration, 240);
        assert.deepEqual(
          exit.frames.map((frame) => [frame["opacity"], frame["scale"]]),
          [
            ["1", "1"],
            ["0", "1.16"],
          ]
        );
        const background = element(".round-handoff .story-art");
        assert.equal(background, overlay.firstElementChild);
        assert.equal(background.style.filter, "blur(4px)");
        assert.equal(background.style.position, "absolute");
        assert.equal(background.style.opacity, "0");
        assert.equal(background.style.zIndex, "-1");
        assert.equal(background.style.inset, "2px");
        assert.equal(background.style.maxWidth, "none");
        assert.equal(background.style.width, "auto");
        assert.equal(background.style.aspectRatio, "auto");
        assert.deepEqual(
          animation(".round-handoff .story-art").frames.map(
            (f) => f["opacity"]
          ),
          ["0.4", "0"]
        );
        const art = animation(".room > .story-art");
        assert.equal(art.timing.duration, 340);
        assert.equal(art.frames[0]?.["filter"], "blur(4px)");
        const board = animation(".board");
        assert.equal(board.timing.duration, 200);
        assert.equal(board.frames[0]?.["opacity"], "0");

        for (const [selector, translate, duration, delay] of [
          [".stats", "0 -8px", 260, 0],
          [".rack", "0 10px", 300, 40],
          [".clue", "0 10px", 300, 40],
          [".slots", "0 14px", 340, 70],
        ] as const) {
          const { frames, timing } = animation(selector);
          assert.equal(frames[0]?.["opacity"], "0");
          assert.equal(frames[1]?.["translate"], translate);
          assert.equal(frames[1]?.composite, "add");
          assert.equal(timing.fill, "backwards");
          assert.equal(timing.duration, duration);
          assert.equal(timing.delay, delay);
        }

        // The test frame clock and the DOM animation timeline are independent.
        for (const item of animations()) {
          item.finish();
        }

        yield* tick(420);
        assert.equal(overlay.isConnected, false);
        room.dataset["theme"] = "02";
        yield* flush;
        assert.equal(board.item.playState, "finished");
      })
  );

  suite.effect(
    "theme changes, reduced motion and the host shader's own timer prevent duplicate countdown handoffs",
    () =>
      Effect.gen(function* timer() {
        const { room } = yield* setup;
        const countdown = `<div class="countdown">1</div>`;
        const host = `<div class="board"></div>`;
        room.innerHTML = countdown;
        yield* flush;
        room.dataset["theme"] = "02";
        room.innerHTML = host;
        yield* flush;
        assert.equal(element(".board").getAnimations().length, 0);
        room.dataset["theme"] = "49";
        room.innerHTML = countdown;
        yield* flush;
        room.innerHTML = host;
        yield* flush;
        assert.equal(element(".board").getAnimations().length, 0);
        room.innerHTML = countdown;
        yield* flush;
        room.innerHTML = `<div class="controller"><div class="phone"></div></div>`;
        yield* flush;
        const phone = animation(".controller");
        const reduced = cancellation();
        assert.equal(room.querySelector(".round-handoff"), null);
        yield* TestMediaQueries.set(preference, true);
        yield* reduced;
        assert.equal(phone.item.playState, "idle");
        room.dataset["theme"] = "61";
        room.innerHTML = countdown;
        yield* flush;
        room.innerHTML = host;
        yield* flush;
        assert.equal(element(".board").getAnimations().length, 0);
        yield* TestMediaQueries.set(preference, false);
        room.innerHTML = countdown;
        yield* flush;
        room.innerHTML = host;
        yield* flush;
        const enter = animation(".board");
        const changed = cancellation();
        room.dataset["theme"] = "01";
        yield* flush;
        yield* changed;
        assert.equal(enter.item.playState, "idle");
        assert.equal(room.querySelector(".round-handoff"), null);
      })
  );

  suite.effect(
    "finish motion preserves visual centers, avoids squashing tiles and clears the last row before bringing in results",
    () =>
      Effect.gen(function* finish() {
        const { room, screen } = yield* setup;
        const detach = screen.attach("61");
        // Happy DOM doesn't expose empty dataset values as own properties.
        root.dataset["flip"] = "true";
        room.innerHTML = `<div class="story-art"></div><div class="board"><div class="rack"><div class="tile"></div><div class="tile"></div><div class="tile"></div></div><div class="slots"><div class="slot"></div></div><div class="results"></div></div>`;
        const board = element(".board");
        let resized = false;

        const box = (selector: string, before: DOMRect, after: DOMRect) => {
          element(selector).getBoundingClientRect = () => {
            if (board.classList.contains("done")) {
              return after;
            }

            return resized ? before : new DOMRect();
          };
        };

        box(
          ".board",
          new DOMRect(50, 80, 400, 500),
          new DOMRect(20, 50, 420, 520)
        );
        box(
          ".rack",
          new DOMRect(60, 90, 300, 60),
          new DOMRect(30, 30, 300, 60)
        );
        box(".tile", new DOMRect(70, 90, 48, 48), new DOMRect(20, 30, 32, 32));
        box(
          ".tile:nth-child(2)",
          new DOMRect(130, 90, 48, 36),
          new DOMRect(70, 30, 32, 32)
        );
        box(
          ".tile:last-child",
          new DOMRect(180, 90, 48, 48),
          new DOMRect(130, 30, 16, 16)
        );
        box(
          ".slots",
          new DOMRect(80, 300, 300, 180),
          new DOMRect(60, 200, 300, 120)
        );
        box(
          ".slot",
          new DOMRect(80, 330, 60, 40),
          new DOMRect(60, 260, 60, 40)
        );
        box(
          ".story-art",
          new DOMRect(10, 10, 40, 70),
          new DOMRect(30, 5, 40, 70)
        );
        yield* flush;
        yield* tick(1);
        resized = true;
        yield* TestGlobalEvents.fire("window", "resize");
        yield* tick(1);
        board.classList.add("done");
        yield* flush;

        const moves = [
          [".board", "20px 20px", undefined],
          [".rack", "10px 40px", undefined],
          [".tile", "28px 8px", "1.5"],
          [".tile:nth-child(2)", "38px 2px", undefined],
          [".tile:last-child", "36px 16px", "2"],
          [".slots", "0px 110px", undefined],
          [".slot", "0px -60px", undefined],
          [".story-art", "-20px 5px", undefined],
          [".results", "0 140px", undefined],
        ] as const;

        for (const [selector, translate, scale] of moves) {
          const { frames, timing, composite } = animation(selector);
          assert.equal(frames[0]?.["translate"], translate, selector);
          assert.equal(frames[0]?.["scale"], scale, selector);
          assert.equal(frames[1]?.["translate"], "none");
          assert.equal(timing.duration, 460);
          assert.equal(timing.easing, "cubic-bezier(0.22, 1, 0.36, 1)");
          assert.equal(composite, "add");
        }

        yield* TestGlobalEvents.fire("window", "resize");
        assert.equal(board.getAnimations().length, 1);
        const cancelled = cancellation();
        detach();
        yield* cancelled;

        for (const [selector] of moves) {
          assert.equal(element(selector).getAnimations().length, 0);
        }
      })
  );
});
