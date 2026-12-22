import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
} from "effect";

import { buildIndex, parseDenylist, parseWordList } from "#lexicon";
import {
  CandidateManifestJson,
  InvalidManifestError,
  InvalidReviewFileError,
  ReviewFile,
  ReviewFileJson,
  WorkspaceIoError,
} from "#schema";
import type {
  CandidateManifestData,
  ReviewFileData,
  WorkspacePathsData,
} from "#schema";

const make = Effect.fnUntraced(function* makeWorkspace(
  paths: WorkspacePathsData
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const readText = Effect.fn("PuzzleWorkspace.readText")(function* readText(
    filePath: string
  ) {
    return yield* fs.readFileString(filePath).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceIoError({
            operation: "read",
            path: filePath,
            cause,
          })
      )
    );
  });

  const readOptionalText = Effect.fn("PuzzleWorkspace.readOptionalText")(
    function* readOptionalText(filePath: string) {
      return yield* fs.readFileString(filePath).pipe(
        Effect.asSome,
        Effect.catchReason(
          "PlatformError",
          "NotFound",
          () => Effect.succeedNone
        ),
        Effect.mapError(
          (cause) =>
            new WorkspaceIoError({
              operation: "read",
              path: filePath,
              cause,
            })
        )
      );
    }
  );

  const publishAtomic = Effect.fn("PuzzleWorkspace.publishAtomic")(
    function* publishAtomic(filePath: string, content: string) {
      const dir = path.dirname(filePath);

      yield* fs.makeDirectory(dir, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new WorkspaceIoError({
              operation: "create directory for",
              path: dir,
              cause,
            })
        )
      );

      const staged = yield* fs
        .makeTempFileScoped({
          directory: dir,
          prefix: ".publish-",
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new WorkspaceIoError({
                operation: "stage temp file in",
                path: dir,
                cause,
              })
          )
        );

      yield* fs.writeFileString(staged, content).pipe(
        Effect.mapError(
          (cause) =>
            new WorkspaceIoError({
              operation: "write staged file",
              path: staged,
              cause,
            })
        )
      );

      const existing = yield* fs.stat(filePath).pipe(
        Effect.asSome,
        Effect.catchReason(
          "PlatformError",
          "NotFound",
          () => Effect.succeedNone
        ),
        Effect.mapError(
          (cause) =>
            new WorkspaceIoError({
              operation: "stat",
              path: filePath,
              cause,
            })
        )
      );

      if (Option.isSome(existing)) {
        yield* fs.chmod(staged, existing.value.mode).pipe(
          Effect.mapError(
            (cause) =>
              new WorkspaceIoError({
                operation: "preserve permissions on",
                path: filePath,
                cause,
              })
          )
        );
      }

      yield* fs.rename(staged, filePath).pipe(
        Effect.mapError(
          (cause) =>
            new WorkspaceIoError({
              operation: "publish",
              path: filePath,
              cause,
            })
        )
      );
    },
    Effect.scoped
  );

  const manifestPath = path.join(paths.dataDir, "candidates.json");
  const reviewsPath = path.join(paths.dataDir, "reviews.json");
  const promptsDir = path.join(paths.dataDir, "prompts");

  const loadLexicon = Effect.fn("PuzzleWorkspace.loadLexicon")(
    function* loadLexicon() {
      const wordsPath = path.join(paths.dataDir, "words.txt");
      const denylistPath = path.join(paths.dataDir, "denylist.txt");
      const denylistRaw = yield* readOptionalText(denylistPath);
      const wordsText = yield* readText(wordsPath);

      const denylist = parseDenylist(Option.getOrElse(denylistRaw, () => ""));

      return buildIndex(parseWordList(wordsText, denylist));
    }
  );

  const loadAnswerLexicon = Effect.fn("PuzzleWorkspace.loadAnswerLexicon")(
    function* loadAnswerLexicon() {
      const scrabblePath = path.join(paths.dataDir, "enable1.txt");
      const denylistPath = path.join(paths.dataDir, "denylist.txt");
      const scrabbleRaw = yield* readOptionalText(scrabblePath);

      if (Option.isNone(scrabbleRaw)) {
        return Option.none();
      }

      const denylistRaw = yield* readOptionalText(denylistPath);
      const denylist = parseDenylist(Option.getOrElse(denylistRaw, () => ""));

      return Option.some(
        buildIndex(parseWordList(scrabbleRaw.value, denylist))
      );
    }
  );

  const loadReviewFile = Effect.fn("PuzzleWorkspace.loadReviewFile")(
    function* loadReviewFile() {
      const raw = yield* readOptionalText(reviewsPath);

      if (Option.isNone(raw)) {
        return ReviewFile.make({ version: 1, verdicts: {} });
      }

      return yield* Schema.decodeEffect(ReviewFileJson)(raw.value, {
        onExcessProperty: "error",
      }).pipe(
        Effect.mapError(
          (cause) =>
            new InvalidReviewFileError({
              path: reviewsPath,
              cause,
            })
        )
      );
    }
  );

  const loadManifest = Effect.fn("PuzzleWorkspace.loadManifest")(
    function* loadManifest() {
      const raw = yield* readOptionalText(manifestPath);

      if (Option.isNone(raw)) {
        return Option.none<CandidateManifestData>();
      }

      const decoded = yield* Schema.decodeEffect(CandidateManifestJson)(
        raw.value,
        { onExcessProperty: "error" }
      ).pipe(
        Effect.mapError(
          (cause) =>
            new InvalidManifestError({
              path: manifestPath,
              cause,
            })
        )
      );

      return Option.some(decoded);
    }
  );

  const writeManifest = Effect.fn("PuzzleWorkspace.writeManifest")(
    function* writeManifest(manifest: CandidateManifestData) {
      const encoded = yield* Schema.encodeEffect(CandidateManifestJson)(
        manifest
      ).pipe(
        Effect.mapError(
          (cause) =>
            new InvalidManifestError({
              path: manifestPath,
              cause,
            })
        )
      );

      yield* publishAtomic(manifestPath, `${encoded}\n`);
    }
  );

  const writePromptBatch = Effect.fn("PuzzleWorkspace.writePromptBatch")(
    function* writePromptBatch(fileName: string, content: string) {
      const targetPath = path.join(promptsDir, fileName);
      yield* publishAtomic(targetPath, content);

      return targetPath;
    }
  );

  const regularFile = Schema.is(Schema.Literal("File"));

  /** Only generated files belong to the batch set, never directories or symlinks. */
  const prunePromptBatches = Effect.fn("PuzzleWorkspace.prunePromptBatches")(
    function* prunePromptBatches(batchCount: number) {
      const entries = yield* fs.readDirectory(promptsDir).pipe(
        Effect.catchReason("PlatformError", "NotFound", () =>
          Effect.succeed([])
        ),
        Effect.mapError(
          (cause) =>
            new WorkspaceIoError({
              operation: "list",
              path: promptsDir,
              cause,
            })
        )
      );

      for (const name of entries) {
        const batchNumber = /^batch-(?<number>0[1-9]|[1-9]\d+)\.md$/u.exec(
          name
        )?.[1];

        if (
          batchNumber === undefined ||
          batchNumber === "" ||
          Number(batchNumber) <= batchCount
        ) {
          continue;
        }

        const target = path.join(promptsDir, name);

        yield* fs.lstat(target).pipe(
          Effect.flatMap((info) =>
            regularFile(info.type) ? fs.remove(target) : Effect.void
          ),
          Effect.mapError(
            (cause) =>
              new WorkspaceIoError({
                operation: "remove stale batch",
                path: target,
                cause,
              })
          )
        );
      }
    }
  );

  const writeCatalog = Effect.fn("PuzzleWorkspace.writeCatalog")(
    function* writeCatalog(source: string, outPath: Option.Option<string>) {
      const destination = Option.match(outPath, {
        onNone: () => paths.defaultCatalogOut,
        onSome: (custom) => path.resolve(custom),
      });

      yield* publishAtomic(destination, source);

      return destination;
    }
  );

  const writeReviewFile = Effect.fn("PuzzleWorkspace.writeReviewFile")(
    function* writeReviewFile(reviewFile: ReviewFileData) {
      const encoded = yield* Schema.encodeEffect(ReviewFileJson)(
        reviewFile
      ).pipe(
        Effect.mapError(
          (cause) =>
            new InvalidReviewFileError({
              path: reviewsPath,
              cause,
            })
        )
      );

      yield* publishAtomic(reviewsPath, `${encoded}\n`);
    }
  );

  return {
    promptsDir,
    loadLexicon,
    loadAnswerLexicon,
    loadReviewFile,
    loadManifest,
    writeManifest,
    writePromptBatch,
    prunePromptBatches,
    writeCatalog,
    writeReviewFile,
  };
});

export class PuzzleWorkspace extends Context.Service<
  PuzzleWorkspace,
  Effect.Success<ReturnType<typeof make>>
>()("@word-rally/puzzle-compiler/PuzzleWorkspace") {
  static readonly make = make;

  static readonly layer = (paths: WorkspacePathsData) =>
    Layer.effect(this, this.make(paths));
}
