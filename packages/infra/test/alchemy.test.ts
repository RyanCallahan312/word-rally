import assert from "node:assert/strict";

import { CloudflareEnvironment } from "@alchemy.run/cloudflare";
import { it } from "@effect/vitest";
import { memoryFileSystemLayer } from "@word-rally/test-support/memory-fs";
import * as Alchemist from "alchemy/Alchemist";
import { ProfileStore, ProfileStoreLive } from "alchemy/Auth";
import { Stage } from "alchemy/Stage";
import {
  ConfigProvider,
  Context,
  Effect,
  Layer,
  Predicate,
  Schema,
} from "effect";
import { expect } from "vitest";

import { HostnameError } from "../src/cloudflare/host.ts";
import { deploymentStack } from "../src/deployment/deployment.ts";
import type { Target } from "../src/deployment/target.ts";

// Keep stack compilation and profile lookups inside the test cache. The
// test ConfigProvider overrides the process environment, so ALCHEMY_DIR must
// be explicit or Alchemy falls back to the repository's .alchemy directory.
const alchemyDir = ".cache/alchemy-test/offline-stack";

const config = (values: { readonly ALCHEMY_PROFILE?: string } = {}) =>
  ConfigProvider.fromUnknown({ ...values, ALCHEMY_DIR: alchemyDir });

it.effect(
  "uses the dedicated Word Rally Cloudflare login without changing the caller's profile",
  () =>
    Effect.gen(function* checkCloudflareProfile() {
      const profiles = yield* ProfileStore;
      const accountId = "a".repeat(32);
      yield* profiles.createProfile("word-rally");
      yield* profiles.setProviderConfig("word-rally", "Cloudflare", {
        method: "stored",
        credentialType: "apiToken",
        apiToken: "fixture",
        accountId,
      });

      const { services } = yield* deploymentStack(() => Effect.undefined);

      const credentials = yield* Context.get(services, CloudflareEnvironment);

      expect(credentials.accountId).toBe(accountId);
      expect((yield* profiles.current).name).toBe("shared");
    }).pipe(
      Effect.provideService(Stage, "production"),
      // Cloudflare builds ProfileStoreLive again inside its providers. Both
      // instances must see the same in-memory files, even in an empty cache.
      Effect.provide(
        ProfileStoreLive.pipe(Layer.provideMerge(memoryFileSystemLayer)),
        { local: true }
      ),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        config({ ALCHEMY_PROFILE: "shared" })
      ),
      Effect.provide(Alchemist.layer())
    )
);

