import {
  ByteSize,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Sink,
  Stream,
} from "effect";
import * as PlatformError from "effect/PlatformError";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface Entry {
  data: Uint8Array;
  readonly ino: bigint;
  mode: number;
  mtime: number;
}

const failure =
  (reason: PlatformError.SystemError["_tag"]) =>
  (method: string, pathOrDescriptor: string) =>
    Effect.fail(
      PlatformError.systemError({
        _tag: reason,
        method,
        module: "FileSystem",
        pathOrDescriptor,
      })
    );

const notFound = failure("NotFound");
const alreadyExists = failure("AlreadyExists");
const notEmpty = failure("DirectoryNotEmpty");

const hasPermission = (mode: number, bit: number) =>
  [1, 8, 64].some((place) => Math.floor(mode / (place * bit)) % 2 === 1);

const unsupported = (method: string) =>
  new Error(`${method} not implemented in memoryFileSystemLayer`);

const unsupportedOperation = (method: string) =>
  Effect.orDie(Effect.fail(unsupported(method)));

const prefixOf = (key: string) => (key === "/" ? "/" : `${key}/`);

const moveTree = <A>(entries: Map<string, A>, from: string, to: string) => {
  const prefix = prefixOf(from);

  for (const [key, value] of entries) {
    if (key === from || key.startsWith(prefix)) {
      entries.delete(key);
      entries.set(to + key.slice(from.length), value);
    }
  }
};

const infoOf = (
  type: FileSystem.File.Type,
  size: number,
  mtime: number,
  ino: bigint,
  mode: number
): FileSystem.File.Info => ({
  atime: Option.some(new Date(mtime)),
  birthtime: Option.some(new Date(mtime)),
  blksize: Option.none(),
  blocks: Option.none(),
  dev: 0n,
  gid: Option.none(),
  ino: Option.some(ino),
  mode,
  mtime: Option.some(new Date(mtime)),
  nlink: Option.some(1n),
  rdev: Option.none(),
  size: ByteSize.bytes(size),
  type,
  uid: Option.none(),
});

