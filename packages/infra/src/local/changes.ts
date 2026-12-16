import { Effect, FileSystem, Schema, Stream } from "effect";

import { LocalError } from "#local/session";

const isDependencyDirectory = Schema.is(Schema.Literal("node_modules"));

const sources = [
  "src",
  "../core/src",
  "../../apps/web/src",
  "../../apps/web/artwork/experiments",
];

export const changes = Stream.unwrap(
  FileSystem.FileSystem.pipe(
    Effect.map((fs) =>
      Stream.mergeAll(
        sources.map((directory) => fs.watch(directory, { recursive: true })),
        { concurrency: sources.length }
      )
    )
  )
).pipe(
  Stream.filter(
    ({ path }) =>
      (path.endsWith(".ts") ||
        path.endsWith(".css") ||
        path.endsWith(".svg") ||
        path.endsWith(".webp") ||
        path.endsWith(".html")) &&
      path
        .split(/[\\/]/u)
        .every(
          (segment) =>
            segment === "." ||
            (!segment.startsWith(".") && !isDependencyDirectory(segment))
        )
  ),
  Stream.debounce("250 millis"),
  Stream.mapError(
    () =>
      new LocalError({ message: "Cannot watch actor, core and web sources." })
  ),
  Stream.withSpan("Local.changes")
);
