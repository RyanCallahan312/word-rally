import * as Cloud from "@alchemy.run/rivet/Cloud";
import { Stack } from "alchemy";
import { Action } from "alchemy/Action";
import { browserLogin } from "alchemy/Interaction";
import { localState } from "alchemy/State";
import { Effect, Layer, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";

import type { ClusterTarget } from "#rivet/clusters";
import { ClusterError, production, RivetClusters } from "#rivet/clusters";

const login = Effect.gen(function* loginToRivet() {
  const device = yield* Cloud.startDeviceSignIn;

  return yield* browserLogin({
    provider: "Rivet Cloud",
    url: device.verification_uri_complete ?? device.verification_uri,
    code: device.user_code,
    waitFor: Cloud.awaitDeviceSignIn(device),
  });
});

// Why: The first cluster must exist before Alchemy can save a Rivet profile.
const bootstrap = Action(
  "CreateRivetCluster",
  ({ cluster }: typeof ClusterTarget.Type) =>
    Effect.gen(function* bootstrapCluster() {
      const clusters = yield* RivetClusters;

      const session = yield* Effect.acquireRelease(
        login,
        ({ refresh_token }) =>
          Cloud.endDeviceSession(Redacted.make(refresh_token)),
        { interruptible: true }
      );

      const auth = { token: Redacted.make(session.access_token) };
      const organizations = yield* Cloud.listOrganizations(auth);

      if (organizations.length !== 1) {
        return yield* new ClusterError({
          message: "Expected one Rivet organization",
        });
      }

      return yield* clusters.provision(auth, cluster);
    }).pipe(
      Effect.scoped,
      Effect.provide(RivetClusters.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" })
    )
);

export default Stack(
  "word-rally-bootstrap",
  { providers: Layer.empty, state: localState() },
  bootstrap(production)
);
