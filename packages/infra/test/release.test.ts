import { BunServices } from "@effect/platform-bun";
import { it, layer } from "@effect/vitest";
import { Theme } from "@word-rally/core/protocol";
import { memoryFileSystemLayer } from "@word-rally/test-support/memory-fs";
import {
  Data,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Redacted,
  Sink,
  Stream,
} from "effect";
import { Digest } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";

import {
  ReleaseError,
  resolveRelease,
  runRelease,
} from "../src/deployment/release.ts";
import {
  buildRevision,
  sourceRevision,
  VerificationError,
  verify,
} from "../src/deployment/verification.ts";
import type { workspace } from "../src/deployment/verification.ts";
import { siteAssets } from "../src/platform/assets.ts";
import { CommandError } from "../src/platform/command.ts";

const services = Layer.merge(BunServices.layer, Digest.layerWebCrypto);

const unexpectedVerification = () =>
  Effect.fail(new VerificationError({ message: "Unexpected verification" }));

it.effect("rejects invalid release targets and extra arguments", () =>
  Effect.gen(function* rejectInvalid() {
    for (const args of [
      [],
      ["deploy"],
      ["deploy", "staging"],
      ["plan", "preview"],
      ["plan", "preview-rooms"],
      ["destroy", "preview", "rooms"],
      ["deploy", "production", "--no"],
      ["deploy", "production", "--yes", "--yes"],
      ["deploy", "staging", "--yes"],
      ["plan", "production", "--yes"],
      ["smoke", "production", "--yes"],
      ["smoke", "prod"],
      ["smoke", "staging"],
    ]) {
      expect(yield* Effect.flip(resolveRelease(args))).toBeInstanceOf(
        ReleaseError
      );
    }
  })
);

const buildStep = [["--cwd", "../..", "build"]];

const offline = [
  ["--cwd", "../..", "build", "--force"],
  ["--cwd", "../..", "check"],
  ["--cwd", "../..", "test:oracles"],
  ["local stack"],
  ["--cwd", "../..", "tools/mutation.ts", "--changed"],
];

const rehearsal = (
  after: (count: number) => Effect.Effect<void, CommandError> = () =>
    Effect.void
) => {
  const calls: string[][] = [];
  const inputs = { source: "head", build: "output" };

  const environments: ChildProcess.CommandOptions["env"][] = [];

  const record = (
    args: readonly string[],
    env?: ChildProcess.CommandOptions["env"]
  ) =>
    Effect.suspend(() => {
      calls.push([...args]);
      environments.push(env);

      return after(calls.length);
    });

  const checks: typeof workspace = {
    source: Effect.sync(() => inputs.source),
    build: Effect.sync(() => inputs.build),
    run: record,
    stack: record(["local stack"]),
  };

  return { calls, checks, inputs, environments };
};

const alchemy = (verb: string, stage: string) => [
  "varlock",
  "run",
  "--",
  "bun",
  "run",
  "alchemy",
  verb,
  "--stage",
  stage,
];