it.effect(
  "compiles the production Gateway and SQLite GameRoom binding offline",
  () =>
    Effect.gen(function* checkStack() {
      const { resources, bindings, output } = yield* deploymentStack(
        () => Effect.undefined
      );

      expect(output).toEqual({
        stage: "production",
        url: "https://wordrally.devryan.io",
        worker: "wordrally-production",
        room: "GameRoom",
      });

      expect(Object.keys(resources)).toEqual(["Gateway"]);
      expect(resources["Gateway"]?.Type).toBe("Cloudflare.Worker");
      expect(resources["Gateway"]?.Props).toMatchObject({
        name: "wordrally-production",
        domain: "wordrally.devryan.io",
        workersDev: false,
        env: {},
        compatibility: { date: "2025-09-02", flags: ["nodejs_compat"] },
        assets: {
          directory: "../../apps/web/dist",
          runWorkerFirst: ["/api/*", "/health"],
        },
      });

      // _headers is served independently of the worker. A missing rule can
      // strand clients on an old shell or give a mutable bundle a year-long TTL.
      const gatewayProps = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          assets: Schema.Struct({ headers: Schema.Unknown }),
          exports: Schema.Struct({
            GameRoom: Schema.Unknown,
            default: Schema.Struct({ fetch: Schema.Unknown }),
          }),
        })
      )(resources["Gateway"]?.Props);

      const { headers } = gatewayProps.assets;
      assert.ok(Predicate.isString(headers));

      const policies = new Map(
        headers
          .trim()
          .split(/\r?\n\r?\n/u)
          .map((block) => {
            const [path, policy] = block.split(/\r?\n/u);

            return [path, policy?.trim()];
          })
      );

      for (const path of ["/", "/index.html"]) {
        expect(policies.get(path), path).toBe(
          "Cache-Control: public, max-age=0, must-revalidate"
        );
      }

      for (const path of [
        "/chunk-*",
        "/nunito-latin-wght-normal.woff2",
        "/lilita-one-latin-400-normal.woff2",
      ]) {
        expect(policies.get(path), path).toBe(
          "Cache-Control: public, max-age=31536000, immutable"
        );
      }

      for (const path of [
        "/app.js",
        "/app.css",
        "/theme-*",
        "/themes.webp",
        "/sculpture.js",
        "/favicon.svg",
        "/speedway.svg",
        "/word-rally.svg",
      ]) {
        expect(policies.get(path), path).toBe(
          "Cache-Control: public, max-age=300, stale-while-revalidate=86400"
        );
      }

      expect(gatewayProps.exports.GameRoom).toMatchObject({
        kind: "durableObject",
      });
      expect(Predicate.isFunction(gatewayProps.exports.default.fetch)).toBe(
        true
      );

      // The host Worker binds its own GameRoom class without a scriptName.
      // Alchemy provisions hosted Durable Object classes as SQLite by default,
      // so the binding must remain a local durable_object_namespace, not a
      // legacy KV namespace or a binding to another Worker's class.
      expect(bindings["Gateway"]).toEqual([
        {
          sid: "GameRoom",
          data: {
            bindings: [
              {
                type: "durable_object_namespace",
                name: "GameRoom",
                className: "GameRoom",
              },
            ],
          },
        },
      ]);
    }).pipe(
      Effect.provideService(Stage, "production"),
      Effect.provideService(ConfigProvider.ConfigProvider, config()),
      Effect.provide(Alchemist.layer())
    )
);

it.effect("rejects retired stages before checking cloud resources", () =>
  Effect.gen(function* retired() {
    for (const stage of [
      "staging",
      "preview",
      "preview-room-list",
      "preview-",
      "Production",
    ]) {
      const checked: Target[] = [];

      const failure = yield* deploymentStack((target) => {
        checked.push(target);

        return Effect.fail(
          new HostnameError({ message: "unexpected preflight" })
        );
      }).pipe(Effect.provideService(Stage, stage), Effect.flip);

      expect(checked).toEqual([]);
      expect(Predicate.isTagged(failure, "ConfigError")).toBe(true);
      expect(failure.message).toContain("Only the production cloud stage");
      expect(failure.message).not.toContain("unexpected preflight");
    }
  }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, config()),
    Effect.provide(Alchemist.layer())
  )
);

it.effect("refuses a conflicting hostname before compiling the Gateway", () =>
  Effect.gen(function* conflict() {
    const checked: Target[] = [];

    const failure = yield* deploymentStack((target) => {
      checked.push(target);

      return Effect.fail(
        new HostnameError({ message: "Domain already in use" })
      );
    }).pipe(Effect.flip);

    expect(checked).toHaveLength(1);
    const [target] = checked;
    expect(target?.stage).toBe("production");
    expect(target?.hostname).toBe("wordrally.devryan.io");
    expect(target?.worker).toBe("wordrally-production");
    expect(target?.url).toBe("https://wordrally.devryan.io");

    expect(Predicate.isTagged(failure, "ConfigError")).toBe(true);
    expect(failure.message).toContain("Domain already in use");
  }).pipe(
    Effect.provideService(Stage, "production"),
    Effect.provideService(ConfigProvider.ConfigProvider, config()),
    Effect.provide(Alchemist.layer())
  )
);
