import { Effect, FileSystem, Stream } from "effect";

import { LocalError } from "./session.ts";

export const changes = Stream.unwrap(
  FileSystem.FileSystem.pipe(
    Effect.map((fs) =>
      Stream.merge(
        fs.watch("src", { recursive: true }),
        Stream.merge(
          fs.watch("../core/src", { recursive: true }),
          fs.watch("../web/src", { recursive: true })
        )
      )
    )
  )
).pipe(
  Stream.filter(
    ({ path }) =>
      (path.endsWith(".ts") ||
        path.endsWith(".css") ||
        path.endsWith(".svg") ||
        path.endsWith(".html")) &&
      !path.startsWith(".") &&
      !path.startsWith("node_modules")
  ),
  Stream.debounce("250 millis"),
  Stream.mapError(
    () => new LocalError({ message: "Cannot watch actor and core sources." })
  ),
  Stream.withSpan("Local.changes")
);
