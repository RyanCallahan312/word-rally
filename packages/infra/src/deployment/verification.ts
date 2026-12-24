import type * as Protocol from "@word-rally/core/protocol";
import {
  Array as Arr,
  Effect,
  FileSystem,
  Order,
  Redacted,
  Schema,
} from "effect";
import { Digest } from "effect/crypto";

import type * as Local from "#cli";
import { readCommand, runScript, siteAssets } from "#platform/platform";

export class VerificationError extends Schema.TaggedError<
  VerificationError,
  { readonly brand: unique symbol }
>()("VerificationError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Redacted(Schema.Unknown)),
}) {}

const root = "../..";
const assets = "../../apps/web/dist";
const core = "../core/dist";

const fingerprint = Effect.fn("Verification.fingerprint")(function* fingerprint(
  files: readonly string[],
  revision = ""
) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;

  const hashes = yield* Effect.forEach(
    Arr.sort(files, Order.String),
    (file) =>
      fs.readFile(file).pipe(
        Effect.flatMap((bytes) => digest.digestHex(Digest.sha256, bytes)),
        Effect.map((hash) => `${file}\0${hash}`)
      ),
    { concurrency: 8 }
  );

  return yield* digest.digestHex(
    Digest.sha256,
    new TextEncoder().encode([revision, ...hashes].join("\0"))
  );
});

const unreadable = (cause: unknown) =>
  new VerificationError({
    cause: Redacted.make(cause),
    message:
      "Could not fingerprint the release files. Check the Git checkout and build outputs.",
  });

export const sourceRevision = Effect.gen(function* sourceRevision() {
  const head = yield* readCommand("git", ["rev-parse", "HEAD"]);

  const paths = yield* readCommand("git", [
    "-C",
    root,
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
  ]);

  const fs = yield* FileSystem.FileSystem;

  const configurations = yield* Effect.forEach(
    [root, "../cloudflare-api", "../core", "../../apps/web", "."],
    (dir) =>
      fs
        .readDirectory(dir)
        .pipe(
          Effect.map((entries) =>
            entries
              .filter((entry) => /^\.env(?:\.|$)/u.test(entry))
              .map((entry) => `${dir}/${entry}`)
          )
        ),
    { concurrency: 4 }
  );

  const files = yield* Effect.filter(
    paths
      .split("\0")
      .filter(Boolean)
      .map((path) => `${root}/${path}`),
    (path) => fs.exists(path),
    { concurrency: 8 }
  );

  return yield* fingerprint([...files, ...configurations.flat()], head);
}).pipe(
  Effect.mapError(unreadable),
  Effect.withSpan("Verification.sourceRevision")
);

export const buildRevision = Effect.gen(function* buildRevision() {
  const fs = yield* FileSystem.FileSystem;
  const site = yield* fs.readDirectory(assets);

  // Why: The release process starts before the protocol package is built.
  const { Theme } = yield* Effect.tryPromise({
    try: (): PromiseLike<typeof Protocol> =>
      import("@word-rally/core/protocol"),
    catch: unreadable,
  });

  const manifest = siteAssets(Theme);
  const siteSet = new Set(site);
  const chunks = site.filter(manifest.isChunk);

  if (
    !site.every(manifest.accepts) ||
    manifest.fixed.some((file) => !siteSet.has(file)) ||
    !chunks.length
  ) {
    return yield* new VerificationError({
      message:
        "Unexpected or missing files in apps/web/dist. Rebuild the site from an empty output directory.",
    });
  }

  const modules = yield* fs.readDirectory(core, { recursive: true });
  const sources = yield* fs.readDirectory("../core/src", { recursive: true });

  const expected = sources.filter(
    (path) => path.endsWith(".ts") && !path.endsWith(".d.ts")
  );

  if (
    !expected.length ||
    expected.some((path) => !modules.includes(path.replace(/\.ts$/u, ".js")))
  ) {
    return yield* new VerificationError({
      message: "Incomplete core build in packages/core/dist.",
    });
  }

  const files = yield* Effect.filter(
    modules.map((path) => `${core}/${path}`),
    (path) =>
      fs
        .stat(path)
        .pipe(
          Effect.map((stat) => Schema.is(Schema.Literal("File"))(stat.type))
        ),
    { concurrency: 8 }
  );

  return yield* fingerprint([
    "../cloudflare-api/dist/client.js",
    ...files,
    ...site.map((path) => `${assets}/${path}`),
  ]);
}).pipe(
  Effect.mapError((cause) =>
    Schema.is(VerificationError)(cause) ? cause : unreadable(cause)
  ),
  Effect.withSpan("Verification.buildRevision")
);

// Why: Import the real actor and web fixtures only after rebuilding the package exports.
const stack = Effect.gen(function* stack() {
  const local = yield* Effect.tryPromise({
    try: (): PromiseLike<typeof Local> => import("#cli"),
    catch: (cause) =>
      new VerificationError({
        message: "Cannot load the Word Rally local stack.",
        cause: Redacted.make(cause),
      }),
  });

  yield* local.verifyStack;
}).pipe(Effect.asVoid);

export const workspace = {
  source: sourceRevision,
  build: buildRevision,
  run: runScript,
  stack,
};

export const prepare = Effect.fn("Verification.prepare")(function* prepare(
  { source, build, run }: typeof workspace = workspace,
  force?: boolean
) {
  const revision = yield* source;

  yield* run(
    force === true
      ? ["--cwd", root, "build", "--force"]
      : ["--cwd", root, "build"]
  );

  const output = yield* build;

  const unchanged = Effect.gen(function* unchanged() {
    return (yield* source) === revision && (yield* build) === output;
  }).pipe(
    Effect.filterOrFail(
      Boolean,
      () =>
        new VerificationError({
          message:
            "Source or build outputs changed during verification. Run the release again.",
        })
    ),
    Effect.asVoid
  );

  return { unchanged };
});

export const verify = Effect.fn("Verification.verify")(function* verify(
  checks: typeof workspace = workspace,
  all?: boolean
) {
  const { run, stack: exercise } = checks;
  const { unchanged } = yield* prepare(checks, true);

  yield* run(["--cwd", root, "check"]);
  yield* unchanged;
  yield* run(["--cwd", root, "test:oracles"], { ORACLE_SEED: "42" });
  yield* unchanged;
  yield* exercise;
  yield* unchanged;
  yield* run([
    "--cwd",
    root,
    "tools/mutation.ts",
    all === true ? "--all" : "--changed",
  ]);
  yield* unchanged;

  return { unchanged };
});
