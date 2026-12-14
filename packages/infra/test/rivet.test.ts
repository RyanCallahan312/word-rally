import { it } from "@effect/vitest";
import {
  Cause,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Schema,
  Struct,
} from "effect";
import { Digest } from "effect/crypto";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { previewStage, targetFor } from "../src/deployment/target.ts";
import {
  ClusterError,
  Identity,
  production,
  RivetClusters,
  verifyOwner,
} from "../src/rivet/clusters.ts";
import { httpFixture } from "./support/http-fixture.ts";

const auth = { token: Redacted.make("fixture"), organization: "test-org" };

const transport = (send: (request: Request) => Response) =>
  RivetClusters.layer.pipe(Layer.provideMerge(httpFixture(send)));

const provision = (cluster = production.cluster) =>
  RivetClusters.use((clusters) => clusters.provision(auth, cluster));

const freePlan = (cost: number, billed = false) => ({
  plan: "free",
  monthly_cents: 0,
  runners: { billed, max_nodes: 1, machine_types: ["e2-small"] },
  prices: { aws: { "us-east-2": cost } },
});

const prices = (cost: number, billed = false) =>
  Response.json({ plans: [freePlan(cost, billed)] });

it.effect(
  "a transport failure names the failed operation and keeps its cause private",
  () =>
    Effect.gen(function* transportFailures() {
      for (const failed of ["GET", "PUT"]) {
        const methods: string[] = [];

        const client = HttpClient.make((request) => {
          methods.push(request.method);

          if (request.method !== failed) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, prices(0))
            );
          }

          const reason = new HttpClientError.TransportError({
            request,
            cause: new Error("private transport detail"),
          });

          return Effect.fail(new HttpClientError.HttpClientError({ reason }));
        });

        const error = yield* provision().pipe(
          Effect.provide(RivetClusters.layer),
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.catchTag("ClusterError", Effect.succeed)
        );

        expect(error).toBeInstanceOf(ClusterError);
        expect(error).toMatchObject({
          message: `Rivet ${failed} request failed`,
        });
        expect(JSON.stringify(error)).not.toContain("private transport detail");
        expect(JSON.stringify(error)).not.toContain("Bearer fixture");
        expect(methods).toEqual(failed === "GET" ? ["GET"] : ["GET", "PUT"]);
      }
    })
);

it.effect("partial pricing responses cannot authorize a cluster write", () =>
  Effect.gen(function* corruptPricing() {
    const free = freePlan(0);
    const { runners } = free;

    for (const plan of [
      null,
      Struct.omit(free, ["plan"]),
      { ...free, monthly_cents: "0" },
      { ...free, runners: Struct.omit(runners, ["billed"]) },
      { ...free, runners: { ...runners, max_nodes: "1" } },
      { ...free, runners: { ...runners, machine_types: "e2-small" } },
      { ...free, prices: {} },
      { ...free, prices: { aws: {} } },
      { ...free, prices: { aws: { "us-east-2": "0" } } },
    ]) {
      const methods: string[] = [];

      const server = transport((request) => {
        methods.push(request.method);

        return Response.json({
          plans: [plan],
          admin_token: "private pricing detail",
        });
      });

      const error = yield* provision().pipe(
        Effect.provide(server),
        Effect.flip
      );

      expect(error).toBeInstanceOf(ClusterError);
      expect(error.message).toBe("Invalid Rivet pricing response");
      expect(Redacted.isRedacted(error.cause)).toBe(true);
      expect(JSON.stringify(error)).not.toContain("private pricing detail");
      expect(methods).toEqual(["GET"]);
    }
  })
);

it("restores only complete ownership records without retaining credentials", () => {
  const stored = {
    stage: "preview-test",
    cluster: "word-rally-pr-test",
    slug: "existing",
  };

  const read = Schema.decodeUnknownOption(Identity);
  const output = { ...stored, admin_token: "secret" };
  expect(Schema.decodeSync(Identity)(output)).toEqual(stored);

  for (const field of ["stage", "cluster", "slug"] as const) {
    expect(Option.isNone(read(Struct.omit(stored, [field])))).toBe(true);
    expect(Schema.is(Identity)({ ...stored, [field]: "" })).toBe(false);
  }
});

