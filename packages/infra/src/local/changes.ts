import { Effect, FileSystem, Stream } from "effect";

import { LocalError } from "#local/session";

const sources = [
  "src",
  "../core/src",
  "../web/src",
  "../web/artwork/experiments",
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
      !path.startsWith(".") &&
      !path.startsWith("node_modules")
  ),
  Stream.debounce("250 millis"),
  Stream.mapError(
    () =>
      new LocalError({ message: "Cannot watch actor, core and web sources." })
  ),
  Stream.withSpan("Local.changes")
);
