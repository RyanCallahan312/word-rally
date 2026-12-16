import { CloudflareEnvironment } from "@alchemy.run/cloudflare";
import * as RivetCloud from "@alchemy.run/rivet/Cloud";
import { it } from "@effect/vitest";
import { memoryFileSystemLayer } from "@word-rally/test-support/memory-fs";
import * as Alchemist from "alchemy/Alchemist";
import { ProfileStore, ProfileStoreLive } from "alchemy/Auth";
import { Stage } from "alchemy/Stage";
import {
  ConfigProvider,
  Context,
  Effect,
  FileSystem,
  Layer,
  Predicate,
  Redacted,
  Schema,
} from "effect";
import { expect } from "vitest";

import { HostnameError } from "../src/cloudflare/host.ts";
import { deploymentStack } from "../src/deployment/deployment.ts";
import { bundleNode } from "../src/local/local.ts";

const access = {
  WORD_RALLY_ACCESS_EMAIL: "owner@example.com",
  WORD_RALLY_ACCESS_IDP_ID: "c9fc2445-7c84-43ba-a233-bbd8bc361562",
};

const explicitCredentials = {
  ...access,
  RIVET_CLOUD_CLUSTER: "word-rally-staging",
  RIVET_CLOUD_TOKEN: "cloud",
  RIVET_ENGINE_ADMIN_TOKEN: "engine",
};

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

      const { services } = yield* deploymentStack(
        RivetCloud.getCluster,
        () => Effect.undefined
      );

      const credentials = yield* Context.get(services, CloudflareEnvironment);

      expect(credentials.accountId).toBe(accountId);
      expect((yield* profiles.current).name).toBe("shared");
    }).pipe(
      Effect.provideService(Stage, "staging"),
      // Do not reuse the disk-backed ProfileStoreLive memoized by Alchemist.layer().
      Effect.provide(
        ProfileStoreLive.pipe(Layer.provide(memoryFileSystemLayer), Layer.fresh)
      ),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ ...access, ALCHEMY_PROFILE: "shared" })
      ),
      Effect.provide(Alchemist.layer())
    )
);

it.live(
  "bundles GameRoom into the Rivet Cloud runner without credentials",
  () =>
    Effect.gen(function* checkRunner() {
      const compiled = yield* deploymentStack(
        RivetCloud.getCluster,
        () => Effect.undefined
      );

      const { resources, output } = compiled;
      const fs = yield* FileSystem.FileSystem;

      expect(output).toEqual({
        actor: "GameRoom",
        endpoint: expect.anything(),
        namespace: expect.anything(),
        pool: "game-rooms",
        stage: "production",
        url: "https://wordrally.devryan.io",
      });
      expect(resources["Rivet"]?.Props.cluster).toBe("word-rally");
      expect(resources["StageCluster"]).toBeUndefined();
      expect(resources["Access"]).toBeUndefined();
      expect(resources["Gateway"]?.Props).toMatchObject({
        name: "wordrally-production",
        domain: "wordrally.devryan.io",
        workersDev: false,
        env: { TRANSPORT: "direct" },
      });
      expect(resources["GameRoomsNodes"]?.Props).toMatchObject({
        machineType: "e2-small",
        nodeCount: 1,
      });

      const worker = yield* Schema.decodeUnknownEffect(Schema.NonEmptyString)(
        resources["Gateway"]?.Props.main
      );

      expect(yield* fs.exists(worker)).toBe(true);

      expect(resources["Rivet"]?.Type).toBe("RivetCloud.Cluster");
      expect(resources["RivetNamespace"]?.Type).toBe("Rivet.Namespace");
      expect(resources["GameRoom"]?.Type).toBe("Rivet.DurableObject");
      expect(resources["GameRooms"]?.Type).toBe("Rivet.Pool");

      const runner = resources["GameRoomsNodes"];

      expect(runner?.Type).toBe("RivetCloud.RunnerPool");

      const entry = yield* bundleNode(compiled);

      const bundle = yield* fs.readFileString(entry);

      expect(bundle).toContain("GameRoom");
      expect(bundle).toContain("roomCode");
      expect(bundle).not.toContain("RIVET_ENGINE_ADMIN_TOKEN");
    }).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({})
      ),
      Effect.provideService(Stage, "production"),
      Effect.provide(Alchemist.layer())
    )
);

it.effect(
  "rejects missing or multi-address Access configuration before publication",
  () =>
    Effect.gen(function* failClosed() {
      for (const config of [
        {},
        {
          ...access,
          WORD_RALLY_ACCESS_EMAIL: "one@example.com,two@example.com",
        },
        { ...access, WORD_RALLY_ACCESS_IDP_ID: "invalid" },
        { ...access, WORD_RALLY_ACCESS_EMAIL: "*@example.com" },
      ]) {
        const failure = yield* deploymentStack(
          RivetCloud.getCluster,
          () => Effect.undefined
        ).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown(config)
          ),
          Effect.flip
        );

        expect(Predicate.isTagged(failure, "ConfigError")).toBe(true);
        expect(failure.message).toContain("WORD_RALLY_ACCESS_");
      }
    }).pipe(
      Effect.provideService(Stage, "staging"),
      Effect.provide(Alchemist.layer())
    )
);

