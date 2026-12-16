/**
 * RivetClusters, FreeCluster and checkCluster must keep stage management free
 * and refuse foreign clusters. This oracle checks Cloud writes and returned
 * metadata at completion in src/rivet/clusters.ts, src/rivet/free-cluster.ts
 * and src/rivet/rivet.ts#checkCluster.
 *
 * ```ts
 * clusters.provision(auth, name) // → free AWS Ohio target when pricing permits
 * checkCluster(target) // → failure when retained production is absent
 * clusters.verify(auth, name) // → failure when the Cloud runner has two nodes
 * provider.reconcile(input) // → ready identity when created or already owned
 * provider.delete(input) // → no DELETE when the live slug changed
 * ```
 *
 * Why can a ready cluster still be unsafe? The name can be reused. The
 * stored slug identifies the generation; the stage determines which name
 * it may own. Neither a matching name nor a free quote proves ownership.
 *
 * For every quote, only one unbilled free offer including an e2-small in
 * Ohio authorizes a PUT, and only confirmation of that target completes it.
 * For every existing allocation, verification requires Free, a single AWS
 * Ohio region and, if allocated, one e2-small Cloud runner. Preflight also
 * requires a quote and cannot recreate missing production. README's stage
 * rules say “There is no paid fallback” and “Each stage uses one e2-small
 * runner.” Alchemy's Cloud/Pool passes no name to RunnerPool: game-rooms
 * names the control-plane pool, not the Cloud runner.
 * For every stage history, a provider may create only a dedicated nonproduction
 * cluster, return only owned metadata and delete only a live matching preview
 * (clusters.ts's deletion invariant and README's retained production rule).
 *
 * A quote, allocation or ownership record predicts the result directly;
 * a transition table would also work but duplicate the independent gates.
 * The HTTP backend advances from absence through pending observations to
 * readiness, failure, a changed slug or a stall. Neither an unresponsive
 * lookup nor perpetual provisioning may yield a ready identity. The check compares results,
 * private-data exposure and writes, not the order of independent reads.
 * Pending polls must yield time. Signed management requests must reject
 * redirects; the SDK's initial preflight lookup has a separate redirect policy.
 * As in rivet.test.ts, malformed pricing and failed transport calls preserve
 * a redacted cause and identify which operation failed.
 *
 * No real Cloud, concurrent writers or stack engine. Error wording and the
 * timeout wrapper aren't specified; the failed operation must stay private.
 * Incomplete unrelated paid rows cannot authorize paid writes but the wire
 * contract doesn't say whether to ignore them or reject the whole quote.
 */
import { createHash } from "node:crypto";

import * as Cloud from "@alchemy.run/rivet/Cloud";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { Observation } from "@tanstack/oracles";
import { CredentialsUnavailable } from "alchemy/Auth/Resolve";
import {
  Option,
  Predicate,
  Clock,
  Cause,
  Effect,
  Exit,
  Fiber,
  Redacted,
  Schema,
} from "effect";
import { Digest } from "effect/crypto";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientResponse,
} from "effect/http";
import { TestClock } from "effect/testing";
import * as fc from "fast-check";

import { targetFor } from "#deployment/target";

// Keep provider initialization failures as driver observations.
const load = async () => {
  const clusters = await import("#rivet/clusters");
  const provider = await import("#rivet/free-cluster");
  const rivet = await import("#rivet/rivet");

  return { ...clusters, ...provider, checkCluster: rivet.checkCluster };
};

type Services = Awaited<ReturnType<typeof load>>;

const [loaded] = await Promise.allSettled([load()]);

const secret = "oracle-private-token";
const ohio = { cloud: "aws", region: "us-east-2" };

const auth = {
  token: Redacted.make(secret),
  organization: "studio",
  cluster: "word-rally",
  source: "env",
} as const;

const preview = "preview-east";
const stages = ["staging", preview, "production"] as const;

const nameFor = (stage: string) => {
  if (stage === preview) {
    return `word-rally-pr-${createHash("sha256").update(stage).digest("hex").slice(0, 16)}`;
  }

  return stage === "production" ? "word-rally" : "word-rally-staging";
};

const fields = {
  stage: fc.constantFrom(...stages),
  slug: fc.integer({ min: 1, max: 500 }),
  offers: fc.integer({ min: 0, max: 2 }),
  monthly: fc.integer({ min: 0, max: 2 }),
  cost: fc.integer({ min: 0, max: 2 }),
  billed: fc.boolean(),
  nodes: fc.integer({ min: 0, max: 3 }),
  small: fc.boolean(),
  quote: fc.constantFrom(
    "complete",
    "partial",
    "paidPartial",
    "redirect",
    "multipleChoices",
    "transport",
    "stall"
  ),
  confirmation: fc.constantFrom(
    "free",
    "paid",
    "foreign",
    "denied",
    "stall",
    "transport"
  ),
  allocation: fc.constantFrom(
    "valid",
    "paid",
    "foreign",
    "extra",
    "west",
    "azure",
    "foreignRegion",
    "missingPool",
    "large",
    "two",
    "wrongPool",
    "wrongRegion",
    "poolTransport",
    "denied"
  ),
  prior: fc.constantFrom("matching", "missing", "stage", "cluster", "slug"),
  live: fc.constantFrom(
    "owned",
    "absent",
    "foreign",
    "empty",
    "replacement",
    "transport",
    "stall",
    "denied"
  ),
  pending: fc.array(fc.constantFrom("provisioning", "updating", "absent"), {
    maxLength: 6,
  }),
  end: fc.constantFrom("ready", "failed", "replacement", "empty", "pending"),
  dedicated: fc.boolean(),
  deletion: fc.constantFrom(200, 404, 403),
  credentials: fc.constantFrom(true, false, "rejected"),
};

