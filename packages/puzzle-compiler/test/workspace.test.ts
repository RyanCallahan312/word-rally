import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { memoryFileSystemLayer } from "@word-rally/test-support/memory-fs";
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Path,
  Schema,
} from "effect";
import { CliError } from "effect/cli";
import * as PlatformError from "effect/PlatformError";

import {
  InvalidManifestError,
  InvalidReviewFileError,
  WorkspaceIoError,
  WorkspacePaths,
} from "#schema";
import { PuzzleWorkspace } from "#workspace";

const dir = "/mem";
const target = "/mem/catalog.json";
const paths = WorkspacePaths.make({ dataDir: dir, defaultCatalogOut: target });
const original = '{"version":0}';
const first = '{"version":1}';
const second = '{"version":22,"extra":true}';
const mode = 0o640;

const setup = Effect.gen(function* setup() {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(target, original, { mode });

  const workspace = (overrides: Partial<FileSystem.FileSystem>) =>
    PuzzleWorkspace.make(paths).pipe(
      Effect.provideService(FileSystem.FileSystem, { ...fs, ...overrides }),
      Effect.provide(Path.layer)
    );

  const checkTarget = Effect.fnUntraced(function* checkTarget(
    ...expected: string[]
  ) {
    assert.deepEqual(yield* fs.readDirectory(dir), ["catalog.json"]);
    assert.ok(expected.includes(yield* fs.readFileString(target)));
    assert.equal((yield* fs.stat(target)).mode, mode);
  });

  return { fs, workspace, checkTarget };
});

const Denied = Schema.TaggedStruct("PermissionDenied", {
  module: Schema.String,
  method: Schema.String,
  pathOrDescriptor: Schema.String,
});

const faults = [
  ["makeDirectory", "create directory for", dir],
  ["makeTempFileScoped", "stage temp file in", dir],
  ["writeFileString", "write staged file", undefined],
  ["stat", "stat", target],
  ["chmod", "preserve permissions on", target],
  ["rename", "publish", target],
] as const;

for (const [method, operation, path] of faults) {
  it.effect(
    `publishAtomic preserves the target and cleans up on ${method} failure`,
    () =>
      Effect.gen(function* failure() {
        const { fs, workspace, checkTarget } = yield* setup;
        let staged: string | undefined;

        const cause = PlatformError.systemError(
          Denied.make({
            module: "FileSystem",
            method,
            pathOrDescriptor: path ?? dir,
          })
        );

        const writer = yield* workspace({
          makeTempFileScoped: (options) =>
            fs.makeTempFileScoped(options).pipe(
              Effect.tap((file) =>
                Effect.sync(() => {
                  staged = file;
                })
              )
            ),
          [method]: () => Effect.fail(cause),
        });

        const error = yield* Effect.flip(
          writer.writeCatalog(first, Option.none())
        );

        assert.ok(Schema.is(WorkspaceIoError)(error));
        assert.equal(error.operation, operation);
        assert.equal(error.path, path ?? staged);
        assert.equal(error.cause, cause);
        yield* checkTarget(original);
      }).pipe(Effect.provide(memoryFileSystemLayer))
  );
}

it.effect(
  "publishAtomic removes a partial write before interrupt returns",
  () =>
    Effect.gen(function* interruptWrite() {
      const { fs, workspace, checkTarget } = yield* setup;
      const writing = yield* Deferred.make<string>();

      const writer = yield* workspace({
        writeFileString: (file, data) =>
          Effect.gen(function* partialWrite() {
            yield* fs.writeFileString(file, data.slice(0, 4));
            yield* Deferred.succeed(writing, file);

            return yield* Effect.never;
          }),
      });

      const fiber = yield* writer
        .writeCatalog(first, Option.none())
        .pipe(Effect.forkChild);

      const staged = yield* Deferred.await(writing);
      assert.equal(yield* fs.readFileString(staged), first.slice(0, 4));
      assert.equal(yield* fs.readFileString(target), original);
      yield* Fiber.interrupt(fiber);
      assert.ok(Exit.hasInterrupts(yield* Fiber.await(fiber)));
      yield* checkTarget(original);
    }).pipe(Effect.provide(memoryFileSystemLayer))
);

