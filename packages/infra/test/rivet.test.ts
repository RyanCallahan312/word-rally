import { it } from "@effect/vitest";
import { Cause, Effect, Fiber, Layer, Redacted } from "effect";
import { Digest } from "effect/crypto";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { previewStage, targetFor } from "../src/deployment/target.ts";
import {
  ClusterError,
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

const prices = (cost: number, billed = false) =>
  Response.json({
    plans: [
      {
        plan: "free",
        monthly_cents: 0,
        runners: { billed, max_nodes: 1, machine_types: ["e2-small"] },
        prices: { aws: { "us-east-2": cost } },
      },
    ],
  });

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
      yield* Effect.flip(verifyOwner(preview, "replacement", identity));
      yield* Effect.flip(
        verifyOwner(prod, "production", { ...prod, slug: "production" })
      );
      yield* Effect.flip(
        verifyOwner({ ...preview, cluster: prod.cluster }, "existing", identity)
      );
    }).pipe(Effect.provide(Digest.layerWebCrypto))
);

const check = (plan: string, region: string, count: number, machine: string) =>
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
            pool: "default",
            region,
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

      for (const invalid of [
        check("paid", "us-east-2", 1, "e2-small"),
        check("free", "us-east-1", 1, "e2-small"),
        check("free", "us-east-2", 2, "e2-small"),
        check("free", "us-east-2", 1, "e2-medium"),
      ]) {
        expect(yield* Effect.flip(invalid)).toBeInstanceOf(ClusterError);
      }
    })
);
