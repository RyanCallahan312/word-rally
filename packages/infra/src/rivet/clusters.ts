import * as Cloud from "@alchemy.run/rivet/Cloud";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import { targetFor } from "#deployment/target";

// Safety: Persist only cluster metadata. Cloud responses may contain an admin token.
export const ClusterTarget = Schema.Struct({
  cluster: Schema.NonEmptyString,
  cloud: Schema.Literal("aws"),
  region: Schema.Literal("us-east-2"),
  plan: Schema.Literal("free"),
});

export const production = ClusterTarget.make({
  cluster: "word-rally",
  cloud: "aws",
  region: "us-east-2",
  plan: "free",
});

export const Owner = Schema.Struct({
  stage: Schema.NonEmptyString,
  cluster: Schema.NonEmptyString,
});

export const Identity = Schema.Struct({
  ...Owner.fields,
  slug: Schema.NonEmptyString,
});

// Invariant: Deletion requires a live observation matching the stored stage and slug.
const VerifiedOwner = Identity.pipe(Schema.brand("VerifiedRivetOwner"));

const PriceList = Schema.Struct({
  plans: Schema.Array(
    Schema.Struct({
      plan: Schema.String,
      monthly_cents: Schema.Finite,
      runners: Schema.Struct({
        billed: Schema.Boolean,
        max_nodes: Schema.Finite,
        machine_types: Schema.Array(Schema.String),
      }),
      prices: Schema.Struct({
        aws: Schema.Struct({ "us-east-2": Schema.Finite }),
      }),
    })
  ),
});

export class ClusterError extends Schema.TaggedError<
  ClusterError,
  { readonly brand: unique symbol }
>()("ClusterError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Redacted(Schema.Unknown)),
}) {
  // Safety: Rivet errors and schema failures may include the complete response.
  static wrap(message: string) {
    return (cause: unknown) =>
      new ClusterError({ message, cause: Redacted.make(cause) });
  }
}

const isDelete = Schema.is(Schema.Literal("DELETE"));

const failure = (message: string) => new ClusterError({ message });

const allowsFreeRunner = ({ plans }: typeof PriceList.Type) => {
  const free = plans.filter((item) => item.plan === production.plan);
  const [item] = free;

  return (
    free.length === 1 &&
    item &&
    item.prices[production.cloud][production.region] === 0 &&
    item.monthly_cents === 0 &&
    !item.runners.billed &&
    item.runners.max_nodes >= 1 &&
    item.runners.machine_types.includes("e2-small")
  );
};

export const verifyOwner = Effect.fn("Rivet.verifyOwner")(function* verify(
  owner: typeof Owner.Type,
  slug: string,
  previous?: typeof Identity.Type
) {
  const target = yield* targetFor(owner.stage);

  if (
    target.isProduction ||
    owner.cluster !== target.cluster ||
    !previous ||
    previous.slug !== slug ||
    previous.cluster !== owner.cluster ||
    previous.stage !== owner.stage
  ) {
    return yield* failure(
      `Refusing to manage an unowned Rivet cluster: ${owner.cluster}`
    );
  }

  return VerifiedOwner.make(previous);
});

const clusterPath = (name: string) =>
  `/v2/clusters/${encodeURIComponent(name)}`;

