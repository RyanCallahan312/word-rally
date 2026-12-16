import {
  Console,
  Effect,
  FileSystem,
  Path,
  Redacted,
  Schema,
  Scope,
} from "effect";

export const devEndpoint = "http://127.0.0.1:6420";
const tokenFile = ".cache/word-rally-dev/token";

export class Local extends Schema.Class<
  Local,
  { readonly brand: unique symbol }
>("@word-rally/infra/Local")({
  endpoint: Schema.Literals([devEndpoint, "http://127.0.0.1:16420"]),
  token: Schema.RedactedFromValue(Schema.NonEmptyString, {
    disallowEncode: true,
  }),
}) {}

export class LocalError extends Schema.TaggedError<
  LocalError,
  { readonly brand: unique symbol }
>()("LocalError", { message: Schema.String }) {}

const cannotPublish = () =>
  new LocalError({ message: "Cannot publish the dev session." });

// Invariant: Readers see a complete token even if publication is interrupted.
export const publishSession = Effect.fn("Local.publishSession")(
  (token: Local["token"], file = tokenFile) =>
    Effect.scopedWith((staging) =>
      Effect.gen(function* publish() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const dir = yield* fs
          .makeTempDirectoryScoped({
            directory: path.dirname(file),
            prefix: ".session-",
          })
          .pipe(Scope.provide(staging));

        const staged = path.join(dir, "token");
        yield* fs.writeFileString(staged, Redacted.value(token), {
          flag: "wx",
          mode: 0o600,
        });

        // Why: The dev scope must own the token before staging cleanup can fail.
        yield* Effect.acquireRelease(fs.rename(staged, file), () =>
          fs
            .remove(file, { force: true })
            .pipe(
              Effect.catchTag("PlatformError", () =>
                Console.error("Cannot remove the dev session.")
              )
            )
        );
      })
    ),
  Effect.mapError(cannotPublish)
);

const missing = () =>
  new LocalError({
    message: "Start bun run dev and wait for the room prompt first.",
  });

export const readSession = Effect.fn("Local.readSession")(function* read(
  file = tokenFile
) {
  const fs = yield* FileSystem.FileSystem;
  const token = yield* fs.readFileString(file).pipe(Effect.mapError(missing));

  return yield* Schema.decodeEffect(Local)({
    endpoint: devEndpoint,
    token,
  }).pipe(Effect.mapError(missing));
});