it.effect(
  "pricing and provisioning reject redirects and HTTP failures even with plausible success bodies",
  () =>
    Effect.gen(function* failedRequests() {
      for (const method of ["GET", "PUT"]) {
        for (const status of [0, 300, 404, 500]) {
          const calls: string[] = [];

          const server = transport((request) => {
            calls.push(request.method);

            if (request.method !== method) {
              return prices(0);
            }

            if (status === 0) {
              return Response.error();
            }

            return Response.json(
              {
                ...production,
                plans: [freePlan(0)],
                admin_token: "private",
              },
              { status }
            );
          });

          const failure = yield* provision().pipe(
            Effect.provide(server),
            Effect.flip
          );

          expect(failure.message).toBe(
            `Rivet ${method} returned HTTP ${status}`
          );
          expect(JSON.stringify(failure)).not.toContain("private");
          expect(calls).toEqual(method === "GET" ? ["GET"] : ["GET", "PUT"]);
        }
      }

      const malformed = transport(() =>
        Response.json({ admin_token: "private" })
      );

      const error = yield* provision().pipe(
        Effect.provide(malformed),
        Effect.flip
      );

      expect(error.message).toBe("Invalid Rivet pricing response");
      expect(JSON.stringify(error)).not.toContain("private");
    })
);

it.effect(
  "never provisions from incomplete, conflicting or unsuitable free plans",
  () =>
    Effect.gen(function* unsuitablePlans() {
      const free = freePlan(0);
      const { runners } = free;

      for (const plans of [
        [],
        [free, freePlan(1)],
        [{ ...free, plan: "business" }],
        [{ ...free, monthly_cents: 1 }],
        [{ ...free, runners: { ...runners, max_nodes: 0 } }],
        [{ ...free, runners: { ...runners, machine_types: ["e2-large"] } }],
        [{ ...free, prices: { aws: { "us-east-1": 0 } } }],
      ]) {
        const methods: string[] = [];

        const server = transport((request) => {
          methods.push(request.method);

          return Response.json({ plans });
        });

        const error = yield* provision().pipe(
          Effect.provide(server),
          Effect.flip
        );

        expect(error).toBeInstanceOf(ClusterError);
        expect(methods).toEqual(["GET"]);
      }
    })
);

it.effect("refuses to write when the AWS Ohio price is nonzero", () =>
  Effect.gen(function* rejectCharges() {
    const methods: string[] = [];

    const server = transport((request) => {
      methods.push(request.method);

      return prices(1);
    });

    const error = yield* provision().pipe(Effect.provide(server), Effect.flip);

    expect(error).toBeInstanceOf(ClusterError);
    expect(error.message).toBe("No free Rivet plan in AWS Ohio");
    expect(methods).toEqual(["GET"]);
  })
);

it.effect("refuses billed runners even on a zero-cost control plane", () =>
  Effect.gen(function* rejectBilledRunner() {
    const server = transport((request) => {
      expect(request.method).toBe("GET");

      return prices(0, true);
    });

    const error = yield* provision("word-rally-staging").pipe(
      Effect.provide(server),
      Effect.flip
    );

    expect(error.message).toBe("No free Rivet plan in AWS Ohio");
  })
);

it.effect(
  "requests only the free Ohio cluster and excludes secrets from state",
  () =>
    Effect.gen(function* createCluster() {
      const requests: string[] = [];

      const server = transport((request) => {
        requests.push(`${request.method} ${request.url}`);
        expect(request.redirect).toBe("error");
        expect(request.headers.get("authorization")).toBe("Bearer fixture");
        expect(request.headers.get("x-rivet-organization")).toBe("test-org");

        return request.method === "GET"
          ? prices(0)
          : Response.json({
              cluster: "word-rally",
              plan: "free",
              admin_token: "secret",
            });
      });

      expect(yield* provision().pipe(Effect.provide(server))).toEqual({
        cloud: "aws",
        region: "us-east-2",
        plan: "free",
        cluster: "word-rally",
      });
      expect(requests).toEqual([
        "GET https://cloud-api.rivet.dev/v2/plans",
        "PUT https://cloud-api.rivet.dev/v2/clusters/word-rally?cloud=aws&region=us-east-2&plan=free",
      ]);
    })
);