it.effect("compiles the preview without zone, route or sibling resources", () =>
  Effect.gen(function* checkPreview() {
    const { resources, output } = yield* deploymentStack(
      RivetCloud.getCluster,
      () => Effect.undefined
    );

    expect(Object.keys(resources).toSorted()).toEqual([
      "Access",
      "GameRoom",
      "GameRooms",
      "GameRoomsNodes",
      "Gateway",
      "Rivet",
      "RivetNamespace",
      "StageCluster",
    ]);
    expect(resources["Gateway"]?.Props).toMatchObject({
      name: "wordrally-preview-room-list",
      workersDev: false,
      env: { TRANSPORT: "relay" },
    });
    expect(output.url).toBe("https://room-list-preview-wordrally.devryan.io");
    expect(resources["Access"]?.Props).toMatchObject({
      type: "self_hosted",
      domain: "room-list-preview-wordrally.devryan.io",
      allowedIdps: [access.WORD_RALLY_ACCESS_IDP_ID],
      policies: [
        {
          decision: "allow",
          include: [{ email: access.WORD_RALLY_ACCESS_EMAIL }],
        },
      ],
    });
    expect(JSON.stringify(resources["Gateway"]?.Props.env)).not.toContain(
      access.WORD_RALLY_ACCESS_EMAIL
    );
    expect(resources["StageCluster"]?.Props.stage).toBe("preview-room-list");
    expect(resources["GameRoomsNodes"]?.Props).toMatchObject({
      machineType: "e2-small",
      nodeCount: 1,
    });
  }).pipe(
    Effect.provideService(Stage, "preview-room-list"),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(access)
    ),
    Effect.provide(Alchemist.layer())
  )
);

it.effect(
  "uses an explicit engine token without binding Cloud credentials to GameRoom",
  () => {
    const fixture = deploymentStack(
      (auth, cluster) => {
        expect(Redacted.value(auth.token)).toBe("cloud");

        return Effect.succeed({
          cluster,
          slug: "fixture",
          domain: "fixture.invalid",
          status: { state: "ready" },
        });
      },
      () => Effect.undefined
    );

    return Effect.gen(function* checkExplicitToken() {
      const { resources, output } = yield* fixture;

      expect(output.endpoint).toBe("https://fixture.invalid");
      expect(resources["Access"]?.Props.domain).toBe(
        "staging-wordrally.devryan.io"
      );
      expect(resources["Gateway"]?.Props).toMatchObject({
        name: "wordrally-staging",
        workersDev: false,
        env: { TRANSPORT: "relay" },
      });
      expect(resources["Access"]?.Props).toMatchObject({
        type: "self_hosted",
        appLauncherVisible: false,
        allowedIdps: [access.WORD_RALLY_ACCESS_IDP_ID],
      });
      expect(resources["Access"]?.Props.policies).toEqual([
        {
          name: "Word Rally owner",
          decision: "allow",
          include: [{ email: access.WORD_RALLY_ACCESS_EMAIL }],
        },
      ]);
      expect(resources["GameRoomsNodes"]?.Props).toMatchObject({
        machineType: "e2-small",
        nodeCount: 1,
      });
      expect(resources["StageCluster"]?.Props.cluster).toBe(
        "word-rally-staging"
      );
      expect(resources["GameRoom"]?.Props.env).toEqual({});
      expect(Redacted.value(resources["RivetNamespace"]?.Props.token)).toBe(
        "engine"
      );
    }).pipe(
      Effect.provideService(Stage, "staging"),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord(explicitCredentials)
      ),
      Effect.provide(Alchemist.layer())
    );
  }
);

it.effect(
  "refuses a conflicting hostname before resolving engine credentials",
  () =>
    Effect.gen(function* rejectConflict() {
      const lookups: string[] = [];

      const failure = yield* deploymentStack(
        (_auth, cluster) => {
          lookups.push(cluster);

          return Effect.succeed({
            cluster,
            slug: "unexpected",
            domain: "unexpected.invalid",
            status: { state: "ready" },
          });
        },
        () =>
          Effect.fail(new HostnameError({ message: "Domain already in use" }))
      ).pipe(Effect.flip);

      expect(lookups).toEqual([]);
      expect(Predicate.isTagged(failure, "ConfigError")).toBe(true);
      expect(failure.message).toContain("Domain already in use");
    }).pipe(
      Effect.provideService(Stage, "staging"),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(explicitCredentials)
      ),
      Effect.provide(Alchemist.layer())
    )
);

it.effect("never binds an engine token to the wrong cluster", () =>
  Effect.gen(function* rejectMismatch() {
    const lookups: string[] = [];

    const fixture = deploymentStack(
      (_auth, cluster) => {
        lookups.push(cluster);

        return Effect.succeed({
          cluster: "word-rally",
          slug: "another",
          domain: "other.invalid",
          status: { state: "ready" },
        });
      },
      () => Effect.undefined
    );

    for (const settings of [
      { ...explicitCredentials, RIVET_CLOUD_CLUSTER: "word-rally" },
      {
        ...access,
        RIVET_ENGINE_ADMIN_TOKEN: "engine",
        RIVET_CLOUD_TOKEN: "cloud",
      },
      explicitCredentials,
    ]) {
      const failure = yield* fixture.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown(settings)
        ),
        Effect.flip
      );

      expect(Predicate.isTagged(failure, "ConfigError")).toBe(true);
      expect(failure.message).toContain("word-rally-staging");
      expect(failure.message).not.toContain("other.invalid");
    }

    expect(lookups).toEqual(["word-rally-staging"]);
  }).pipe(
    Effect.provideService(Stage, "staging"),
    Effect.provide(Alchemist.layer())
  )
);
