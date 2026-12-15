import { BunServices } from "@effect/platform-bun";
import { it, layer } from "@effect/vitest";
import { Theme } from "@word-rally/core/protocol";
import { Deferred, Effect, Fiber, FileSystem, Layer, Redacted } from "effect";
import { Digest } from "effect/crypto";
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
import { CommandError } from "../src/platform/command.ts";
import { DockerUnavailable } from "../src/platform/docker.ts";

const services = Layer.merge(BunServices.layer, Digest.layerWebCrypto);

const unexpectedVerification = () =>
  Effect.fail(new VerificationError({ message: "Unexpected verification" }));

const unexpectedDocker = () =>
  Effect.fail(
    new DockerUnavailable({ cause: Redacted.make("Unexpected docker probe") })
  );

layer(services)((test) => {
  test.effect(
    "rejects invalid release targets before running any command",
    () =>
      Effect.gen(function* rejectInvalid() {
        const commands: string[][] = [];

        for (const args of [
          ["destroy", "production"],
          ["destroy", "staging", "main"],
          ["destroy", "preview"],
          ["destroy", "preview", ""],
          ["deploy", "staging", "main"],
          ["deploy", "preview", "--yes"],
          ["plan", "preview", "rooms", "extra"],
          ["smoke", "prod"],
        ]) {
          expect(
            yield* Effect.flip(
              resolveRelease(args, (command, argv) => {
                commands.push([command, ...argv]);

                return Effect.fail(
                  new CommandError({ command, message: "Unexpected command" })
                );
              })
            )
          ).toBeInstanceOf(ReleaseError);
        }

        expect(commands).toEqual([]);
      })
  );

  test.effect("resolves the current branch only for an implicit preview", () =>
    Effect.gen(function* currentBranch() {
      const commands: string[][] = [];

      const resolve = (args: readonly string[]) =>
        resolveRelease(args, (command, argv) => {
          commands.push([command, ...argv]);

          return Effect.succeed("rooms");
        });

      const prod = yield* resolve(["plan", "production"]);
      expect(prod.target.stage).toBe("production");
      const implicit = yield* resolve(["plan", "preview"]);
      expect(implicit.target.stage).toBe("preview-rooms");
      const explicit = yield* resolve(["destroy", "preview", "other"]);
      expect(explicit.target.stage).toBe("preview-other");
      expect(commands).toEqual([
        ["git", "branch", "--show-current"],
        ["git", "check-ref-format", "--branch", "rooms"],
        ["git", "check-ref-format", "--branch", "other"],
      ]);
    })
  );
});

it.live(
  "uses Git to validate explicit preview branches without changing the checkout",
  () =>
    Effect.gen(function* checkBranch() {
      const release = yield* resolveRelease([
        "plan",
        "preview",
        "feature/room-list",
      ]);

      expect(release.target.stage).toBe(
        "preview-feature-room-list--002ba6a90ad9"
      );

      const invalid = yield* Effect.flip(
        resolveRelease(["destroy", "preview", "../main"])
      );

      expect(invalid).toBeInstanceOf(ReleaseError);
    }).pipe(Effect.provide(services))
);

const buildStep = [["--cwd", "../..", "build"]];

const offline = [
  ["--cwd", "../..", "build", "--force"],
  ["--cwd", "../..", "check"],
  ["local stack"],
  ["--cwd", "../..", "tools/mutation.ts"],
];

const rehearsal = (
  after: (count: number) => Effect.Effect<void, CommandError> = () =>
    Effect.void
) => {
  const calls: string[][] = [];
  const inputs = { source: "head", build: "output" };

  const record = (args: readonly string[]) =>
    Effect.suspend(() => {
      calls.push([...args]);

      return after(calls.length);
    });

  const checks: typeof workspace = {
    source: Effect.sync(() => inputs.source),
    build: Effect.sync(() => inputs.build),
    run: record,
    stack: record(["local stack"]),
  };

  return { calls, checks, inputs };
};