layer(services)((test) => {
  test.effect(
    "deploy builds, validates artifacts, plans and deploys without running the full verification suite",
    () =>
      Effect.gen(function* deploy() {
        const release = yield* resolveRelease(["deploy", "production"]);
        expect(release.action).toBe("deploy");
        expect(release.target.stage).toBe("production");
        expect(release.target.url).toBe("https://wordrally.devryan.io");
        const { calls, checks } = rehearsal();
        yield* runRelease(release, checks, true);
        expect(calls).toEqual([
          ...buildStep,
          alchemy("plan", release.target.stage),
          alchemy("deploy", release.target.stage),
        ]);
      })
  );

  test.effect("only publishing receives unattended or explicit approval", () =>
    Effect.gen(function* approve() {
      for (const [interactive, ...flags] of [
        [false],
        [true, "--yes"],
        [true, "--", "--yes"],
      ] as const) {
        const { calls, checks } = rehearsal();

        const release = yield* resolveRelease([
          "deploy",
          "production",
          ...flags,
        ]);

        yield* runRelease(release, checks, interactive);
        expect(calls).toEqual([
          ...buildStep,
          alchemy("plan", "production"),
          [...alchemy("deploy", "production"), "--yes"],
        ]);
      }
    })
  );

  test.effect("changed inputs or a failed step prevent deployment", () =>
    Effect.gen(function* stop() {
      const release = yield* resolveRelease(["deploy", "production"]);

      const beforePublish = [...buildStep, alchemy("plan", "production")];

      const failure = new CommandError({ command: "bun", message: "fixture" });

      for (const [index] of beforePublish.entries()) {
        const { calls, checks } = rehearsal((count) =>
          count > index ? Effect.fail(failure) : Effect.void
        );

        const failed = yield* Effect.flip(runRelease(release, checks));

        expect(failed).toBe(failure);
        expect(calls).toEqual(beforePublish.slice(0, index + 1));
      }

      for (const field of ["source", "build"] as const) {
        const { checks, inputs, calls } = rehearsal((count) =>
          Effect.sync(() => {
            if (count === 2) {
              inputs[field] = "edited";
            }
          })
        );

        const drift = yield* Effect.flip(runRelease(release, checks));

        expect(drift).toBeInstanceOf(VerificationError);
        expect(calls).toEqual(beforePublish);
      }
    })
  );

  test.effect(
    "local verification runs every offline check and rejects input drift between steps",
    () =>
      Effect.gen(function* verifyAll() {
        const { calls, checks, environments } = rehearsal();
        yield* verify(checks);
        expect(environments).toEqual([
          undefined,
          undefined,
          { ORACLE_SEED: "42" },
          undefined,
          undefined,
        ]);
        expect(calls).toEqual(offline);

        const full = rehearsal();
        yield* verify(full.checks, true);
        expect(full.calls).toEqual([
          ...offline.slice(0, -1),
          ["--cwd", "../..", "tools/mutation.ts", "--all"],
        ]);

        for (const field of ["source", "build"] as const) {
          for (const after of [2, 3, 4, 5]) {
            const state = rehearsal((count) =>
              Effect.sync(() => {
                if (count === after) {
                  state.inputs[field] = "edited";
                }
              })
            );

            const drift = yield* Effect.flip(verify(state.checks));
            expect(drift).toBeInstanceOf(VerificationError);
            expect(drift.message).toContain("Source or build outputs changed");
            expect(state.calls).toEqual(offline.slice(0, after));
          }
        }
      })
  );

  test.effect(
    "interrupting the browser suite stops verification before mutation testing",
    () =>
      Effect.gen(function* interrupt() {
        const started = yield* Deferred.make<undefined>();

        const { calls, checks } = rehearsal((count) =>
          count === 4
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never)
              )
            : Effect.void
        );

        const fiber = yield* verify(checks).pipe(Effect.forkChild);

        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        expect(calls).toEqual(offline.slice(0, 4));
      })
  );

  test.effect("smoke and plan never start a deployment", () =>
    Effect.gen(function* otherActions() {
      const { calls, checks } = rehearsal();

      for (const args of [
        ["plan", "production"],
        ["smoke", "production"],
      ]) {
        const release = yield* resolveRelease(args);

        yield* runRelease(release, {
          ...checks,
          source: unexpectedVerification(),
          build: unexpectedVerification(),
        });
      }

      expect(calls).toEqual([
        alchemy("plan", "production"),
        ["smoke", "production"],
      ]);
    })
  );
});

const revisionServices = Layer.merge(
  memoryFileSystemLayer,
  Digest.layerWebCrypto
);

const { Exited } = Data.taggedEnum<ChildProcessSpawner.ExitStatus>();

const checkout = (head: string) =>
  ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (!ChildProcess.isStandardCommand(command)) {
        return expect.fail("Expected a Git command");
      }

      expect(command.command).toBe("git");
      const listing = command.args.includes("ls-files");
      expect(command.args).toEqual(
        listing
          ? [
              "-C",
              "../..",
              "ls-files",
              "--cached",
              "--others",
              "--exclude-standard",
              "-z",
            ]
          : ["rev-parse", "HEAD"]
      );

      const output = listing
        ? "bun.lock\0 leading space.ts\0deleted.ts\0"
        : head;

      const stdout = Stream.make(new TextEncoder().encode(output));
      const code = ChildProcessSpawner.ExitCode(0);

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed(Exited({ code })),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout,
        stderr: Stream.empty,
        all: stdout,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    })
  );

const revision = (head: string) =>
  sourceRevision.pipe(
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      checkout(head)
    )
  );

it.effect(
  "source fingerprints bind HEAD, existing Git paths and environment files",
  () =>
    Effect.gen(function* source() {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory("../cloudflare-api");
      yield* fs.makeDirectory("../core");
      yield* fs.makeDirectory("../../apps/web", { recursive: true });

      const files = [
        "../../bun.lock",
        "../../ leading space.ts",
        "../../apps/web/.env.local",
        "../cloudflare-api/.env",
        "../core/.env",
      ];

      for (const file of files) {
        yield* fs.writeFileString(file, "original");
      }

      const before = yield* revision("abc");
      expect(before).toMatch(/^[a-f0-9]{64}$/u);
      expect(yield* revision("def")).not.toBe(before);
      yield* fs.writeFileString("../../ignored.txt", "ignored");
      yield* fs.writeFileString("../../sample.env", "ignored");
      yield* fs.writeFileString("../../.environment", "ignored");
      expect(yield* revision("abc")).toBe(before);

      for (const file of files) {
        yield* fs.writeFileString(file, "edited");
        expect(yield* revision("abc"), file).not.toBe(before);
        yield* fs.writeFileString(file, "original");
      }
    }).pipe(Effect.provide(revisionServices))
);