it.effect(
  "publishAtomic stages complete files with the existing mode before concurrent renames",
  () =>
    Effect.gen(function* concurrentPublish() {
      const { fs, workspace, checkTarget } = yield* setup;
      const release = yield* Deferred.make<undefined>();

      const start = Effect.fnUntraced(function* start(content: string) {
        const ready = yield* Deferred.make<string>();

        const writer = yield* workspace({
          rename: (from, to) =>
            Effect.gen(function* rename() {
              yield* Deferred.succeed(ready, from);
              yield* Deferred.await(release);
              yield* fs.rename(from, to);
            }),
        });

        const fiber = yield* writer
          .writeCatalog(content, Option.none())
          .pipe(Effect.forkChild);

        return { fiber, ready };
      });

      const a = yield* start(first);
      const b = yield* start(second);
      const left = yield* Deferred.await(a.ready);
      const right = yield* Deferred.await(b.ready);
      assert.notEqual(left, right);
      assert.equal(yield* fs.readFileString(left), first);
      assert.equal(yield* fs.readFileString(right), second);
      assert.equal((yield* fs.stat(left)).mode, mode);
      assert.equal((yield* fs.stat(right)).mode, mode);
      assert.equal(yield* fs.readFileString(target), original);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(a.fiber);
      yield* Fiber.join(b.fiber);
      yield* checkTarget(first, second);
    }).pipe(Effect.provide(memoryFileSystemLayer))
);

it.effect(
  "prunePromptBatches preserves a numbered symlink to a regular file",
  () =>
    Effect.gen(function* preserveLink() {
      const { fs, workspace } = yield* setup;
      const link = "/mem/prompts/batch-99.md";
      yield* fs.makeDirectory("/mem/prompts");
      yield* fs.writeFileString(link, "linked content");

      const inspected: string[] = [];
      const followed: string[] = [];

      const writer = yield* workspace({
        stat: (name) =>
          Effect.suspend(() => {
            followed.push(name);

            return fs.stat(name);
          }),
        lstat: (name) =>
          name === link
            ? fs.stat(name).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    inspected.push(name);
                  })
                ),
                Effect.map((info) => ({
                  ...info,
                  type: "SymbolicLink" as const,
                }))
              )
            : fs.lstat(name),
      });

      assert.equal((yield* fs.stat(link)).type, "File");
      yield* writer.prunePromptBatches(0);
      assert.deepEqual(inspected, [link]);
      assert.deepEqual(followed, []);
      assert.equal(yield* fs.readFileString(link), "linked content");
    }).pipe(Effect.provide(memoryFileSystemLayer))
);

it.effect(
  "malformed records fail before replacing either destination or leaving staged files",
  () =>
    Effect.gen(function* malformed() {
      const { fs, workspace } = yield* setup;
      const writer = yield* workspace({});
      const manifestPath = "/mem/candidates.json";
      const reviewPath = "/mem/reviews.json";
      yield* fs.writeFileString(manifestPath, original);
      yield* fs.writeFileString(reviewPath, original);
      const entries = yield* fs.readDirectory(dir);

      const manifest = yield* Effect.flip(
        writer.writeManifest({
          version: 1,
          seed: "",
          perLevel: 1,
          candidates: [],
        })
      );

      assert.ok(Schema.is(InvalidManifestError)(manifest));
      assert.equal(manifest.path, manifestPath);
      assert.ok(Schema.isSchemaError(manifest.cause));
      assert.equal(
        manifest[CliError.userMessage],
        `Invalid candidate manifest at ${manifestPath}`
      );
      assert.equal(yield* fs.readFileString(manifestPath), original);
      assert.deepEqual(yield* fs.readDirectory(dir), entries);

      const review = yield* Effect.flip(
        writer.writeReviewFile({
          version: 1,
          verdicts: { id: { status: "trim", removeWords: ["bad"] } },
        })
      );

      assert.ok(Schema.is(InvalidReviewFileError)(review));
      assert.equal(review.path, reviewPath);
      assert.ok(Schema.isSchemaError(review.cause));
      assert.equal(
        review[CliError.userMessage],
        `Invalid review file at ${reviewPath}`
      );
      assert.equal(yield* fs.readFileString(reviewPath), original);
      assert.deepEqual(yield* fs.readDirectory(dir), entries);
    }).pipe(Effect.provide(memoryFileSystemLayer))
);