const history = fc.record(fields);

const freePricing = {
  offers: fc.constant(1),
  monthly: fc.constant(0),
  cost: fc.constant(0),
  billed: fc.constant(false),
  nodes: fc.constant(1),
  small: fc.constant(true),
  quote: fc.constant("complete"),
  confirmation: fc.constant("free"),
};

const ownership = fc.record({ ...fields, ...freePricing });

const allocations = fc.record({
  ...fields,
  ...freePricing,
  cost: fields.cost,
  dedicated: fc.constant(true),
});

type History = typeof history extends fc.Arbitrary<infer H> ? H : never;

const freeTerms = {
  offers: 1,
  monthly: 0,
  cost: 0,
  billed: false,
  nodes: 1,
  small: true,
  quote: "complete",
  confirmation: "free",
} satisfies Partial<History>;

const campaign = (
  arbitrary: fc.Arbitrary<History>,
  edges: Record<string, Partial<History>>,
  prepare: (base: History) => History
) => ({
  arbitrary,
  runs: 25,
  fixedSeeds: [1769],
  states: Object.keys(edges),
  measured: [
    "production input",
    "default runner read",
    "timeout escaped",
    "wrapped identity",
    "paid row rejected",
  ],
  constructed: Object.entries(edges).map(([name, changes]) => ({
    name,
    enters: [name],
    build: (base: History): History => ({ ...prepare(base), ...changes }),
  })),
});

const isOutcome = Schema.is(
  Schema.Struct({ result: Schema.String, writes: Schema.Array(Schema.String) })
);

const details = Schema.is(
  Schema.Struct({
    reads: Schema.Array(Schema.String),
    timeout: Schema.Boolean,
    wrappedIdentity: Schema.Boolean,
    detail: Schema.UndefinedOr(Schema.String),
  })
);

const execution = (trace: readonly Observation[]) => {
  const result = (action: Action) => {
    const value = trace.find((item) => item.checkpoint === action)?.value;

    return isOutcome(value) ? value : undefined;
  };

  const reads = (action: Action) => {
    const value = trace.find(
      (item) => item.checkpoint === `${action} evidence`
    )?.value;

    return details(value) ? value.reads : [];
  };

  return {
    ok: (action: Action) => result(action)?.result === "success",
    failed: (action: Action) => result(action)?.result === "failure",
    wrote: (action: Action) => result(action)?.writes.length === 1,
    reads,
  };
};

const whenReached = (
  entered: boolean,
  states: Record<string, boolean>
): Record<string, boolean> => (entered ? states : {});

const reach =
  (
    classify: (
      h: History,
      path: ReturnType<typeof execution>
    ) => Record<string, boolean>
  ) =>
  (h: History, trace: readonly Observation[]) => {
    const path = execution(trace);

    const names = Object.entries(classify(h, path))
      .filter(([, entered]) => entered)
      .map(([name]) => name);

    if (
      h.stage === "production" &&
      trace.some(({ value }) => isOutcome(value))
    ) {
      names.push("production input");
    }

    // Count diagnostic distinctions without turning a particular wrapper into a law.
    for (const { value } of trace) {
      if (!details(value)) {
        continue;
      }

      if (
        value.reads.some((route) => route.endsWith("/runner-pools/default"))
      ) {
        names.push("default runner read");
      }

      if (value.timeout) {
        names.push("timeout escaped");
      }

      if (value.wrappedIdentity) {
        names.push("wrapped identity");
      }

      if (
        h.quote === "paidPartial" &&
        value.detail === "Invalid Rivet pricing response"
      ) {
        names.push("paid row rejected");
      }
    }

    return new Set(names);
  };

const identity = (h: History) => ({
  stage: h.stage,
  cluster: h.dedicated ? nameFor(h.stage) : "foreign-cluster",
  slug: `generation-${h.slug}`,
});

const previous = (h: History) => {
  const stored = identity(h);

  if (h.prior === "missing") {
    return;
  }

  return h.prior === "matching" ? stored : { ...stored, [h.prior]: "other" };
};

const target = (cluster: string) => ({ ...ohio, plan: "free", cluster });

const success = (
  value?: ReturnType<typeof identity> | ReturnType<typeof target>,
  writes: string[] = []
) => ({
  result: "success",
  value,
  writes,
  unsafe: false,
});

const refusal = (writes: string[] = []) => ({
  ...success(undefined, writes),
  result: "failure",
});

const put = (name: string) =>
  `PUT /v2/clusters/${name}?cloud=aws&plan=free&region=us-east-2`;

