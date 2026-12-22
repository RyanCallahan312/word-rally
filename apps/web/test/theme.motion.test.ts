import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { HtmlSubscription } from "effect/ui/html";
import {
  TestAnimationFrames,
  TestGlobalEvents,
  TestMediaQueries,
} from "effect/ui/html/testing";

import { motionSource } from "../src/theme/browser.ts";

const preference = "(prefers-reduced-motion: reduce)";

const sources = Layer.mergeAll(
  TestAnimationFrames.layer,
  TestGlobalEvents.layer,
  TestMediaQueries.layer
);

const measuredMotion = Effect.gen(function* measuredMotion() {
  const active = { frames: 0, events: 0, media: 0 };

  const track = (source: keyof typeof active, release: () => void) => {
    active[source] += 1;

    return () => {
      release();
      active[source] -= 1;
    };
  };

  const observe = yield* motionSource.pipe(
    Effect.updateService(HtmlSubscription.AnimationFrames, (frames) => ({
      now: frames.now,
      listen: (listener) => track("frames", frames.listen(listener)),
    })),
    Effect.updateService(HtmlSubscription.GlobalEvents, (events) => ({
      listen: (...args) => track("events", events.listen(...args)),
    })),
    Effect.updateService(HtmlSubscription.MediaQueries, (media) => ({
      matches: media.matches,
      listen: (...args) => track("media", media.listen(...args)),
    }))
  );

  return { observe, active };
});

it.layer(sources, { buildPerTest: true })((suite) => {
  suite.effect(
    "board resize coalesces samples and reduced motion cancels pending geometry",
    () =>
      Effect.gen(function* resize() {
        const { observe, active } = yield* measuredMotion;
        const samples: number[] = [];
        let updates = 0;

        const update = () => {
          updates += 1;

          if (board.reduced()) {
            board.cancel();
          } else {
            board.request();
          }
        };

        const board = observe("resize", update, update, (time) => {
          samples.push(time);
        });

        yield* TestGlobalEvents.fire("window", "resize");
        yield* TestGlobalEvents.fire("window", "resize");
        assert.deepEqual(active, { frames: 1, events: 1, media: 1 });
        yield* TestAnimationFrames.fire(10);
        assert.equal(active.frames, 0);
        yield* TestAnimationFrames.fire(10);
        assert.deepEqual(samples, [10]);
        yield* TestGlobalEvents.fire("window", "resize");
        yield* TestMediaQueries.set(preference, true);
        assert.equal(active.frames, 0);
        yield* TestAnimationFrames.fire(10);
        assert.deepEqual(samples, [10]);
        yield* TestMediaQueries.set(preference, false);
        yield* TestAnimationFrames.fire(10);
        assert.deepEqual(samples, [10, 40]);
        board.close();
        assert.deepEqual(active, { frames: 0, events: 0, media: 0 });
        yield* TestMediaQueries.set(preference, true);
        yield* TestGlobalEvents.fire("window", "resize");
        assert.equal(updates, 5);
      })
  );

  suite.effect(
    "blur wakes idle motion and release stops an active loop even after a late renderer request",
    () =>
      Effect.gen(function* blur() {
        yield* TestMediaQueries.set(preference, true);
        const { observe, active } = yield* measuredMotion;
        const still: boolean[] = [];
        let cleared = 0;

        const frame = observe(
          "blur",
          () => {
            cleared += 1;
            frame.request();
          },
          () => {
            frame.request();
          },
          () => {
            still.push(frame.reduced());

            if (!frame.reduced()) {
              frame.request();
            }
          }
        );

        yield* TestGlobalEvents.fire("window", "blur");
        yield* TestAnimationFrames.fire();
        assert.equal(active.frames, 0);
        yield* TestAnimationFrames.fire();
        assert.deepEqual(still, [true]);
        yield* TestMediaQueries.set(preference, false);
        yield* TestAnimationFrames.fire();
        yield* TestAnimationFrames.fire();
        assert.deepEqual(still, [true, false, false]);
        assert.deepEqual(active, { frames: 1, events: 1, media: 1 });
        frame.close();
        frame.request();
        assert.deepEqual(active, { frames: 0, events: 0, media: 0 });
        yield* TestGlobalEvents.fire("window", "blur");
        yield* TestAnimationFrames.fire();
        assert.equal(cleared, 1);
        assert.deepEqual(still, [true, false, false]);
      })
  );
});
