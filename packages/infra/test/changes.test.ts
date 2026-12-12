import { it } from "@effect/vitest";
import { Data, Effect, FileSystem, Stream } from "effect";
import { expect } from "vitest";

import { changes } from "../src/local/changes.ts";

const { Update } = Data.taggedEnum<FileSystem.WatchEvent>();

it.effect("watches nested TypeScript edits in both source trees", () =>
  Effect.gen(function* watchSources() {
    const edits = Stream.make(
      Update({ path: "rooms/old.ts" }),
      Update({ path: "rooms/current.ts" }),
      Update({ path: "rooms/notes.md" }),
      Update({ path: ".cache/generated.ts" }),
      Update({ path: "node_modules/unrelated.ts" })
    );

    for (const root of ["src", "../core/src"]) {
      const fs = FileSystem.layerNoop({
        watch: (path, options) =>
          path === root && options?.recursive ? edits : Stream.empty,
      });

      const paths = yield* changes.pipe(
        Stream.map(({ path }) => path),
        Stream.runCollect,
        Effect.provide(fs)
      );

      expect(paths).toEqual(["rooms/current.ts"]);
    }
  })
);