const noDocker = () => Effect.succeed({});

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
        for (const args of [
          ["deploy", "production"],
          ["deploy", "staging"],
          ["deploy", "preview", "rooms"],
        ]) {
          const release = yield* resolveRelease(args, () =>
            Effect.succeed("rooms")
          );

          const { calls, checks } = rehearsal();
          yield* runRelease(release, checks, noDocker);
          expect(calls).toEqual([
            ...buildStep,
            alchemy("plan", release.target.stage),
            alchemy("deploy", release.target.stage),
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

        const failed = yield* Effect.flip(
          runRelease(release, checks, noDocker)
        );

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

        const drift = yield* Effect.flip(runRelease(release, checks, noDocker));

        expect(drift).toBeInstanceOf(VerificationError);
        expect(calls).toEqual(beforePublish);
      }
    })
  );

  test.effect(
    "local verification runs every offline check and rejects input drift between steps",
    () =>
      Effect.gen(function* verifyAll() {
        const { calls, checks } = rehearsal();
        yield* verify(checks);
        expect(calls).toEqual(offline);

        for (const field of ["source", "build"] as const) {
          for (const after of [2, 3, 4]) {
            const state = rehearsal((count) =>
              Effect.sync(() => {
                if (count === after) {
                  state.inputs[field] = "edited";
                }
              })
            );

            const drift = yield* Effect.flip(verify(state.checks));
            expect(drift).toBeInstanceOf(VerificationError);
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
          count === 3
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never)
              )
            : Effect.void
        );

        const fiber = yield* verify(checks).pipe(Effect.forkChild);

        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        expect(calls).toEqual(offline.slice(0, 3));
      })
  );

  test.effect("smoke, plan and preview removal never start a deployment", () =>
    Effect.gen(function* otherActions() {
      const { calls, checks } = rehearsal();

      for (const args of [
        ["plan", "production"],
        ["smoke", "staging"],
        ["destroy", "preview", "rooms"],
      ]) {
        const release = yield* resolveRelease(args, () =>
          Effect.succeed("rooms")
        );

        yield* runRelease(
          release,
          {
            ...checks,
            source: unexpectedVerification(),
            build: unexpectedVerification(),
          },
          unexpectedDocker
        );
      }

      expect(calls).toEqual([
        alchemy("plan", "production"),
        ["smoke", "staging"],
        alchemy("destroy", "preview-rooms"),
      ]);
    })
  );
});

it.live(
  "the published themes include their artwork and keep WebGL out of the main bundle",
  () =>
    Effect.gen(function* themes() {
      const fs = yield* FileSystem.FileSystem;
      const read = (file: string) => fs.readFileString(`../web/dist/${file}`);

      const appJs = yield* read("app.js");
      expect(appJs).not.toContain("THREE.WebGLRenderer");
      expect(appJs.length).toBeLessThan(10_000);
      expect(yield* read("sculpture.js")).toContain("THREE.WebGLRenderer");
      expect(yield* read("licenses.txt")).toContain("Three.js");

      const [, ...numbers] = Theme.literals;

      const entries = yield* fs.readDirectory("../web/dist");

      const chunks = entries.filter((file) =>
        /^chunk-[a-z0-9]{8}\.js$/u.test(file)
      );

      expect(chunks.length).toBeGreaterThan(0);

      const scripts = yield* Effect.forEach(
        ["app.js", "sculpture.js", ...chunks],
        read,
        { concurrency: 8 }
      );

      for (const chunk of chunks) {
        expect(
          scripts.some((code) => code.includes(chunk)),
          chunk
        ).toBe(true);
      }

      const published = entries
        .filter((file) => file.startsWith("theme-") && file.endsWith(".css"))
        .toSorted();

      expect(published).toEqual(numbers.map((id) => `theme-${id}.css`));

      for (const id of numbers) {
        const name = `theme-${id}.css`;
        const css = yield* read(name);

        expect(css, name).not.toMatch(/@import|\/art\/|\/assets\//u);
        expect(/\.prism\s*>\s*i/u.test(css), name).toBe(
          ["22", "26", "27", "41", "49", "61", "62", "65"].includes(id)
        );
      }

      expect(yield* read("theme-01.css")).toContain(
        "data:image/svg+xml;base64,"
      );
      expect(yield* read("theme-01.css")).toContain("--art-0:");
      expect(yield* read("theme-64.css")).toContain("/theme-64-bg.webp");
      expect(yield* read("theme-64.css")).not.toContain(
        "data:image/webp;base64,"
      );

      const indexHtml = yield* read("index.html");
      expect(indexHtml).toContain('<main class="home">');
    }).pipe(Effect.provide(services))
);

it.live(
  "release fingerprints bind the actual checkout, core modules and complete web assets",
  () =>
    Effect.gen(function* bind() {
      const fs = yield* FileSystem.FileSystem;
      const source = yield* sourceRevision;
      const output = yield* buildRevision;

      const changedFile = (suffix: string) =>
        FileSystem.make({
          ...fs,
          readFile: (path) =>
            path.endsWith(suffix)
              ? Effect.succeed(new Uint8Array([0, 1, 128, 255]))
              : fs.readFile(path),
        });

      expect(source).toMatch(/^[a-f0-9]{64}$/u);
      expect(output).toMatch(/^[a-f0-9]{64}$/u);

      const edited = yield* sourceRevision.pipe(
        Effect.provideService(FileSystem.FileSystem, changedFile("bun.lock"))
      );

      expect(edited).not.toBe(source);

      for (const file of [
        "app.js",
        "wire.js",
        "themes.webp",
        "sculpture.js",
        "theme-40.css",
      ]) {
        const changed = yield* buildRevision.pipe(
          Effect.provideService(FileSystem.FileSystem, changedFile(file))
        );

        expect(changed).not.toBe(output);
      }

      for (const directory of ["../web/dist", "../core/dist"]) {
        const incomplete = FileSystem.make({
          ...fs,
          readDirectory: (path, options) =>
            path === directory
              ? Effect.succeed([])
              : fs.readDirectory(path, options),
        });

        const error = yield* buildRevision.pipe(
          Effect.provideService(FileSystem.FileSystem, incomplete),
          Effect.flip
        );

        expect(error).toBeInstanceOf(VerificationError);
      }
    }).pipe(Effect.provide(services))
);