const make = Effect.gen(function* makeRivetClusters() {
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl(Cloud.CLOUD_API_URL)),
    HttpClient.withScope
  );

  const send = <A>(
    auth: Cloud.CloudAuth,
    request: HttpClientRequest.HttpClientRequest,
    consume: (
      response: HttpClientResponse.HttpClientResponse
    ) => Effect.Effect<A, ClusterError>
  ) => {
    const { method } = request;
    const signed = HttpClientRequest.bearerToken(request, auth.token);

    const authorized = auth.organization
      ? HttpClientRequest.setHeader(
          signed,
          Cloud.ORGANIZATION_HEADER,
          auth.organization
        )
      : signed;

    return client.execute(authorized).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.mapError(ClusterError.wrap(`Rivet ${method} request failed`)),
      Effect.flatMap((response) => {
        const { status } = response;

        return (status >= 200 && status < 300) ||
          (isDelete(method) && status === 404)
          ? consume(response)
          : Effect.fail(failure(`Rivet ${method} returned HTTP ${status}`));
      }),
      Effect.scoped,
      Effect.timeout("30 seconds")
    );
  };

  const readJson = <A>(
    auth: Cloud.CloudAuth,
    request: HttpClientRequest.HttpClientRequest,
    schema: Schema.ConstraintDecoder<A>,
    invalid: string
  ) =>
    send(auth, request, (response) =>
      HttpClientResponse.schemaBodyJson(schema)(response).pipe(
        Effect.mapError(ClusterError.wrap(invalid))
      )
    );

  const checkPrice = Effect.fn("RivetClusters.checkPrice")(function* checkPrice(
    auth: Cloud.CloudAuth
  ) {
    const prices = yield* readJson(
      auth,
      HttpClientRequest.get("/v2/plans"),
      PriceList,
      "Invalid Rivet pricing response"
    );

    if (!allowsFreeRunner(prices)) {
      return yield* failure("No free Rivet plan in AWS Ohio");
    }
  });

  const verify = Effect.fn("RivetClusters.verify")(function* verify(
    auth: Cloud.CloudAuth,
    cluster: string
  ) {
    yield* readJson(
      auth,
      HttpClientRequest.get(clusterPath(cluster)),
      Schema.Struct({
        cluster: Schema.Literal(cluster),
        plan: ClusterTarget.fields.plan,
      }),
      "Rivet did not confirm Free"
    );
    yield* readJson(
      auth,
      HttpClientRequest.get(`${clusterPath(cluster)}/regions`),
      Schema.Struct({
        items: Schema.Tuple([
          Schema.Struct({
            cluster: Schema.Literal(cluster),
            cloud: ClusterTarget.fields.cloud,
            region: ClusterTarget.fields.region,
          }),
        ]),
      }),
      "Expected a single AWS Ohio region"
    );

    const pool = yield* Cloud.getRunnerPool(
      auth,
      cluster,
      production.region,
      "default"
    ).pipe(
      Effect.catchTag("RivetCloud.NotFound", () => Effect.undefined),
      Effect.mapError(
        ClusterError.wrap("Cannot confirm free runner allocation")
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeout("30 seconds")
    );

    if (
      pool &&
      (!Schema.is(Schema.Literal("default"))(pool.pool) ||
        pool.region !== production.region ||
        pool.node_count !== 1 ||
        !Schema.is(Schema.Literal("e2-small"))(pool.machine_type))
    ) {
      return yield* failure(
        "Unexpected Rivet runner pool, region, count or machine type"
      );
    }
  });

  const provision = Effect.fn("RivetClusters.provision")(function* provision(
    auth: Cloud.CloudAuth,
    cluster: string
  ) {
    yield* checkPrice(auth);
    const { cloud, region, plan } = production;

    yield* readJson(
      auth,
      HttpClientRequest.put(clusterPath(cluster), {
        urlParams: { cloud, region, plan },
      }),
      Schema.Struct({
        cluster: Schema.Literal(cluster),
        plan: ClusterTarget.fields.plan,
      }),
      "Rivet did not confirm the requested free cluster"
    );

    return ClusterTarget.make({ cluster, cloud, region, plan });
  });

  const removePreview = Effect.fn("RivetClusters.removePreview")(
    function* remove(auth: Cloud.CloudAuth, output: typeof VerifiedOwner.Type) {
      if (!output.stage.startsWith("preview-")) {
        return;
      }

      yield* send(
        auth,
        HttpClientRequest.delete(clusterPath(output.cluster)),
        () => Effect.void
      );
    }
  );

  return { provision, removePreview, checkPrice, verify };
});

export class RivetClusters extends Context.Service<
  RivetClusters,
  Effect.Success<typeof make>
>()("@word-rally/infra/RivetClusters") {
  static readonly make = make;

  static readonly layer = Layer.effect(this, this.make);
}