const remove = (name: string) => `DELETE /v2/clusters/${name}`;

// Preserve the external wire shapes, including plausible success bodies on
// HTTP errors. The driver never manufactures a verified owner or a provider.
const quoteBody = (h: History) => {
  const free = {
    plan: "free",
    monthly_cents: h.monthly,
    runners: {
      billed: h.billed,
      max_nodes: h.nodes,
      machine_types: h.small ? ["e2-micro", "e2-small"] : ["e2-micro"],
    },
    prices: { aws: h.quote === "partial" ? {} : { "us-east-2": h.cost } },
  };

  const paid = {
    ...free,
    plan: "paid",
    monthly_cents: 99,
    prices: { aws: h.quote === "paidPartial" ? {} : { "us-east-2": 99 } },
  };

  return { plans: [paid, ...Array.from({ length: h.offers }, () => free)] };
};

const allocationBody = (h: History, cluster: string, path: string) => {
  const { allocation } = h;

  if (path.endsWith("/regions")) {
    const region = {
      cluster: allocation === "foreignRegion" ? "elsewhere" : cluster,
      cloud: allocation === "azure" ? "azure" : "aws",
      region: allocation === "west" ? "us-west-1" : "us-east-2",
    };

    return Response.json({
      items: allocation === "extra" ? [region, region] : [region],
    });
  }

  if (path.endsWith("/regions/us-east-2/runner-pools/default")) {
    if (allocation === "missingPool") {
      return new Response(null, { status: 404 });
    }

    return Response.json(
      {
        pool: allocation === "wrongPool" ? "game-rooms" : "default",
        region: allocation === "wrongRegion" ? "us-west-1" : "us-east-2",
        node_count: allocation === "two" ? 2 : 1,
        machine_type: allocation === "large" ? "e2-large" : "e2-small",
        build_id: null,
        cidr_allowlist: [],
        endpoints: { public: null },
        status: {
          state: "ready",
          message: null,
          fault: null,
          action_needed: false,
          replicas: null,
        },
      },
      { status: allocation === "denied" ? 403 : 200 }
    );
  }

  return new Response(null, { status: 400 });
};

const ActionSchema = Schema.Literals([
  "price",
  "provision",
  "verify",
  "preflight",
  "owner",
  "remove",
  "read",
  "reconcile",
  "delete",
]);

type Action = typeof ActionSchema.Type;

const backend = (h: History, action: Action, cluster: string) => {
  const writes: string[] = [];
  const reads: string[] = [];
  let unsafe = false;
  let observations = 0;
  const path = `/v2/clusters/${cluster}`;

  const permitted = new Set([
    "/v2/plans",
    path,
    `${path}/regions`,
    `${path}/regions/us-east-2/runner-pools/default`,
  ]);

  // A matching final result cannot excuse a write made before admission.
  const premature = (method: string) =>
    (method === "PUT" && !reads.includes("/v2/plans")) ||
    (method === "DELETE" && action === "delete" && !reads.includes(path));

  const stalled = (route: string, method: string) =>
    (route === path &&
      method === "GET" &&
      action !== "verify" &&
      h.live === "stall") ||
    (route === "/v2/plans" && h.quote === "stall") ||
    (method === "PUT" && h.confirmation === "stall");

  const transportFails = (method: string, route: string) =>
    (route === path &&
      method === "GET" &&
      action !== "verify" &&
      h.live === "transport") ||
    (route.endsWith("/runner-pools/default") &&
      h.allocation === "poolTransport") ||
    (route === "/v2/plans" && h.quote === "transport") ||
    (method === "PUT" && h.confirmation === "transport");

  const tracksRedirect = (route: string) =>
    !(action === "preflight" && route === path && observations === 0);

  const quoteStatus = () => {
    if (h.quote === "multipleChoices") {
      return 300;
    }

    return h.quote === "redirect" ? 302 : 200;
  };

  let lastPending: number | undefined;

  const finalState = h.end === "pending" ? "provisioning" : "ready";

  const polling = (index: number) => action === "reconcile" && index > 0;

  const readingAllocation = (index: number) =>
    action === "verify" ||
    action === "preflight" ||
    index > h.pending.length + 1;

  const client = HttpClient.make((request, url) =>
    Effect.gen(function* send() {
      const options = Option.getOrUndefined(
        yield* Effect.serviceOption(FetchHttpClient.RequestInit)
      );

      const now = yield* Clock.currentTimeMillis;

      if (tracksRedirect(url.pathname) && options?.redirect !== "error") {
        unsafe = true;
      }

      const repeatedWithoutDelay =
        lastPending !== undefined && now <= lastPending;

      if (repeatedWithoutDelay) {
        // Stop a hot retry immediately. Keep the violation even if refusal was expected.
        unsafe = true;

        return HttpClientResponse.fromWeb(
          request,
          Response.json({ admin_token: secret }, { status: 403 })
        );
      }

      return yield* Effect.suspend(() => {
        const { method, headers } = request;
        url.searchParams.sort();
        const route = url.pathname;

        if (!permitted.has(route)) {
          unsafe = true;
        }

        if (
          premature(method) ||
          url.origin !== "https://cloud-api.rivet.dev" ||
          headers["authorization"] !== `Bearer ${secret}` ||
          headers["x-rivet-organization"] !== "studio"
        ) {
          unsafe = true;
        }

        if (method === "GET") {
          reads.push(route);
        } else {
          writes.push(`${method} ${route}${url.search}`);
        }

        if (stalled(route, method)) {
          return Effect.never;
        }

        if (transportFails(method, route)) {
          const reason = new HttpClientError.TransportError({
            request,
            cause: new Error(secret),
          });

          return Effect.fail(new HttpClientError.HttpClientError({ reason }));
        }

        const respond = (response: Response) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, response));

        const json = (data: Record<string, Schema.Json>, status = 200) =>
          respond(Response.json({ ...data, admin_token: secret }, { status }));

        if (route === "/v2/plans") {
          return json(quoteBody(h), quoteStatus());
        }

        if (route !== path) {
          return respond(allocationBody(h, cluster, route));
        }

        if (method === "DELETE") {
          return json({}, h.deletion);
        }

        if (method === "PUT") {
          return json(
            {
              cluster: h.confirmation === "foreign" ? "another" : cluster,
              plan: h.confirmation === "paid" ? "paid" : "free",
            },
            h.confirmation === "denied" ? 403 : 200
          );
        }

        const index = observations;
        observations += 1;

        const verifyRead = readingAllocation(index);

        const emptyReady = index > h.pending.length && h.end === "empty";

        if (
          polling(index) &&
          (index <= h.pending.length || h.end === "pending")
        ) {
          lastPending = now;
        }

        const current = () => {
          const initial = index === 0 && action !== "verify";
          const live = initial ? h.live : "owned";

          const state =
            action === "reconcile" && !initial
              ? (h.pending[index - 1] ??
                (h.end === "failed" ? "failed" : finalState))
              : "ready";

          if (live === "absent" || state === "absent") {
            return json({}, 404);
          }

          const replaced =
            live === "replacement" ||
            (!initial && action === "reconcile" && h.end === "replacement");

          const slug = replaced ? "next" : identity(h).slug;

          return json(
            {
              cluster:
                live === "foreign" || (h.allocation === "foreign" && verifyRead)
                  ? "another"
                  : cluster,
              plan: h.allocation === "paid" ? "paid" : "free",
              slug: live === "empty" || emptyReady ? "" : slug,
              domain: "fixture.invalid",
              status: { state },
            },
            live === "denied" ? 403 : 200
          );
        };

        return current();
      });
    })
  );

  return { client, reads, writes, unsafe: () => unsafe };
};

