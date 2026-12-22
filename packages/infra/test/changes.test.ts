import { it } from "@effect/vitest";
import {
  Data,
  Effect,
  Fiber,
  FileSystem,
  Queue,
  Scheduler,
  Schema,
  Stream,
} from "effect";
import * as Arbitrary from "effect/Arbitrary";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { changes } from "../src/local/changes.ts";
import { LocalError } from "../src/local/session.ts";

it.effect("reports watch stream failures as local errors", () =>
  Effect.gen(function* watchFailure() {
    const failure = yield* changes.pipe(
      Stream.runDrain,
      Effect.provide(FileSystem.layerNoop({})),
      Effect.flip
    );

    expect(failure).toBeInstanceOf(LocalError);
    expect(failure.message).toBe("Cannot watch actor, core and web sources.");
  })
);

const { Update } = Data.taggedEnum<FileSystem.WatchEvent>();

const roots = [
  "src",
  "../core/src",
  "../../apps/web/src",
  "../../apps/web/artwork/experiments",
];

it.effect("watches nested eligible edits in every source tree", () =>
  Effect.gen(function* watchSources() {
    const edits = Stream.make(
      Update({ path: "rooms/old.ts" }),
      Update({ path: "rooms/current.ts" }),
      Update({ path: "rooms/notes.md" }),
      Update({ path: ".cache/generated.ts" }),
      Update({ path: "nested/.hidden/file.ts" }),
      Update({ path: "node_modules/unrelated.ts" })
    );

    for (const root of roots) {
      const fs = FileSystem.layerNoop({
        watch: (path, options) =>
          path === root && options?.recursive === true ? edits : Stream.empty,
      });

      const paths = yield* changes.pipe(
        Stream.map(({ path }) => path),
        Stream.runCollect,
        Effect.provide(fs)
      );

      expect(paths, root).toEqual(["rooms/current.ts"]);
    }
  })
);

const burst = Schema.Struct({
  extension: Schema.Literals(["ts", "css", "svg", "webp", "html"]),
  separator: Schema.Literals(["/", "\\"]),
  ignored: Schema.Literals([".cache", "node_modules", ".git"]),
  gap: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 249 })),
});

it.effect.prop(
  "debounces each burst from its last eligible edit, ignoring hidden, dependency and unrelated files",
  [Arbitrary.array(Arbitrary.schema(burst), { minLength: 1, maxLength: 4 })],
  ([bursts]) => {
    const scheduler = new Scheduler.MixedScheduler();
    const dispatcher = scheduler.makeDispatcher();

    return Effect.gen(function* debounce() {
      const edits = yield* Queue.unbounded<FileSystem.WatchEvent>();

      const seen: string[] = [];
      const expected: string[] = [];

      const fs = FileSystem.layerNoop({
        watch: (root) =>
          root === "../../apps/web/src"
            ? Stream.fromQueue(edits)
            : Stream.empty,
      });

      const watcher = yield* changes.pipe(
        Stream.runForEach(({ path }) =>
          Effect.sync(() => {
            seen.push(path);
          })
        ),
        Effect.provide(fs),
        Effect.forkChild({ startImmediately: true })
      );

      const drain = Effect.sync(() => {
        dispatcher.flush();
      });

      for (const [
        index,
        { extension, separator, ignored, gap },
      ] of bursts.entries()) {
        yield* Queue.offer(edits, Update({ path: `old-${index}.ts` }));
        yield* drain;
        yield* TestClock.adjust(gap);
        yield* drain;

        const path = [".", "nested", `current-${index}.${extension}`].join(
          separator
        );

        yield* Queue.offer(edits, Update({ path }));
        yield* drain;
        yield* TestClock.adjust(250 - gap);
        yield* drain;

        yield* Queue.offerAll(edits, [
          Update({
            path: ["nested", ignored, `ignored.${extension}`].join(separator),
          }),
          Update({ path: "notes.md" }),
        ]);
        yield* drain;
        yield* TestClock.adjust(gap - 1);
        yield* drain;
        expect(seen).toEqual(expected);
        yield* TestClock.adjust(1);
        yield* drain;
        expected.push(path);
        expect(seen).toEqual(expected);
      }

      yield* Fiber.interrupt(watcher);
    }).pipe(
      Effect.provideService(Scheduler.Scheduler, {
        executionMode: scheduler.executionMode,
        shouldYield: (fiber) => scheduler.shouldYield(fiber),
        makeDispatcher: () => dispatcher,
      })
    );
  },
  { arbitrary: { seed: "local-change-bursts", runs: 12 } }
);