it.effect("rejects an unconfirmed cluster without exposing the response", () =>
  Effect.gen(function* rejectUnexpected() {
    const server = transport((request) =>
      request.method === "GET"
        ? prices(0)
        : Response.json({
            cluster: "other",
            plan: "free",
            admin_token: "secret",
          })
    );

    const error = yield* provision().pipe(Effect.provide(server), Effect.flip);

    expect(error.message).toBe(
      "Rivet did not confirm the requested free cluster"
    );
    expect(JSON.stringify(error)).not.toContain("secret");
  })
);

it.effect(
  "bounds a stalled request and cancels it without retrying the write",
  () =>
    Effect.gen(function* stalledWrite() {
      const writes: Request[] = [];

      const server = transport((request) => {
        if (request.method === "GET") {
          return prices(0);
        }

        writes.push(request);

        return new Response(
          new ReadableStream({
            start(controller) {
              request.signal.addEventListener(
                "abort",
                () => controller.close(),
                { once: true }
              );
            },
          })
        );
      });

      const result = yield* provision().pipe(
        Effect.provide(server),
        Effect.flip,
        Effect.forkChild
      );

      yield* TestClock.adjust("30 seconds");
      expect(Cause.isTimeoutError(yield* Fiber.join(result))).toBe(true);
      expect(writes).toHaveLength(1);
      expect(writes[0]?.signal.aborted).toBe(true);
    })
);

it.effect(
  "deletes only a matching preview and accepts an already removed cluster",
  () =>
    Effect.gen(function* removePreview() {
      const requests: string[] = [];

      const server = transport((request) => {
        requests.push(`${request.method} ${request.url}`);

        return new Response(null, { status: 404 });
      });

      const preview = yield* targetFor("preview-foo");

      const stored = {
        stage: preview.stage,
        cluster: preview.cluster,
        slug: "existing",
      };

      const remove = (owner: typeof stored, slug: string) =>
        verifyOwner(owner, slug, owner).pipe(
          Effect.flatMap((verified) =>
            RivetClusters.use((clusters) =>
              clusters.removePreview(auth, verified)
            )
          ),
          Effect.provide(server)
        );

      yield* remove(
        { stage: "staging", cluster: "word-rally-staging", slug: "existing" },
        "existing"
      );
      yield* Effect.flip(remove(stored, "replacement"));
      yield* Effect.flip(
        remove({ ...stored, cluster: "word-rally" }, "existing")
      );
      expect(requests).toEqual([]);

      yield* remove(stored, "existing");
      expect(requests).toEqual([
        `DELETE https://cloud-api.rivet.dev/v2/clusters/${preview.cluster}`,
      ]);
    }).pipe(Effect.provide(Digest.layerWebCrypto))
);

it.effect(
  "refuses takeover or removal of a replaced or permanent Rivet cluster",
  () =>
    Effect.gen(function* ownership() {
      const preview = yield* targetFor(yield* previewStage("foo"));

      const identity = {
        stage: preview.stage,
        cluster: preview.cluster,
        slug: "existing",
      };

      const prod = yield* targetFor("production");
      expect(yield* verifyOwner(preview, "existing", identity)).toEqual(
        identity
      );
      yield* Effect.flip(verifyOwner(preview, "existing"));

      for (const stale of [
        { ...identity, cluster: "other" },
        { ...identity, stage: "preview-other" },
      ]) {
        const error = yield* Effect.flip(
          verifyOwner(preview, "existing", stale)
        );

        expect(error.message).toBe(
          `Refusing to manage an unowned Rivet cluster: ${preview.cluster}`
        );
      }

      const owner = yield* verifyOwner(preview, "existing", identity);

      const denied = transport((request) => {
        expect(request.method).toBe("DELETE");

        return Response.json({ error: "private" }, { status: 403 });
      });

      const refusal = yield* RivetClusters.use((clusters) =>
        clusters.removePreview(auth, owner)
      ).pipe(Effect.provide(denied), Effect.flip);

      expect(refusal.message).toBe("Rivet DELETE returned HTTP 403");
      yield* Effect.flip(verifyOwner(preview, "replacement", identity));
      yield* Effect.flip(
        verifyOwner(prod, "production", { ...prod, slug: "production" })
      );
      yield* Effect.flip(
        verifyOwner({ ...preview, cluster: prod.cluster }, "existing", identity)
      );
    }).pipe(Effect.provide(Digest.layerWebCrypto))
);