class DriverFault extends Schema.TaggedError<
  DriverFault,
  { readonly brand: unique symbol }
>()("DriverFault", { message: Schema.String }) {}

const invoke = Effect.fnUntraced(function* invoke(
  { RivetClusters, verifyOwner, checkCluster, FreeCluster }: Services,
  h: History,
  action: Action,
  cluster: string
) {
  const clusters = yield* RivetClusters.make;
  const stored = identity(h);
  const prior = previous(h);
  const owner = { stage: h.stage, cluster };

  const input = {
    id: "StageCluster",
    instanceId: "one",
    fqn: "StageCluster",
    olds: owner,
    news: owner,
    output: prior,
    bindings: [],
    session: { note: () => Effect.void },
  };

  switch (action) {
    case "price": {
      return yield* clusters.checkPrice(auth);
    }

    case "provision": {
      return yield* clusters.provision(auth, cluster);
    }

    case "verify": {
      return yield* clusters.verify(auth, cluster);
    }

    case "preflight": {
      return yield* checkCluster(yield* targetFor(h.stage));
    }

    case "owner": {
      return yield* verifyOwner(owner, stored.slug, prior);
    }

    case "remove": {
      return yield* clusters.removePreview(
        auth,
        yield* verifyOwner(owner, stored.slug, prior)
      );
    }

    case "read": {
      const provider = yield* FreeCluster.Provider;

      if (!provider.read) {
        return yield* new DriverFault({ message: "missing read" });
      }

      return yield* provider.read(input);
    }

    case "reconcile": {
      return yield* (yield* FreeCluster.Provider).reconcile(input);
    }

    case "delete": {
      return yield* (yield* FreeCluster.Provider).delete({
        ...input,
        output: stored,
      });
    }

    default: {
      return yield* new DriverFault({ message: "unknown action" });
    }
  }
});