it.effect("wraps unreadable source directories in a verification error", () =>
  Effect.gen(function* unreadableSource() {
    const error = yield* Effect.flip(revision("abc"));
    expect(error).toBeInstanceOf(VerificationError);
    expect(error.message).toContain("Could not fingerprint the release files");
    expect(Redacted.isRedacted(error.cause)).toBe(true);
  }).pipe(
    Effect.provide(Layer.merge(FileSystem.layerNoop({}), Digest.layerWebCrypto))
  )
);

const chunk = "chunk-1234abcd.js";

const seedBuild = Effect.gen(function* seedBuild() {
  const fs = yield* FileSystem.FileSystem;

  for (const dir of [
    "../cloudflare-api/dist",
    "../core/src/protocol",
    "../core/dist/protocol",
    "../../apps/web/dist",
  ]) {
    yield* fs.makeDirectory(dir, { recursive: true });
  }

  yield* fs.writeFileString("../cloudflare-api/dist/client.js", "export {}");
  yield* fs.writeFileString("../core/src/protocol/wire.ts", "export {}");
  yield* fs.writeFileString("../core/src/types.d.ts", "export {}");
  yield* fs.writeFileString("../core/dist/protocol/wire.js", "export {}");

  for (const file of [...siteAssets(Theme).fixed, chunk]) {
    yield* fs.writeFileString(`../../apps/web/dist/${file}`, file);
  }

  return fs;
});

it.effect(
  "build fingerprints bind the Cloudflare client, core modules, scripts, chunks, themes and artwork",
  () =>
    Effect.gen(function* bind() {
      const fs = yield* seedBuild;
      const before = yield* buildRevision;
      expect(before).toMatch(/^[a-f0-9]{64}$/u);

      for (const file of [
        "../cloudflare-api/dist/client.js",
        "../core/dist/protocol/wire.js",
        "../../apps/web/dist/app.js",
        "../../apps/web/dist/sculpture.js",
        `../../apps/web/dist/${chunk}`,
        "../../apps/web/dist/themes.webp",
        "../../apps/web/dist/theme-40.css",
        "../../apps/web/dist/theme-64-bg.webp",
      ]) {
        const original = yield* fs.readFile(file);
        yield* fs.writeFile(file, new Uint8Array([0, 1, 128, 255]));
        expect(yield* buildRevision, file).not.toBe(before);
        yield* fs.writeFile(file, original);
      }

      expect(yield* buildRevision).toBe(before);
    }).pipe(Effect.provide(revisionServices))
);

it.effect(
  "rejects incomplete or unexpected web assets and missing core modules",
  () =>
    Effect.gen(function* incomplete() {
      const fs = yield* seedBuild;

      const rejectSite = Effect.gen(function* rejectSite() {
        const error = yield* Effect.flip(buildRevision);
        expect(error).toBeInstanceOf(VerificationError);
        expect(error.message).toContain(
          "Unexpected or missing files in apps/web/dist"
        );
      });

      yield* fs.writeFileString("../../apps/web/dist/stale.js", "stale");
      yield* rejectSite;
      yield* fs.remove("../../apps/web/dist/stale.js");

      for (const file of [
        chunk,
        "theme-01.css",
        "theme-64-bg.webp",
        "licenses.txt",
      ]) {
        yield* fs.remove(`../../apps/web/dist/${file}`);
        yield* rejectSite;
        yield* fs.writeFileString(`../../apps/web/dist/${file}`, file);
      }

      // A partial build must fail even when another source has a matching output.
      yield* fs.writeFileString("../core/src/client.tsx.ts", "export {}");
      expect((yield* Effect.flip(buildRevision)).message).toContain(
        "Incomplete core build"
      );
      yield* fs.writeFileString("../core/dist/client.tsx.js", "export {}");
      yield* buildRevision;
      yield* fs.remove("../core/src/client.tsx.ts");
      yield* fs.remove("../core/dist/client.tsx.js");

      // Both a missing module and a declaration-only source tree are invalid.
      for (const file of [
        "../core/dist/protocol/wire.js",
        "../core/src/protocol/wire.ts",
      ]) {
        yield* fs.remove(file);
        const error = yield* Effect.flip(buildRevision);
        expect(error).toBeInstanceOf(VerificationError);
        expect(error.message).toBe(
          "Incomplete core build in packages/core/dist."
        );
        yield* fs.writeFileString(file, "export {}");
      }
    }).pipe(Effect.provide(revisionServices))
);
