import * as Cloud from "@alchemy.run/rivet/Cloud";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect, Layer, Schedule, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

import { targetFor } from "../deployment/target.ts";
import type { Owner } from "./clusters.ts";
import {
  ClusterError,
  Identity,
  RivetClusters,
  verifyOwner,
} from "./clusters.ts";

type ManagedCluster = Resource<
  "WordRally.FreeCluster",
  typeof Owner.Type,
  typeof Identity.Type
>;

export const FreeCluster = Resource<ManagedCluster>("WordRally.FreeCluster");

const isPending = Schema.is(Schema.Literals(["provisioning", "updating"]));
const isReady = Schema.is(Schema.Literal("ready"));

const observe = (auth: Cloud.CloudAuth, name: string) =>
  Cloud.getCluster(auth, name).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.filterOrFail(
      (info) => info.cluster === name && info.slug.length > 0,
      () => new ClusterError({ message: "Invalid Rivet cluster identity" })
    ),
    Effect.catchTag("RivetCloud.NotFound", () => Effect.undefined),
    Effect.mapError(
      ClusterError.wrap(`Could not inspect Rivet cluster ${name}`)
    ),
    Effect.timeout("30 seconds")
  );

// Why: The built-in Cluster resource only looks up existing clusters.
export const clusterProvider = Provider.effect(
  FreeCluster,
  Effect.gen(function* makeClusterProvider() {
    const credentials = yield* Cloud.Credentials;

    const clusters = yield* RivetClusters;

    return {
      read: Effect.fn("FreeCluster.read")(function* read({ olds, output }) {
        const live = yield* observe(yield* credentials, olds.cluster);

        if (!live) {
          return;
        }

        return yield* verifyOwner(olds, live.slug, output);
      }),
      reconcile: Effect.fn("FreeCluster.reconcile")(function* reconcile({
        news,
        output,
        session,
      }) {
        const target = yield* targetFor(news.stage);

        if (target.isProduction || news.cluster !== target.cluster) {
          return yield* new ClusterError({
            message:
              "Only a dedicated staging or preview cluster can be created.",
          });
        }

        const auth = yield* credentials;
        const live = yield* observe(auth, news.cluster);

        if (live) {
          yield* verifyOwner(news, live.slug, output);
        } else {
          yield* session.note(
            `Creating free cluster ${news.cluster} in AWS Ohio`
          );
          yield* clusters.provision(auth, news.cluster);
        }

        const ready = yield* observe(auth, news.cluster).pipe(
          Effect.repeat({
            while: (info) => !info || isPending(info.status.state),
            schedule: Schedule.spaced("5 seconds"),
          }),
          Effect.timeout("10 minutes")
        );

        if (!ready || !isReady(ready.status.state)) {
          return yield* new ClusterError({
            message: `Rivet cluster ${news.cluster} did not become ready`,
          });
        }

        yield* clusters.verify(auth, news.cluster);

        return live
          ? yield* verifyOwner(news, ready.slug, output)
          : Identity.make({ ...news, slug: ready.slug });
      }),
      delete: Effect.fn("FreeCluster.delete")(function* remove({ output }) {
        if (!output.stage.startsWith("preview-")) {
          return;
        }

        const auth = yield* credentials;
        const live = yield* observe(auth, output.cluster);

        if (live) {
          const owner = yield* verifyOwner(output, live.slug, output);

          yield* clusters.removePreview(auth, owner);
        }
      }),
    };
  })
).pipe(Layer.provide(RivetClusters.layer));