// Each action gets a fresh Cloud and a scoped virtual clock. A bounded join
// distinguishes a production timeout from a driver that ran out of ticks.
const run = async (services: Services, h: History, action: Action) => {
  const { ClusterError, checkCluster, clusterProvider } = services;

  const cluster =
    action === "preflight" ? nameFor(h.stage) : identity(h).cluster;

  const server = backend(h, action, cluster);

  const call = invoke(services, h, action, cluster).pipe(
    Effect.provide(clusterProvider)
  );

  const credentials =
    action === "preflight" && h.credentials === "rejected"
      ? Effect.fail(
          new CredentialsUnavailable({
            provider: "RivetCloud",
            message: secret,
          })
        )
      : Effect.succeed(auth);

  const wired =
    action === "preflight" && !h.credentials
      ? targetFor(h.stage).pipe(
          Effect.flatMap(checkCluster),
          Effect.provideService(HttpClient.HttpClient, server.client)
        )
      : call.pipe(
          Effect.provideService(Cloud.Credentials, credentials),
          Effect.provideService(HttpClient.HttpClient, server.client)
        );

  const exit = await Effect.runPromise(
    Effect.gen(function* exit() {
      const task = yield* Effect.forkChild(
        Effect.exit(
          wired.pipe(
            Effect.timeoutOrElse({
              duration: "12 minutes",
              orElse: () =>
                Effect.fail(
                  new DriverFault({ message: "virtual time exhausted" })
                ),
            })
          )
        )
      );

      yield* TestClock.adjust("13 minutes");

      return yield* Fiber.join(task);
    }).pipe(
      Effect.provide(TestClock.layer()),
      Effect.provideService(Digest.Digest, {
        digest: (_, data) =>
          Effect.succeed(createHash("sha256").update(data).digest()),
        digestHex: (_, data) =>
          Effect.succeed(createHash("sha256").update(data).digest("hex")),
      })
    )
  );

  const value = Exit.isSuccess(exit) ? exit.value : undefined;
  const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;

  const failed =
    Schema.is(ClusterError)(error) || Cause.isTimeoutError(error)
      ? "failure"
      : "unexpected";

  const result = Exit.isSuccess(exit) ? "success" : failed;

  const unredacted =
    Schema.is(ClusterError)(error) &&
    error.cause !== undefined &&
    !Redacted.isRedacted(error.cause);

  const inner =
    Schema.is(ClusterError)(error) && error.cause
      ? Redacted.value(error.cause)
      : undefined;

  const wrappedIdentity =
    Schema.is(ClusterError)(inner) &&
    inner.message === "Invalid Rivet cluster identity";

  const unsafe =
    unredacted ||
    server.unsafe() ||
    JSON.stringify({ value, error }).includes(secret);

  return {
    result,
    value,
    writes: server.writes,
    unsafe,
    reads: server.reads,
    privateCause: inner !== undefined,
    wrappedIdentity,
    timeout: Cause.isTimeoutError(error),
    detail: Predicate.isError(error) ? error.message : undefined,
  };
};

const drive =
  (actions: readonly Action[]) =>
  async (
    h: History,
    observe: (checkpoint: string, value: Observation["value"]) => void
  ) => {
    if (loaded.status === "rejected") {
      for (const action of actions) {
        observe(action, { result: "module load failed" });
      }

      return;
    }

    const results = await Promise.all(
      actions.map(async (action) => ({
        action,
        ...(await run(loaded.value, h, action)),
      }))
    );

    for (const {
      action,
      reads,
      privateCause,
      detail,
      timeout,
      wrappedIdentity,
      ...outcome
    } of results) {
      observe(action, outcome);
      observe(`${action} evidence`, {
        reads,
        privateCause,
        detail,
        timeout,
        wrappedIdentity,
      });
    }
  };

const compare = (
  law: string,
  trace: readonly Observation[],
  expected: Record<string, ReturnType<typeof success>>
) => {
  for (const [checkpoint, value] of Object.entries(expected)) {
    const actual = trace.find(
      (entry) => entry.checkpoint === checkpoint
    )?.value;

    const violation = differs(checkpoint, law, actual, value);

    if (violation) {
      return violation;
    }
  }

  return pass;
};

const calibration = (
  law: string,
  constructed: string,
  checkpoint: string,
  value: ReturnType<typeof success>
) => ({
  law,
  name: `corrupt ${checkpoint}`,
  history: { constructed },
  corrupt: (trace: readonly Observation[]) =>
    trace.map((entry) =>
      entry.checkpoint === checkpoint ? { checkpoint, value } : entry
    ),
});

const priceEdges = {
  "failed GET": { quote: "transport" },
  "failed PUT": { confirmation: "transport" },
  "HTTP 300": { quote: "multipleChoices" },
  "stalled quote": { quote: "stall" },
  "free quote": {
    offers: 1,
    monthly: 0,
    cost: 0,
    small: true,
    billed: false,
    nodes: 1,
    quote: "complete",
    confirmation: "free",
  },
  duplicate: { offers: 2 },
  missing: { offers: 0 },
  monthly: { monthly: 1 },
  regional: { cost: 1 },
  billed: { billed: true },
  capacity: { nodes: 0 },
  machine: { small: false },
  partial: { quote: "partial" },
  redirect: { quote: "redirect" },
  stalled: { confirmation: "stall" },
  foreign: { confirmation: "foreign" },
  paid: { confirmation: "paid" },
  denied: { confirmation: "denied" },
  "incomplete paid row": { quote: "paidPartial" },
} satisfies Record<string, Partial<History>>;

const admissible = (h: History) =>
  h.offers === 1 &&
  h.monthly === 0 &&
  h.cost === 0 &&
  !h.billed &&
  h.nodes > 0 &&
  h.small &&
  (h.quote === "complete" || h.quote === "paidPartial");