const check = (
  plan: string,
  region: string,
  count: number,
  machine: string,
  pool = "default",
  poolRegion = region
) =>
  RivetClusters.use((clusters) =>
    clusters.verify(auth, production.cluster)
  ).pipe(
    Effect.provide(
      transport((request) => {
        expect(request.method).toBe("GET");
        const path = new URL(request.url).pathname;

        if (path.endsWith("/regions")) {
          return Response.json({ items: [{ ...production, region }] });
        }

        if (path.endsWith("/runner-pools/default")) {
          return Response.json({
            pool,
            region: poolRegion,
            build_id: null,
            machine_type: machine,
            node_count: count,
            cidr_allowlist: [],
            endpoints: { public: null },
            status: {
              state: "ready",
              message: null,
              fault: null,
              action_needed: false,
              replicas: null,
            },
          });
        }

        return Response.json({ ...production, plan });
      })
    )
  );

it.effect(
  "checks the plan, region and runner size of existing deployments before writing",
  () =>
    Effect.gen(function* verify() {
      yield* check("free", "us-east-2", 1, "e2-small");

      const plan = yield* Effect.flip(
        check("paid", "us-east-2", 1, "e2-small")
      );

      expect(plan.message).toBe("Rivet did not confirm Free");

      const location = yield* Effect.flip(
        check("free", "us-east-1", 1, "e2-small")
      );

      expect(location.message).toBe("Expected a single AWS Ohio region");

      for (const invalid of [
        check("free", "us-east-2", 2, "e2-small"),
        check("free", "us-east-2", 1, "e2-medium"),
        check("free", "us-east-2", 1, "e2-small", "other"),
        check("free", "us-east-2", 1, "e2-small", "default", "us-east-1"),
      ]) {
        const failure = yield* Effect.flip(invalid);
        expect(failure).toBeInstanceOf(ClusterError);
        expect(failure.message).toBe(
          "Unexpected Rivet runner pool, region, count or machine type"
        );
      }
    })
);

it.effect(
  "rejects extra regions, foreign cluster rows and uncertain runner observations",
  () =>
    Effect.gen(function* resources() {
      const verify = RivetClusters.use((clusters) =>
        clusters.verify(auth, production.cluster)
      );

      for (const items of [
        [],
        [production, { ...production, region: "us-west-1" }],
        [{ ...production, cluster: "other" }],
        [{ ...production, cloud: "other" }],
      ]) {
        const requests: string[] = [];

        const server = transport((request) => {
          expect(request.method).toBe("GET");
          requests.push(new URL(request.url).pathname);

          return Response.json(
            request.url.endsWith("/regions") ? { items } : production
          );
        });

        const error = yield* verify.pipe(Effect.provide(server), Effect.flip);
        expect(error.message).toBe("Expected a single AWS Ohio region");
        expect(requests).toEqual([
          "/v2/clusters/word-rally",
          "/v2/clusters/word-rally/regions",
        ]);
      }

      for (const status of [404, 403, 500]) {
        const server = transport((request) => {
          expect(request.method).toBe("GET");
          expect(request.redirect).toBe("error");

          if (request.url.endsWith("/runner-pools/default")) {
            return Response.json({ error: "fixture" }, { status });
          }

          return Response.json(
            request.url.endsWith("/regions")
              ? { items: [production] }
              : production
          );
        });

        const result = verify.pipe(Effect.provide(server));

        if (status === 404) {
          yield* result;
        } else {
          expect((yield* Effect.flip(result)).message).toBe(
            "Cannot confirm free runner allocation"
          );
        }
      }
    })
);
