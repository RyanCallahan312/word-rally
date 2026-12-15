import * as Rivet from "@alchemy.run/rivet";
import * as RivetCloud from "@alchemy.run/rivet/Cloud";
import { Config, Effect, Layer, Option, Redacted, Schema } from "effect";

import type { Target } from "#deployment/target";
import { ClusterError, RivetClusters } from "#rivet/clusters";
import { clusterProvider, FreeCluster } from "#rivet/free-cluster";

export const rivet = clusterProvider.pipe(
  Layer.provideMerge(Rivet.providers())
);

class ClusterConfigurationError extends Schema.TaggedError<
  ClusterConfigurationError,
  { readonly brand: unique symbol }
>()("ClusterConfigurationError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Redacted(Schema.Unknown)),
}) {}

const credentials = Config.all({
  selected: Config.option(Config.String("RIVET_CLOUD_CLUSTER")),
  admin: Config.option(
    Config.schema(
      Schema.Redacted(Schema.NonEmptyString),
      "RIVET_ENGINE_ADMIN_TOKEN"
    )
  ),
});

// Safety: Dropping StageCluster when credentials change would schedule its deletion.
const resolveCluster = Effect.fn("Rivet.resolveCluster")(
  function* resolveCluster(
    target: Target,
    getCluster: typeof RivetCloud.getCluster
  ) {
    const { selected, admin } = yield* credentials;

    if (
      (Option.isSome(selected) && selected.value !== target.cluster) ||
      (Option.isSome(admin) && Option.isNone(selected))
    ) {
      return yield* new ClusterConfigurationError({
        message: `RIVET_CLOUD_CLUSTER must be ${target.cluster} for ${target.stage}.`,
      });
    }

    const managed = target.isProduction
      ? target.cluster
      : (yield* FreeCluster("StageCluster", {
          stage: target.stage,
          cluster: target.cluster,
        })).cluster;

    if (Option.isNone(admin)) {
      const cloud = yield* RivetCloud.Cluster("Rivet", { cluster: managed });

      return {
        endpoint: cloud.endpoint,
        token: cloud.adminToken,
        rivetCloudCluster: cloud.name,
      };
    }

    const token = yield* Config.schema(
      Schema.Redacted(Schema.NonEmptyString),
      "RIVET_CLOUD_TOKEN"
    );

    const info = yield* getCluster({ token }, target.cluster).pipe(
      Effect.mapError(
        (cause) =>
          new ClusterConfigurationError({
            cause: Redacted.make(cause),
            message: `Could not resolve Rivet cluster ${target.cluster} with RIVET_CLOUD_TOKEN.`,
          })
      )
    );

    if (info.cluster !== target.cluster || !info.domain) {
      return yield* new ClusterConfigurationError({
        message: `Rivet did not confirm the endpoint for ${target.cluster}.`,
      });
    }

    return {
      endpoint: `https://${info.domain}`,
      token: admin.value,
      rivetCloudCluster: managed,
    };
  }
);

export const controlPlane = (
  target: Target,
  getCluster: typeof RivetCloud.getCluster
) =>
  Layer.unwrap(
    Effect.gen(function* connectCluster() {
      const cluster = yield* resolveCluster(target, getCluster);

      const space = yield* Rivet.Namespace("RivetNamespace", {
        endpoint: cluster.endpoint,
        token: cluster.token,
      });

      return Layer.succeed(Rivet.Cluster, {
        ...cluster,
        namespace: space.name,
      });
    })
  );

export const checkCluster = Effect.fn("Rivet.checkCluster")(
  function* checkCluster(target: Target) {
    const credentialsService = yield* Effect.serviceOption(
      RivetCloud.Credentials
    ).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.mapError(ClusterError.wrap("Rivet provider unavailable"))
    );

    const auth = yield* credentialsService.pipe(
      Effect.mapError(ClusterError.wrap("Missing Rivet credentials"))
    );

    const clusters = yield* RivetClusters;
    yield* clusters.checkPrice(auth);

    const existing = yield* RivetCloud.getCluster(auth, target.cluster).pipe(
      Effect.catchTag("RivetCloud.NotFound", () => Effect.undefined),
      Effect.mapError(ClusterError.wrap("Cannot verify Rivet cluster"))
    );

    if (existing) {
      yield* clusters.verify(auth, target.cluster);
    } else if (target.isProduction) {
      return yield* new ClusterError({
        message: "Retained production cluster is missing",
      });
    }
  },
  Effect.provide(RivetClusters.layer),
  Effect.timeout("45 seconds")
);