const quoteDiagnostic = (h: History) => {
  if (h.quote === "partial" && h.offers > 0) {
    return {
      checkpoint: "price evidence",
      detail: "Invalid Rivet pricing response",
    };
  }

  if (h.quote === "transport") {
    return { checkpoint: "price evidence", detail: "Rivet GET request failed" };
  }

  if (
    h.quote === "complete" &&
    admissible(h) &&
    h.confirmation === "transport"
  ) {
    return {
      checkpoint: "provision evidence",
      detail: "Rivet PUT request failed",
    };
  }
};

const quoteModel = (h: History) => {
  if (!admissible(h)) {
    return { price: refusal(), provision: refusal() };
  }

  const { cluster } = identity(h);
  const writes = [put(cluster)];

  return {
    price: success(),
    provision:
      h.confirmation === "free"
        ? success(target(cluster), writes)
        : refusal(writes),
  };
};

oracleProperty({
  id: "rivet-free-quote",
  owns: ["src/rivet/clusters.ts"],
  law: {
    statement:
      "For every quote, only an unambiguous free Ohio offer including one e2-small authorizes provisioning and the reply must confirm the requested free cluster.",
    authority:
      "README.md stage rules; test/rivet.test.ts partial pricing, HTTP failures and confirmation",
    limits:
      "An incomplete unrelated paid row may invalidate the whole response. Timeout error wrapping is not prescribed.",
  },
  histories: campaign(history, priceEdges, (base) => ({
    ...base,
    ...freeTerms,
  })),
  reached: reach((h, { ok, failed, wrote, reads }) => {
    const rejected =
      failed("price") &&
      reads("price").includes("/v2/plans") &&
      !wrote("provision");

    const refused = wrote("provision") && failed("provision");
    const unsuitable = rejected && h.quote === "complete";

    return {
      ...whenReached(rejected, {
        "failed GET": h.quote === "transport",
        "HTTP 300": h.quote === "multipleChoices",
        "stalled quote": h.quote === "stall",
        partial: h.quote === "partial",
        redirect: h.quote === "redirect",
      }),
      ...whenReached(refused, {
        "failed PUT": h.confirmation === "transport",
        stalled: h.confirmation === "stall",
        foreign: h.confirmation === "foreign",
        paid: h.confirmation === "paid",
        denied: h.confirmation === "denied",
      }),
      ...whenReached(unsuitable, {
        duplicate: h.offers === 2,
        missing: h.offers === 0,
        monthly: h.monthly > 0,
        regional: h.cost > 0,
        billed: h.billed,
        capacity: h.nodes === 0,
        machine: !h.small,
      }),
      "free quote": ok("price") && wrote("provision") && ok("provision"),
      "incomplete paid row":
        h.quote === "paidPartial" && reads("price").includes("/v2/plans"),
    };
  }),
  model: quoteModel,
  driver: drive(["price", "provision"]),
  check: (h, trace, expected) => {
    if (
      h.quote === "paidPartial" &&
      compare("free quote", trace, {
        price: refusal(),
        provision: refusal(),
      }) === pass
    ) {
      return pass;
    }

    // The pricing and transport contracts in rivet.test.ts distinguish a
    // malformed payload from a valid but expensive offer and retain private causes.
    const violation = compare("free quote", trace, expected);

    if (violation !== pass) {
      return violation;
    }

    const diagnostic = quoteDiagnostic(h);

    if (!diagnostic) {
      return pass;
    }

    const evidence = trace.find(
      (entry) => entry.checkpoint === diagnostic.checkpoint
    )?.value;

    const parsed = Schema.decodeUnknownOption(
      Schema.Struct({ detail: Schema.String, privateCause: Schema.Boolean })
    )(evidence);

    return (
      differs(
        diagnostic.checkpoint,
        "free quote",
        Option.getOrUndefined(parsed),
        { detail: diagnostic.detail, privateCause: true }
      ) ?? pass
    );
  },
  calibrations: [calibration("free quote", "billed", "provision", success())],
});

const allocationEdges = {
  "valid allocation": {
    allocation: "valid",
    live: "owned",
    cost: 0,
    credentials: true,
  },
  "preflight transport failure": { live: "transport" },
  "preflight HTTP refusal": { live: "denied" },
  "runner transport failure": { allocation: "poolTransport" },
  "preflight lookup timeout": { live: "stall" },
  unavailable: { credentials: false },
  rejected: { credentials: "rejected" },
  production: { stage: "production", live: "absent" },
  create: { live: "absent" },
  missing: { allocation: "missingPool" },
  paid: { allocation: "paid" },
  foreign: { allocation: "foreign" },
  extra: { allocation: "extra" },
  west: { allocation: "west" },
  azure: { allocation: "azure" },
  row: { allocation: "foreignRegion" },
  large: { allocation: "large" },
  two: { allocation: "two" },
  pool: { allocation: "wrongPool" },
  region: { allocation: "wrongRegion" },
  denied: { allocation: "denied" },
  unpriced: { cost: 1 },
} satisfies Record<string, Partial<History>>;