/** Fresh in-memory `FileSystem` layer supporting files, directories, `wx`, rename, stat, and scoped temp dirs. */
export const memoryFileSystemLayer: Layer.Layer<FileSystem.FileSystem> =
  Layer.fresh(
    Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* makeMemoryFileSystem() {
        const path = yield* Path.Path;

        const normalize = (p: string) =>
          path.resolve("/", p.replaceAll("\\", "/"));

        const dirs = new Map([
          ["/", 0o755],
          ["/mem", 0o755],
        ]);

        const files = new Map<string, Entry>();
        let seq = 1n;
        let tick = 1_700_000_000_000;
        let tmpSeq = 0;

        const nextStamp = () => {
          seq += 1n;
          tick += 1;

          return { ino: seq, mtime: tick };
        };

        const occupied = (key: string) => dirs.has(key) || files.has(key);

        const hasChildren = (key: string) => {
          const prefix = prefixOf(key);

          for (const name of files.keys()) {
            if (name.startsWith(prefix)) {
              return true;
            }
          }

          for (const name of dirs.keys()) {
            if (name !== key && name.startsWith(prefix)) {
              return true;
            }
          }

          return false;
        };

        const statImpl = (p: string) =>
          Effect.suspend(() => {
            const key = normalize(p);
            const file = files.get(key);

            if (file !== undefined) {
              return Effect.succeed(
                infoOf(
                  "File",
                  file.data.byteLength,
                  file.mtime,
                  file.ino,
                  file.mode
                )
              );
            }

            const mode = dirs.get(key);

            if (mode !== undefined) {
              return Effect.succeed(infoOf("Directory", 0, tick, 1n, mode));
            }

            return notFound("stat", p);
          });

        const writeBytes = (
          p: string,
          data: Uint8Array,
          options?: Parameters<FileSystem.FileSystem["writeFile"]>[2]
        ) =>
          Effect.suspend(() => {
            const key = normalize(p);
            const parent = path.dirname(key);

            if (!dirs.has(parent)) {
              return notFound("writeFile", p);
            }

            const flag = options?.flag;
            const previous = files.get(key);

            if (
              dirs.has(key) ||
              (flag?.includes("x") === true && previous !== undefined)
            ) {
              return alreadyExists("writeFile", p);
            }

            if (previous) {
              if (flag?.startsWith("a") === true) {
                const joined = new Uint8Array(
                  previous.data.length + data.length
                );

                joined.set(previous.data);
                joined.set(data, previous.data.length);
                previous.data = joined;
              } else {
                previous.data = new Uint8Array(data);
              }

              tick += 1;
              previous.mtime = tick;
            } else {
              files.set(key, {
                data: new Uint8Array(data),
                mode: options?.mode ?? 0o644,
                ...nextStamp(),
              });
            }

            return Effect.void;
          });

        const removeImpl: FileSystem.FileSystem["remove"] = (p, options) =>
          Effect.suspend(() => {
            const key = normalize(p);

            if (files.delete(key)) {
              return Effect.void;
            }

            if (dirs.has(key)) {
              const prefix = prefixOf(key);

              if (options?.recursive === true) {
                for (const f of files.keys()) {
                  if (f.startsWith(prefix)) {
                    files.delete(f);
                  }
                }

                for (const d of dirs.keys()) {
                  if (d !== "/" && (d === key || d.startsWith(prefix))) {
                    dirs.delete(d);
                  }
                }

                return Effect.void;
              }

              if (hasChildren(key)) {
                return notEmpty("remove", p);
              }

              if (key !== "/") {
                dirs.delete(key);
              }

              return Effect.void;
            }

            return options?.force === true
              ? Effect.void
              : notFound("remove", p);
          });

        const tempPath = (
          directory: string | undefined,
          prefix: string | undefined,
          suffix = "",
          method = "makeTempFile"
        ) => {
          const base = normalize(directory ?? "/mem");

          if (!dirs.has(base)) {
            return notFound(method, base);
          }

          let key: string;

          do {
            tmpSeq += 1;
            key = normalize(
              path.join(base, `${prefix ?? "tmp-"}${tmpSeq}${suffix}`)
            );

            if (path.dirname(key) !== base || key === base) {
              return notFound(method, key);
            }
          } while (occupied(key));

          return Effect.succeed(key);
        };

        const makeTempDirectory: FileSystem.FileSystem["makeTempDirectory"] =
          Effect.fnUntraced(function* createTempDirectory(
            options?: Parameters<FileSystem.FileSystem["makeTempDirectory"]>[0]
          ) {
            const key = yield* tempPath(
              options?.directory,
              options?.prefix,
              "",
              "makeTempDirectory"
            );

            dirs.set(key, 0o755);

            return key;
          });

        const makeTempFile: FileSystem.FileSystem["makeTempFile"] =
          Effect.fnUntraced(function* createTempFile(
            options?: Parameters<FileSystem.FileSystem["makeTempFile"]>[0]
          ) {
            const key = yield* tempPath(
              options?.directory,
              options?.prefix,
              options?.suffix
            );

            files.set(key, {
              data: new Uint8Array(0),
              mode: 0o644,
              ...nextStamp(),
            });

            return key;
          });

        return FileSystem.makeNoop({
          access: (p, options) =>
            Effect.suspend(() => {
              const key = normalize(p);
              const mode = files.get(key)?.mode ?? dirs.get(key);

              if (mode === undefined) {
                return notFound("access", p);
              }

              if (
                (options?.readable === true && !hasPermission(mode, 4)) ||
                (options?.writable === true && !hasPermission(mode, 2))
              ) {
                return failure("PermissionDenied")("access", p);
              }

              return Effect.void;
            }),
          copy: () => unsupportedOperation("copy"),
          glob: () => unsupportedOperation("glob"),
          open: () => unsupportedOperation("open"),
          readDirectoryEntries: () =>
            unsupportedOperation("readDirectoryEntries"),
          sink: () => Sink.die(unsupported("sink")),
          stream: () => Stream.die(unsupported("stream")),
          truncate: () => unsupportedOperation("truncate"),
          chmod: (p, mode) =>
            Effect.suspend(() => {
              const key = normalize(p);
              const file = files.get(key);

              if (file !== undefined) {
                file.mode = mode;

                return Effect.void;
              }

              if (!dirs.has(key)) {
                return notFound("chmod", p);
              }

              dirs.set(key, mode);

              return Effect.void;
            }),
          copyFile: (fromPath, toPath) =>
            Effect.suspend(() => {
              const src = files.get(normalize(fromPath));

              if (src === undefined) {
                return notFound("copyFile", fromPath);
              }

              const to = normalize(toPath);

              if (!dirs.has(path.dirname(to))) {
                return notFound("copyFile", toPath);
              }

              if (dirs.has(to)) {
                return alreadyExists("copyFile", toPath);
              }

              const stamp = nextStamp();
              files.set(to, {
                data: new Uint8Array(src.data),
                mode: src.mode,
                ino: stamp.ino,
                mtime: stamp.mtime,
              });

              return Effect.void;
            }),
          exists: (p) =>
            Effect.sync(() => {
              const key = normalize(p);

              return files.has(key) || dirs.has(key);
            }),
          link: (fromPath, toPath) =>
            Effect.suspend(() => {
              const src = files.get(normalize(fromPath));

              if (src === undefined) {
                return notFound("link", fromPath);
              }

              const to = normalize(toPath);

              if (files.has(to) || dirs.has(to)) {
                return alreadyExists("link", toPath);
              }

              if (!dirs.has(path.dirname(to))) {
                return notFound("link", toPath);
              }

              files.set(to, src);

              return Effect.void;
            }),
          lstat: statImpl,
          makeDirectory: (p, options) =>
            Effect.suspend(() => {
              const key = normalize(p);

              if (dirs.has(key)) {
                return options?.recursive === true
                  ? Effect.void
                  : alreadyExists("makeDirectory", p);
              }

              const missing = [];
              let current = key;

              while (!dirs.has(current)) {
                if (files.has(current)) {
                  return alreadyExists("makeDirectory", p);
                }

                missing.push(current);
                current = path.dirname(current);
              }

              if (options?.recursive !== true && missing.length > 1) {
                return notFound("makeDirectory", p);
              }

              for (const dir of missing) {
                dirs.set(dir, options?.mode ?? 0o755);
              }

              return Effect.void;
            }),
          makeTempDirectory,
          makeTempDirectoryScoped: (options) =>
            Effect.acquireRelease(makeTempDirectory(options), (dir) =>
              Effect.ignore(removeImpl(dir, { force: true, recursive: true }))
            ),
          makeTempFile,
          makeTempFileScoped: (options) =>
            Effect.acquireRelease(makeTempFile(options), (filePath) =>
              Effect.ignore(removeImpl(filePath, { force: true }))
            ),
          readDirectory: (p, options) =>
            Effect.suspend(() => {
              const key = normalize(p);

              if (!dirs.has(key)) {
                return notFound("readDirectory", p);
              }

              const prefix = prefixOf(key);
              const names = new Set<string>();

              for (const entry of [...files.keys(), ...dirs.keys()]) {
                if (entry !== key && entry.startsWith(prefix)) {
                  const rest = entry.slice(prefix.length);
                  const slash = rest.indexOf("/");
                  names.add(
                    options?.recursive === true || slash === -1
                      ? rest
                      : rest.slice(0, slash)
                  );
                }
              }

              return Effect.succeed([...names]);
            }),
          readFile: (p) =>
            Effect.suspend(() => {
              const file = files.get(normalize(p));

              return file === undefined
                ? notFound("readFile", p)
                : Effect.succeed(new Uint8Array(file.data));
            }),
          readFileString: (p) =>
            Effect.suspend(() => {
              const file = files.get(normalize(p));

              return file === undefined
                ? notFound("readFileString", p)
                : Effect.succeed(decoder.decode(file.data));
            }),
          realPath: (p) =>
            Effect.suspend(() => {
              const key = normalize(p);

              return files.has(key) || dirs.has(key)
                ? Effect.succeed(key)
                : notFound("realPath", p);
            }),
          remove: removeImpl,
          rename: (oldPath, newPath) =>
            Effect.suspend(() => {
              const from = normalize(oldPath);
              const to = normalize(newPath);

              if (!occupied(from)) {
                return notFound("rename", oldPath);
              }

              if (from === to) {
                return Effect.void;
              }

              if (!dirs.has(path.dirname(to))) {
                return notFound("rename", newPath);
              }

              const file = files.get(from);

              if (file) {
                if (dirs.has(to)) {
                  return alreadyExists("rename", newPath);
                }

                if (files.get(to) !== file) {
                  files.delete(from);
                  files.set(to, file);
                }

                return Effect.void;
              }

              if (files.has(to)) {
                return alreadyExists("rename", newPath);
              }

              if (to.startsWith(prefixOf(from))) {
                return failure("InvalidData")("rename", newPath);
              }

              if (dirs.has(to) && hasChildren(to)) {
                return notEmpty("rename", newPath);
              }

              moveTree(dirs, from, to);
              moveTree(files, from, to);

              return Effect.void;
            }),
          stat: statImpl,
          utimes: (p, _atime, mtime) =>
            Effect.suspend(() => {
              const key = normalize(p);
              const file = files.get(key);

              if (file === undefined) {
                return dirs.has(key) ? Effect.void : notFound("utimes", p);
              }

              const millis = Predicate.isNumber(mtime)
                ? mtime
                : mtime.getTime();

              file.mtime = millis;

              return Effect.void;
            }),
          writeFile: (p, data, options) => writeBytes(p, data, options),
          writeFileString: (p, data, options) =>
            writeBytes(p, encoder.encode(data), options),
        });
      })
    ).pipe(Layer.provide(Path.layer))
  );
