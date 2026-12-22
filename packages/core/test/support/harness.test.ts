import { it } from "@effect/vitest";
import { isolatedTestEnv, makeTestDir } from "@word-rally/test-support/env";
import { createLogCapture, runChecks } from "@word-rally/test-support/logs";
import { memoryFileSystemLayer } from "@word-rally/test-support/memory-fs";
import {
  checkProperty,
  missingPaths,
} from "@word-rally/test-support/schema-coverage";
import { checkpoints, sleepWitness } from "@word-rally/test-support/sync";
import {
  Cause,
  Clock,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Predicate,
  Schema,
  SchemaAST,
  Stream,
} from "effect";
import * as Arbitrary from "effect/Arbitrary";
import { TestClock } from "effect/testing";
import { describe, expect } from "vitest";

describe("test support harness", () => {
  it.effect("stateful warning patterns match every occurrence", () =>
    Effect.gen(function* statefulWarnings() {
      const logs = createLogCapture();
      logs.expectWarnings(/retry/gu, /slow/uy);

      for (const message of ["retry", "retry", "slow", "slow"]) {
        yield* Effect.logWarning(message).pipe(logs.provide);
      }

      logs.verify();
    })
  );

  it.effect(
    "interrupting one waiter leaves its peer visible until release",
    () =>
      Effect.gen(function* sharedGate() {
        const sync = yield* checkpoints;
        const gate = yield* sync.gate("shared");

        const first = yield* Effect.forkChild(gate.enter, {
          startImmediately: true,
        });

        const second = yield* Effect.forkChild(gate.enter, {
          startImmediately: true,
        });

        expect(sync.snapshot().checkpointsSeen).toEqual([
          "shared:entered",
          "shared:entered",
        ]);
        yield* Fiber.interrupt(first);
        expect(sync.snapshot().openGates).toEqual(["shared"]);
        expect(yield* gate.isOpen).toBe(true);
        yield* gate.release;
        expect(yield* Fiber.join(second)).toBe("released");
        expect(sync.snapshot().openGates).toEqual([]);
      })
  );

  it.effect("unrelated sleeps do not renew the armed-sleep deadline", () =>
    Effect.gen(function* boundedWait() {
      const clock = yield* Clock.Clock;
      const witness = yield* sleepWitness(undefined, clock);

      const waiting = yield* Effect.forkChild(
        Effect.flip(witness.awaitArmed("1 minute", "10 seconds")),
        { startImmediately: true }
      );

      yield* TestClock.adjust("6 seconds");

      const unrelated = yield* Effect.forkChild(
        witness.provide(Effect.sleep("30 seconds")),
        { startImmediately: true }
      );

      yield* TestClock.adjust("3 seconds");
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      expect(waiting.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(waiting)).toMatchObject({
        label: "sleep:60000ms",
        state: "virtualNow=10000",
      });
      yield* Fiber.interrupt(unrelated);
    })
  );

  it("descends through suspended schemas per branch without following cycles forever", () => {
    interface Tree {
      readonly label?: string;
      readonly children: readonly Tree[];
    }

    const tree: Schema.Codec<Tree> = Schema.suspend(() =>
      Schema.Struct({
        label: Schema.optionalKey(Schema.String),
        children: Schema.Array(tree),
      })
    );

    const pair = Schema.Struct({ left: tree, right: tree });
    const branch = { children: [{ children: [] }] };
    expect(
      missingPaths(SchemaAST.toEncoded(pair.ast), [
        { left: branch, right: branch },
      ])
    ).toEqual([".left.label", ".right.label"]);
  });

  it.effect(
    "files and directories cannot replace each other or orphan children",
    () =>
      Effect.gen(function* directorySafety() {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString("/mem/file", "contents");

        for (const collision of [
          fs.writeFileString("/mem", "bad"),
          fs.copyFile("/mem/file", "/mem"),
          fs.rename("/mem/file", "/mem"),
          fs.makeDirectory("/mem/file"),
          fs.makeDirectory("/mem/file/child", { recursive: true }),
        ]) {
          expect((yield* Effect.flip(collision)).reason).toHaveProperty(
            "_tag",
            "AlreadyExists"
          );
        }

        expect((yield* Effect.flip(fs.remove("/mem"))).reason).toHaveProperty(
          "_tag",
          "DirectoryNotEmpty"
        );
        expect(yield* fs.readFileString("/mem/file")).toBe("contents");
        yield* fs.remove("/", { recursive: true });
        expect(yield* fs.readDirectory("/")).toEqual([]);
        expect(yield* fs.exists("/mem/file")).toBe(false);
      }).pipe(Effect.provide(memoryFileSystemLayer))
  );

  it.effect(
    "directory moves preserve descendants, inode identity and hard-link updates",
    () =>
      Effect.gen(function* moveTree() {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory("/mem/sub/deep", { recursive: true });
        yield* fs.writeFileString("\\mem\\sub\\deep\\item", "text");
        yield* fs.link("/mem/sub/deep/item", "/mem/alias");
        const stamp = new Date(1234);
        yield* fs.utimes("/mem/alias", stamp, stamp);
        const before = yield* fs.stat("/mem/sub/deep/item");
        expect(before.mtime).toEqual(Option.some(stamp));
        yield* fs.rename("/mem/sub", "/mem/new");
        expect(yield* fs.exists("/mem/sub")).toBe(false);
        expect(yield* fs.readDirectory("/mem/new/deep")).toEqual(["item"]);
        yield* fs.rename("/mem/new/deep/item", "/mem/moved");
        const moved = yield* fs.stat("/mem/moved");
        expect(moved.ino).toEqual(before.ino);
        expect(moved.mtime).toEqual(before.mtime);
        yield* fs.chmod("/mem/moved", 0o400);
        expect((yield* fs.stat("/mem/alias")).mode).toBe(0o400);
      }).pipe(Effect.provide(memoryFileSystemLayer))
  );

  it.effect(
    "append extends bytes and exclusive append requires a fresh file",
    () =>
      Effect.gen(function* append() {
        const fs = yield* FileSystem.FileSystem;

        for (const flag of ["ax", "ax+"] as const) {
          const file = `/mem/${flag}`;
          yield* fs.writeFileString(file, "α", { flag });
          yield* fs.writeFileString(file, "b", { flag: "a" });
          yield* fs.writeFileString(file, "c", { flag: "a+" });

          const duplicate = yield* Effect.flip(
            fs.writeFileString(file, "d", { flag })
          );

          expect(duplicate.reason).toHaveProperty("_tag", "AlreadyExists");
          expect(yield* fs.readFileString(file)).toBe("αbc");
        }
      }).pipe(Effect.provide(memoryFileSystemLayer))
  );

  it.effect(
    "temp creation and access check the actual parent and permissions",
    () =>
      Effect.gen(function* access() {
        const fs = yield* FileSystem.FileSystem;
        const options = { directory: "/missing" };

        for (const create of [
          fs.makeTempDirectory(options),
          fs.makeTempFile(options),
        ]) {
          expect((yield* Effect.flip(create)).reason).toHaveProperty(
            "_tag",
            "NotFound"
          );
        }

        expect(
          (yield* Effect.flip(fs.access("/missing"))).reason
        ).toHaveProperty("_tag", "NotFound");
        yield* fs.writeFileString("/mem/file", "data", { mode: 0o400 });
        yield* fs.access("/mem/file", { readable: true });
        expect(
          (yield* Effect.flip(fs.access("/mem/file", { writable: true })))
            .reason
        ).toHaveProperty("_tag", "PermissionDenied");
      }).pipe(Effect.provide(memoryFileSystemLayer))
  );

  it.effect(
    "unsupported file operations report a defect, even on existing paths",
    () =>
      Effect.gen(function* unsupported() {
        const fs = yield* FileSystem.FileSystem;
        const file = "/mem/file";
        yield* fs.writeFileString(file, "data");

        for (const operation of [
          fs.open(file),
          fs.copy(file, "/mem/out"),
          fs.truncate(file),
          fs.readDirectoryEntries("/mem"),
          fs.glob("**"),
          Stream.runDrain(fs.stream(file)),
          Stream.run(Stream.make(new Uint8Array()), fs.sink(file)),
        ]) {
          const cause = yield* Effect.flip(
            Effect.sandbox(Effect.asVoid(operation))
          );

          expect(Cause.pretty(cause)).toContain(
            "not implemented in memoryFileSystemLayer"
          );
        }
      }).pipe(Effect.provide(memoryFileSystemLayer))
  );

  it.effect(
    "captures Effect logs and fails on unexpected or missing warnings",
    () =>
      Effect.gen(function* verifyLogCapture() {
        const logs = createLogCapture();
        logs.expectWarnings(/degraded mode/u);

        yield* Effect.logWarning("running in degraded mode").pipe(logs.provide);
        expect(() => {
          logs.verify();
        }).not.toThrow();

        yield* Effect.logWarning("surprise warning").pipe(logs.provide);
        expect(() => {
          logs.verify();
        }).toThrow(/surprise warning/u);

        logs.expectWarnings(/never emitted/u);
        expect(() => {
          logs.verify();
        }).toThrow(/never emitted/u);
      })
  );

  it("runChecks executes every check and aggregates multiple failures", () => {
    const ran: string[] = [];

    expect(() => {
      runChecks(
        () => {
          ran.push("first");
          throw new Error("first failure");
        },
        () => {
          ran.push("second");
          throw new Error("second failure");
        }
      );
    }).toThrow(AggregateError);

    expect(ran).toEqual(["first", "second"]);
  });

  it.effect(
    "auto-releases scoped gates on scope exit and witnesses TestClock sleeps",
    () =>
      Effect.gen(function* verifySyncPrimitives() {
        const sync = yield* checkpoints;
        const gate = yield* sync.gate("work");

        const worker = yield* Effect.forkChild(gate.enter);
        yield* gate.entered;
        expect(yield* gate.isOpen).toBe(true);

        yield* gate.release;
        expect(yield* Fiber.join(worker)).toBe("released");
        expect(yield* gate.isOpen).toBe(false);

        const sleeps = yield* sleepWitness(sync.diagnostics);

        const sleeper = yield* Effect.forkChild(
          Effect.sleep("30 seconds").pipe(
            Effect.as("done" as const),
            sleeps.provide
          )
        );

        yield* sleeps.awaitArmed("30 seconds");
        yield* TestClock.adjust("30 seconds");
        expect(yield* Fiber.join(sleeper)).toBe("done");
      })
  );

  it.effect(
    "memoryFileSystemLayer enforces exclusive creation and NotFound errors",
    () =>
      Effect.gen(function* verifyMemoryFs() {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "mem-" });
        const file = `${dir}/record.json`;

        yield* fs.writeFileString(file, '{"ok":true}', { flag: "wx" });
        expect(yield* fs.readFileString(file)).toBe('{"ok":true}');

        const duplicate = yield* Effect.flip(
          fs.writeFileString(file, '{"ok":false}', { flag: "wx" })
        );

        expect(duplicate.reason).toHaveProperty("_tag", "AlreadyExists");

        const missing = yield* Effect.flip(
          fs.readFileString(`${dir}/missing.json`)
        );

        expect(missing.reason).toHaveProperty("_tag", "NotFound");
      }).pipe(Effect.provide(memoryFileSystemLayer))
  );

  it("isolatedTestEnv redirects HOME, TMPDIR, and XDG directories inside scratch", () => {
    const root = makeTestDir("starter-env-");
    const env = isolatedTestEnv(root);

    expect(env.HOME?.startsWith(root)).toBe(true);
    expect(env.TMPDIR?.startsWith(root)).toBe(true);
    expect(env.XDG_CONFIG_HOME?.startsWith(root)).toBe(true);
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
  });

  it.effect(
    "missingPaths detects uncovered fields and checkProperty validates schemas",
    () =>
      Effect.gen(function* verifySchemaCoverage() {
        const RecordSchema = Schema.Struct({
          id: Schema.String,
          note: Schema.optionalKey(Schema.String),
        });

        const encoded = SchemaAST.toEncoded(RecordSchema.ast);
        expect(missingPaths(encoded, [{ id: "1" }])).toEqual([".note"]);
        expect(
          missingPaths(encoded, [{ id: "1" }, { id: "2", note: "covered" }])
        ).toEqual([]);

        const arb = Arbitrary.schema(RecordSchema);
        yield* checkProperty(
          arb,
          (value) =>
            Effect.sync(() => {
              expect(Predicate.isString(value.id)).toBe(true);
            }),
          { runs: 25, seed: 42 }
        );
      })
  );

  it.effect(
    "chmod preserves file contents and modes survive overwrites and rename until removal",
    () =>
      Effect.gen(function* verifyFileModes() {
        const fs = yield* FileSystem.FileSystem;
        const file = "/mem/source";
        const target = "/mem/target";
        yield* fs.writeFileString(file, "original", { mode: 0o640 });
        expect((yield* fs.stat(file)).mode).toBe(0o640);
        yield* fs.chmod(file, 0o600);
        expect(yield* fs.readFileString(file)).toBe("original");
        expect((yield* fs.stat(file)).mode).toBe(0o600);
        yield* fs.writeFile(file, new Uint8Array([1]), { mode: 0o666 });
        yield* fs.writeFileString(target, "old");
        yield* fs.rename(file, target);
        expect((yield* fs.stat(target)).mode).toBe(0o600);
        yield* fs.remove(target);
        yield* fs.writeFileString(target, "new");
        expect((yield* fs.stat(target)).mode).toBe(0o644);
      }).pipe(Effect.provide(memoryFileSystemLayer))
  );

  it.effect(
    "chmod updates directories and reports NotFound without creating missing paths",
    () =>
      Effect.gen(function* verifyDirectoryModes() {
        const fs = yield* FileSystem.FileSystem;
        const dir = "/mem/private";
        yield* fs.makeDirectory(dir, { mode: 0o750 });
        expect((yield* fs.stat(dir)).mode).toBe(0o750);
        yield* fs.chmod(dir, 0o700);
        expect((yield* fs.stat(dir)).mode).toBe(0o700);
        yield* fs.remove(dir);
        const error = yield* Effect.flip(fs.chmod(dir, 0o755));
        expect(error.reason).toHaveProperty("_tag", "NotFound");
        expect(error.reason).toMatchObject({
          method: "chmod",
          pathOrDescriptor: dir,
        });
        expect(yield* fs.exists(dir)).toBe(false);
      }).pipe(Effect.provide(memoryFileSystemLayer))
  );
});