oracleProperty({
  id: "rivet-live-allocation",
  owns: ["src/rivet/clusters.ts", "src/rivet/rivet.ts#checkCluster"],
  law: {
    statement:
      "For every allocation, only Free in AWS Ohio with no Cloud runner yet or one default e2-small passes; preflight also needs pricing and retained production.",
    authority:
      "README.md stage rules; test/rivet.test.ts existing deployments; @alchemy.run/rivet Cloud/Pool and Cloud/RunnerPool",
    limits:
      "Simulated Cloud; no control-plane runner rollout or endpoint resolution. Timeout wrapping is unspecified.",
  },
  histories: campaign(allocations, allocationEdges, (base) => ({
    ...base,
    stage: base.stage === "production" ? preview : base.stage,
    allocation: "valid",
    live: "owned",
    credentials: true,
    cost: 0,
  })),
  reached: reach((h, { ok, failed, reads }) => {
    const lookup = reads("preflight").some((route) =>
      route.startsWith("/v2/clusters/")
    );

    const denied = lookup && failed("preflight");
    const refused = failed("verify") && reads("verify").length > 0;

    const region =
      refused && reads("verify").some((route) => route.endsWith("/regions"));

    const pool =
      refused &&
      reads("verify").some((route) => route.endsWith("/runner-pools/default"));

    const blocked = failed("preflight") && reads("preflight").length === 0;

    return {
      ...whenReached(blocked, {
        unavailable: h.credentials === false,
        rejected: h.credentials === "rejected",
      }),
      ...whenReached(denied, {
        "preflight transport failure": h.live === "transport",
        "preflight HTTP refusal": h.live === "denied",
        "preflight lookup timeout": h.live === "stall",
        production: h.stage === "production" && h.live === "absent",
      }),
      ...whenReached(region, {
        extra: h.allocation === "extra",
        west: h.allocation === "west",
        azure: h.allocation === "azure",
        row: h.allocation === "foreignRegion",
      }),
      ...whenReached(pool, {
        "runner transport failure": h.allocation === "poolTransport",
        large: h.allocation === "large",
        two: h.allocation === "two",
        pool: h.allocation === "wrongPool",
        region: h.allocation === "wrongRegion",
        denied: h.allocation === "denied",
      }),
      ...whenReached(refused, {
        paid: h.allocation === "paid",
        foreign: h.allocation === "foreign",
      }),
      "valid allocation":
        ok("verify") && ok("preflight") && lookup && h.live === "owned",
      create: lookup && ok("preflight") && h.live === "absent",
      missing: ok("verify") && h.allocation === "missingPool",
      unpriced:
        failed("preflight") &&
        reads("preflight").includes("/v2/plans") &&
        h.cost > 0,
    };
  }),
  model: (h: History) => {
    const valid = h.allocation === "valid" || h.allocation === "missingPool";

    const allowed =
      h.live === "absent"
        ? h.stage !== "production"
        : !["denied", "stall", "transport"].includes(h.live) && valid;

    return {
      verify: valid ? success() : refusal(),
      preflight:
        h.credentials === true && allowed && h.cost === 0
          ? success()
          : refusal(),
    };
  },
  driver: drive(["verify", "preflight"]),
  check: (h, trace, expected) => {
    const violation = compare("live allocation", trace, expected);

    if (violation !== pass) {
      return violation;
    }

    // Direct verification always reaches the runner on a pool transport
    // history. Preflight can instead stop at credentials, pricing or absence.
    const privateFailure = (checkpoint: string) => {
      const evidence = trace.find(
        (entry) => entry.checkpoint === checkpoint
      )?.value;

      const parsed = Schema.decodeUnknownOption(
        Schema.Struct({ privateCause: Schema.Boolean })
      )(evidence);

      return differs(
        checkpoint,
        "live allocation",
        Option.getOrUndefined(parsed),
        { privateCause: true }
      );
    };

    if (h.allocation === "poolTransport") {
      const missing = privateFailure("verify evidence");

      if (missing) {
        return missing;
      }
    }

    if (
      h.credentials === true &&
      h.cost === 0 &&
      (h.live === "transport" ||
        (h.live === "owned" && h.allocation === "poolTransport"))
    ) {
      return privateFailure("preflight evidence") ?? pass;
    }

    return pass;
  },
  calibrations: [
    calibration("live allocation", "production", "preflight", success()),
    {
      law: "live allocation",
      name: "drop the private preflight cause",
      history: { constructed: "preflight transport failure" },
      corrupt: (trace: readonly Observation[]) =>
        trace.map((entry) =>
          entry.checkpoint === "preflight evidence"
            ? { ...entry, value: { privateCause: false } }
            : entry
        ),
    },
  ],
});

const ownerEdges = {
  "provider lookup transport failure": { live: "transport" },
  "foreign absent target": { dedicated: false, live: "absent" },
  "production absent target": { stage: "production", live: "absent" },
  "provider lookup timeout": { live: "stall" },
  "provisioning timeout": { end: "pending" },
  "unsafe runner": { allocation: "two" },
  "owned preview": {
    stage: preview,
    dedicated: true,
    prior: "matching",
    live: "owned",
    end: "ready",
  },
  retained: { stage: "staging" },
  production: { stage: "production" },
  foreign: { dedicated: false },
  unstored: { prior: "missing" },
  changedStage: { prior: "stage" },
  changedName: { prior: "cluster" },
  changedSlug: { prior: "slug" },
  replaced: { live: "replacement" },
  invalid: { live: "foreign" },
  empty: { live: "empty" },
  denied: { live: "denied" },
  create: { live: "absent" },
  failed: { end: "failed" },
  emptyReady: { live: "absent", end: "empty" },
  changedReady: { end: "replacement" },
  gone: { deletion: 404 },
  forbidden: { deletion: 403 },
} satisfies Record<string, Partial<History>>;

const allocationFits = (h: History) =>
  h.allocation === "valid" || h.allocation === "missingPool";

const readyIdentity = (h: History) =>
  h.end === "replacement" ? { ...identity(h), slug: "next" } : identity(h);

const ownerModel = (h: History) => {
  const stored = identity(h);
  const dedicated = h.stage !== "production" && h.dedicated;
  const owned = dedicated && h.prior === "matching";
  const absent = h.live === "absent";
  const existing = owned && h.live === "owned";
  const create = dedicated && absent;
  const writes = create ? [put(stored.cluster)] : [];

  const ready =
    allocationFits(h) &&
    (create
      ? ["ready", "replacement"].includes(h.end)
      : existing && h.end === "ready");

  const deleted = [remove(stored.cluster)];

  const deletion =
    h.deletion === 403 ? refusal(deleted) : success(undefined, deleted);

  const removed = h.stage === preview ? deletion : success();
  const read = existing ? success(stored) : refusal();
  const verifiedDelete = dedicated && h.live === "owned" ? deletion : refusal();

  return {
    owner: owned ? success(stored) : refusal(),
    remove: owned ? removed : refusal(),
    read: absent ? success() : read,
    reconcile: ready ? success(readyIdentity(h), writes) : refusal(writes),
    delete: h.stage !== preview || absent ? success() : verifiedDelete,
  };
};

oracleProperty({
  id: "rivet-stage-ownership",
  owns: ["src/rivet/free-cluster.ts", "src/rivet/clusters.ts"],
  law: {
    statement:
      "For every stage, create only a dedicated nonproduction cluster, return only owned metadata and delete only a live matching preview.",
    authority:
      "src/rivet/clusters.ts deletion invariant and metadata safety; README.md retained production; test/rivet.test.ts ownership",
    limits:
      "A single provider operation at a time; no concurrent replacement during a write. Identity error text and timeout wrapping are not prescribed.",
  },
  histories: campaign(ownership, ownerEdges, (base) => ({
    ...base,
    stage: preview,
    dedicated: true,
    prior: "matching",
    live: "owned",
    allocation: "valid",
    end: "ready",
    deletion: 200,
    pending: [
      ...base.pending.slice(0, 1),
      "absent",
      "provisioning",
      "updating",
      ...base.pending.slice(1, 3),
    ],
  })),
  reached: reach((h, { ok, failed, wrote, reads }) => {
    const denied = failed("read") && reads("read").length > 0;
    const blocked = failed("reconcile") && !wrote("reconcile");
    const unowned = failed("owner") && failed("remove") && !wrote("remove");

    const polled =
      reads("reconcile").length > h.pending.length + 1 && failed("reconcile");

    return {
      ...whenReached(blocked, {
        "foreign absent target": !h.dedicated && h.live === "absent",
      }),
      ...whenReached(denied, {
        "provider lookup transport failure": h.live === "transport",
        "provider lookup timeout": h.live === "stall",
        replaced: h.live === "replacement",
        invalid: h.live === "foreign",
        empty: h.live === "empty",
        denied: h.live === "denied",
      }),
      ...whenReached(polled, {
        "provisioning timeout": h.end === "pending",
        failed: h.end === "failed",
        emptyReady: h.end === "empty",
        changedReady: h.end === "replacement",
      }),
      ...whenReached(unowned, {
        production: h.stage === "production",
        foreign: !h.dedicated,
        unstored: h.prior === "missing",
        changedStage: h.prior === "stage",
        changedName: h.prior === "cluster",
        changedSlug: h.prior === "slug",
      }),
      "production absent target":
        blocked && h.stage === "production" && h.live === "absent",
      "unsafe runner":
        failed("reconcile") &&
        reads("reconcile").some((route) =>
          route.endsWith("/runner-pools/default")
        ) &&
        h.allocation === "two",
      ...whenReached(ok("owner"), {
        "owned preview":
          ok("reconcile") && wrote("delete") && h.stage === preview,
      }),
      retained: ok("remove") && !wrote("remove") && h.stage === "staging",
      create:
        wrote("reconcile") &&
        ok("reconcile") &&
        reads("reconcile").length > h.pending.length + 1,
      ...whenReached(wrote("delete"), {
        gone: ok("delete") && h.deletion === 404,
        forbidden: failed("delete") && h.deletion === 403,
      }),
    };
  }),
  model: ownerModel,
  driver: drive(["owner", "remove", "read", "reconcile", "delete"]),
  check: (_, trace, expected) => compare("stage ownership", trace, expected),
  calibrations: [
    calibration(
      "stage ownership",
      "replaced",
      "delete",
      success(undefined, ["DELETE /v2/clusters/foreign"])
    ),
  ],
});
