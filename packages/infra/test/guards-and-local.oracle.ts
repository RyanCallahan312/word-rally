/**
 * These guards decide whether a stage can bind, publish and pass smoke,
 * and when a local stack can reload or bind. We check returns and the
 * requests, commands and addresses exposed along the way.
 *
 * ```
 * checkHostname(target) // → only the owned domain or proven NXDOMAIN
 * verifyGateway(target) // → healthy production JSON
 * runRelease(release) // → deploy only after an unchanged plan
 * selectLan(interfaces) // → one eligible private address or undefined
 * ```
 *
 * What if the Worker owns the right hostname but also another on page two?
 * Deploy replaces the whole list. Both views must be complete, agree and
 * belong to the active account zone. For every empty pair guardHostname
 * requires untruncated NXDOMAIN, not merely no A records.
 * Production owes healthy JSON from /health.
 *
 * Verify forces one build, then guards check, seed-42 oracles, stack and
 * changed-scope mutation (--all selects every scope). Profile forwards its
 * arguments to Alchemy. Only plan, deploy and smoke select production.
 * Deploy checks fingerprints after planning, and publishes with --yes only
 * for unattended input or an explicit --yes. No other action accepts it.
 *
 * For every recursive watch a ./ prefix is harmless but any hidden or
 * dependency directory excludes an edit. Only the last eligible change
 * survives 250 quiet milliseconds. For every LAN selection only a unique
 * non-internal RFC1918 adapter qualifies; virtual adapters need an override.
 *
 * Generated provider facts predict decisions; a command journal exposes
 * ordering and virtual time separates silence from delivery.
 * lanAddress must select the same host from configuration or fail with
 * LocalError when the choice is ambiguous or unavailable. Fingerprint bytes,
 * physical interfaces and API routes need separate integration evidence.
 */
import { CloudflareEnvironment } from "@alchemy.run/cloudflare";
import { fromApiToken } from "@distilled.cloud/cloudflare/Credentials";
import { BunServices } from "@effect/platform-bun";
import { oracleProperty, differs, pass } from "@tanstack/oracles";
import type { Observation } from "@tanstack/oracles";
import {
  ConfigProvider,
  Console,
  Schema,
  Data,
  Effect,
  FileSystem,
  Scheduler,
  Queue,
  Predicate,
  Redacted,
  Stream,
} from "effect";
import { Digest } from "effect/crypto";
import { TestClock } from "effect/testing";
import * as fc from "fast-check";

import { checkHostname, guardHostname } from "../src/cloudflare/host.ts";
import { verifyGateway } from "../src/deployment/smoke.ts";
import { targetFor } from "../src/deployment/target.ts";
import { verify } from "../src/deployment/verification.ts";
import type { workspace } from "../src/deployment/verification.ts";
import { lanAddress, selectLan } from "../src/local/site.ts";
import { httpFixture } from "./support/http-fixture.ts";
import { loadModule } from "./support/load-module.ts";

const releases = await loadModule(import("../src/deployment/release.ts"));
const watcher = await loadModule(import("../src/local/changes.ts"));

// Fix only relevant primitive coordinates; remaining inputs still shrink.
const campaign = <H extends object>(
  arbitrary: fc.Arbitrary<H>,
  edges: Record<string, Partial<H>>,
  runs = 25
) => {
  const states = Object.keys(edges);

  return {
    resolve: (plan: H) => plan,
    histories: {
      arbitrary,
      runs,
      fixedSeeds: [7419],
      states,
      measured: ["interior"],
      constructed: Object.entries(edges).map(([name, patch]) => ({
        name,
        enters: [name],
        build: (base: H) => ({ ...base, ...patch }),
      })),
    },
  };
};

// A construction names the intended edge. Only the observed outcome can credit it.
const hits = (...names: (string | false | undefined)[]) => {
  const states = names.filter(Predicate.isString);

  return states.length ? states : ["interior"];
};

const requestsTrace = Schema.is(
  Schema.Struct({
    decision: Schema.String,
    requests: Schema.Array(Schema.Array(Schema.Unknown)),
  })
);

const journalTrace = Schema.is(
  Schema.Struct({
    decision: Schema.String,
    journal: Schema.Array(Schema.Unknown),
  })
);

const commandEntry = Schema.is(
  Schema.Tuple([Schema.Array(Schema.String), Schema.Unknown])
);

const namedValue = (values: Record<string, string>, value: string) =>
  Object.entries(values).find(([, v]) => v === value)?.[0];

// Compare each decision with its ordered journal as one observation.
const compare = <Wrong>(law: string, constructed: string, wrong: Wrong) => ({
  check: (
    _plan: Observation["value"],
    trace: readonly Observation[],
    expected: Observation["value"]
  ) =>
    differs(
      "result",
      law,
      trace.map((item) => item.value),
      [expected]
    ) ?? pass,
  calibrations: [
    {
      law,
      name: `wrong ${law}`,
      history: { constructed },
      corrupt: () => [{ checkpoint: "result", value: wrong }],
    },
  ],
});

const releaseDocs = "README.md: Plan, deploy, and check";
const localDocs = "README.md: local development and dev:lan";

// A rejected operation is different from a guard's typed refusal. Keep its
// public failure in the transcript alongside requests made before it failed.
const rejected = (cause: unknown) => ({ unexpected: String(cause) });

const result = <A, E extends Record<"_tag", string>, R>(
  effect: Effect.Effect<A, E, R>
) =>
  Effect.match(effect, {
    onFailure: (error) => error._tag,
    onSuccess: () => "ok",
  });

const accountId = "a".repeat(32);
const apiToken = Redacted.make("fixture");
const timestamp = "2026-01-01T00:00:00Z";

const zone = {
  id: "b".repeat(32),
  name: "devryan.io",
  status: "active",
  account: { id: accountId },
  paused: false,
  activated_on: timestamp,
  created_on: timestamp,
  modified_on: timestamp,
  development_mode: 0,
  meta: {},
  name_servers: [],
  original_dnshost: "fixture",
  original_name_servers: [],
  original_registrar: "fixture",
  owner: {},
  plan: {},
};

const owned = {
  id: "c".repeat(32),
  cert_id: "d".repeat(32),
  environment: "production",
  enabled: true,
  hostname: "wordrally.devryan.io",
  service: "wordrally-production",
  zone_id: zone.id,
  zone_name: zone.name,
};

const unused = {
  status: 3,
  truncated: false,
  answer: false,
  http: 200,
  count: 0,
} as const;

oracleProperty({
  id: "hostname-dns",
  owns: ["src/cloudflare/host.ts#guardHostname"],
  law: {
    statement:
      "Every binding must match both identities; absent bindings require successful complete NXDOMAIN with no answers.",
    authority: "README.md: Cloud deployments, custom domains",
    limits:
      "A records, JSON responses, up to three bindings; no network timeouts.",
  },
  ...campaign(
    fc.record({
      status: fc.constantFrom(3, 0, 2),
      truncated: fc.boolean(),
      answer: fc.boolean(),
      http: fc.constantFrom(200, 503),
      count: fc.integer({ min: 0, max: 3 }),
      conflict: fc.constantFrom("none", "host", "worker"),
    }),
    {
      unused,
      truncated: { ...unused, truncated: true },
      answer: { ...unused, answer: true },
      nodata: { ...unused, status: 0 },
      offline: { ...unused, http: 503 },
      owned: { count: 1, conflict: "none" },
      alias: { count: 2, conflict: "host" },
      foreign: { count: 1, conflict: "worker" },
    }
  ),
  reached: (p, trace) => {
    const value = trace[0]?.value;

    if (!requestsTrace(value)) {
      return [];
    }

    const ok = value.decision === "ok";

    if (!value.requests.length) {
      return hits(
        ok && "owned",
        !ok && p.conflict === "host" && "alias",
        !ok && p.conflict === "worker" && "foreign"
      );
    }

    return hits(
      ok && "unused",
      !ok && p.http === 503 && "offline",
      !ok && p.truncated && "truncated",
      !ok && p.answer && "answer",
      !ok && p.status === 0 && "nodata"
    );
  },
  model: (p) => ({
    decision: (
      p.count
        ? p.conflict === "none"
        : p.status === 3 && !p.answer && !p.truncated && p.http === 200
    )
      ? "ok"
      : "HostnameError",
    requests: p.count
      ? []
      : [
          [
            "GET",
            "cloudflare-dns.com/dns-query",
            owned.hostname,
            "A",
            "application/dns-json",
            "error",
          ],
        ],
  }),
  async driver(p, observe) {
    const requests: unknown[] = [];

    const bindings = Array.from({ length: p.count }, (_, i) => ({
      hostname:
        i === 0 && p.conflict === "host" ? "other.example" : owned.hostname,
      service: i === 0 && p.conflict === "worker" ? "other" : owned.service,
    }));

    const decision = await Effect.runPromise(
      targetFor("production").pipe(
        Effect.flatMap((t) => result(guardHostname(t, bindings))),
        Effect.provide([
          Digest.layerWebCrypto,
          httpFixture((req) => {
            const url = new URL(req.url);
            requests.push([
              req.method,
              url.host + url.pathname,
              url.searchParams.get("name"),
              url.searchParams.get("type"),
              req.headers.get("accept"),
              req.redirect,
            ]);

            return Response.json(
              {
                Status: p.status,
                TC: p.truncated,
                Answer: p.answer ? [{ type: 1 }] : [],
              },
              { status: p.http }
            );
          }),
        ])
      )
    ).catch(rejected);

    observe("result", { decision, requests });
  },
  ...compare("unused proof", "unused", { decision: "ok", requests: [] }),
});

// Vary metadata independently: a matching row cannot prove either view complete.
const page = fc.constantFrom(
  "full",
  "pages",
  "count",
  "empty",
  "foreign",
  "otherZone",
  "malformed",
  "extra"
);

const exact = {
  denied: "none",
  host: "full",
  worker: "full",
  zone: "active",
} as const;

const rows = (kind: string, byWorker: boolean) => {
  const other = byWorker
    ? { ...owned, hostname: "other.example" }
    : { ...owned, service: "other" };

  if (kind === "empty") {
    return [];
  }

  if (kind === "malformed") {
    return [byWorker ? { ...owned, hostname: "" } : { ...owned, service: "" }];
  }

  if (kind === "extra") {
    return [owned, other];
  }

  if (kind === "foreign") {
    return [other];
  }

  return [
    { ...owned, zone_id: kind === "otherZone" ? "x".repeat(32) : zone.id },
  ];
};

oracleProperty({
  id: "hostname-views",
  owns: ["src/cloudflare/host.ts#checkHostname"],
  law: {
    statement:
      "Every preflight requires an active unpaused account zone and complete consistent hostname and Worker views of only the owned domain, or proven absence.",
    authority:
      "README.md: Cloud deployments, custom domains and account permissions",
    limits:
      "One candidate zone plus unrelated noise; no competing active zones or missing pagination metadata.",
  },
  ...campaign(
    fc.record({
      denied: fc.constantFrom("none", "zone", "host", "worker"),
      host: page,
      worker: page,
      zone: fc.constantFrom(
        "active",
        "paused",
        "pending",
        "otherAccount",
        "missing",
        "otherName"
      ),
      noise: fc.boolean(),
      status: fc.constantFrom(3, 0),
    }),
    {
      owned: exact,
      deniedZone: { ...exact, denied: "zone" },
      deniedHost: { ...exact, denied: "host" },
      deniedWorker: { ...exact, denied: "worker" },
      empty: { ...exact, host: "empty", worker: "empty", status: 3 },
      occupied: { ...exact, host: "empty", worker: "empty", status: 0 },
      ...Object.fromEntries(
        ["host", "worker"].flatMap((side) =>
          [
            "pages",
            "count",
            "empty",
            "foreign",
            "otherZone",
            "malformed",
            "extra",
          ].map((kind) => [side + kind, { ...exact, [side]: kind }])
        )
      ),
      ...Object.fromEntries(
        ["paused", "pending", "otherAccount", "missing", "otherName"].map(
          (kind) => [kind, { ...exact, zone: kind }]
        )
      ),
    }
  ),
  reached: (p, trace) => {
    const value = trace[0]?.value;

    if (!requestsTrace(value)) {
      return [];
    }

    const n = value.requests.length;
    const denied = value.decision === "HostnameError";

    if (n === 4) {
      return [denied ? "occupied" : "empty"];
    }

    if (!denied) {
      return ["owned"];
    }

    return hits(
      n === 1 && p.denied === "zone" && "deniedZone",
      n === 1 && p.zone !== "active" && p.zone,
      n === 2 && p.denied === "host" && "deniedHost",
      n === 3 && p.denied === "worker" && "deniedWorker",
      n === 3 && p.host !== "full" && `host${p.host}`,
      n === 3 && p.worker !== "full" && `worker${p.worker}`
    );
  },
  model: (p) => {
    const active = p.zone === "active" && p.denied !== "zone";
    const complete = active && p.denied === "none";
    const empty = complete && p.host === "empty" && p.worker === "empty";
    const requests: (string | null)[][] = [["devryan.io", "active"]];

    if (active) {
      requests.push([accountId, owned.hostname, null]);

      if (p.denied !== "host") {
        requests.push([accountId, null, owned.service]);
      }
    }

    if (empty) {
      requests.push([owned.hostname]);
    }

    const safe = complete && p.host === "full" && p.worker === "full";

    return {
      decision: safe || (empty && p.status === 3) ? "ok" : "HostnameError",
      requests,
    };
  },
  async driver(p, observe) {
    const requests: unknown[] = [];

    const candidate = {
      ...zone,
      status: p.zone === "pending" ? "pending" : "active",
      paused: p.zone === "paused",
      account: { id: p.zone === "otherAccount" ? "f".repeat(32) : accountId },
      name: p.zone === "otherName" ? "other.example" : zone.name,
    };

    const zones = p.noise ? [{ ...zone, name: "noise.example" }] : [];

    if (p.zone !== "missing") {
      zones.push(candidate);
    }

    const decision = await Effect.runPromise(
      targetFor("production").pipe(
        Effect.flatMap((t) => result(checkHostname(t))),
        Effect.provideService(
          CloudflareEnvironment,
          Effect.succeed({
            type: "apiToken",
            apiToken,
            accountId,
            source: { type: "stored" },
          })
        ),
        Effect.provide([
          Digest.layerWebCrypto,
          fromApiToken({ apiToken, accountId }),
          httpFixture((req) => {
            const { pathname, searchParams: q } = new URL(req.url);

            if (pathname === "/dns-query") {
              requests.push([q.get("name")]);

              return Response.json({ Status: p.status });
            }

            const isZone = pathname.endsWith("/zones");
            const byWorker = q.has("service");
            const kind = byWorker ? p.worker : p.host;
            requests.push(
              isZone
                ? [q.get("name"), q.get("status")]
                : [
                    pathname.split("/").at(-3),
                    q.get("hostname"),
                    q.get("service"),
                  ]
            );
            const view = byWorker ? "worker" : "host";
            const lookup = isZone ? "zone" : view;

            if (p.denied === lookup) {
              return Response.json(
                {
                  success: false,
                  errors: [{ code: 10_000, message: "Denied" }],
                  messages: [],
                  result: null,
                },
                { status: 403 }
              );
            }

            const list = isZone ? zones : rows(kind, byWorker);

            return Response.json({
              success: true,
              errors: [],
              messages: [],
              result: list,
              result_info: {
                total_count: list.length + Number(!isZone && kind === "count"),
                total_pages: !isZone && kind === "pages" ? 2 : 1,
              },
            });
          }),
        ])
      )
    ).catch(rejected);

    observe("result", { decision, requests });
  },
  ...compare("complete views", "owned", {
    decision: "HostnameError",
    requests: [],
  }),
});

oracleProperty({
  id: "gateway-smoke",
  owns: ["src/deployment/smoke.ts#verifyGateway"],
  law: {
    statement:
      "Public health requires successful healthy JSON from the production URL without following redirects.",
    authority: releaseDocs,
    limits: "One response, no deployed actor or network timeout.",
  },
  ...campaign(
    fc.record({
      status: fc.constantFrom(200, 302, 503),
      healthy: fc.boolean(),
    }),
    {
      healthy: { status: 200, healthy: true },
      unhealthy: { status: 200, healthy: false },
      down: { status: 503, healthy: true },
      redirect: { status: 302, healthy: true },
    }
  ),
  reached: (p, trace) => {
    const value = trace[0]?.value;

    if (!requestsTrace(value)) {
      return [];
    }

    return hits(
      value.decision === "ok" && "healthy",
      value.decision === "SmokeError" && p.status === 503 && "down",
      value.decision === "SmokeError" && p.status === 302 && "redirect",
      value.decision === "SmokeError" && !p.healthy && "unhealthy"
    );
  },
  model: (p) => ({
    decision: p.healthy && p.status === 200 ? "ok" : "SmokeError",
    requests: [
      ["GET", "https://wordrally.devryan.io/health", "manual", "text/html"],
    ],
  }),
  async driver(p, observe) {
    const requests: unknown[] = [];

    const decision = await Effect.runPromise(
      targetFor("production").pipe(
        Effect.flatMap((t) =>
          verifyGateway(t).pipe(
            Effect.match({
              onSuccess: () => "ok",
              onFailure: (e) =>
                Redacted.isRedacted(e.cause) ? e._tag : "missing cause",
            })
          )
        ),
        Effect.provide(
          httpFixture((req) => {
            requests.push([
              req.method,
              req.url,
              req.redirect,
              req.headers.get("accept"),
            ]);

            return Response.json({ ok: p.healthy }, { status: p.status });
          })
        )
      )
    ).catch(rejected);

    observe("result", { decision, requests });
  },
  ...compare("health", "healthy", { decision: "ok", requests: [] }),
});

// Formerly valid commands must not fall through to production.
const valid = { kind: "production", extra: false } as const;

oracleProperty({
  id: "release-arguments",
  owns: ["src/deployment/release.ts#resolveRelease"],
  law: {
    statement:
      "Only plan, deploy and smoke for production resolve; deploy alone accepts --yes. Other arguments fail with a redacted cause.",
    authority: releaseDocs,
    limits:
      "Argument arrays, not shell quoting. Child commands are checked separately.",
  },
  ...campaign(
    fc.record({
      action: fc.constantFrom("deploy", "plan", "destroy", "smoke", "other"),
      kind: fc.constantFrom("production", "preview", "staging", "prod"),
      extra: fc.boolean(),
      yes: fc.constantFrom("", "--yes", "-- --yes"),
    }),
    {
      accepted: { ...valid, action: "deploy", yes: "" },
      explicit: { ...valid, action: "deploy", yes: "--yes" },
      forwarded: { ...valid, action: "deploy", yes: "-- --yes" },
      misplaced: { ...valid, action: "plan", yes: "--yes" },
      destroy: { ...valid, action: "destroy" },
      preview: { kind: "preview", action: "deploy", extra: true },
      staging: { kind: "staging", action: "plan", extra: false },
      extra: { ...valid, action: "smoke", extra: true },
    }
  ),
  reached: (p, trace) => {
    const refused = trace[0]?.value === "ReleaseError";

    return hits(
      !refused && "accepted",
      !refused && p.yes === "--yes" && "explicit",
      !refused && p.yes === "-- --yes" && "forwarded",
      refused && p.action === "plan" && Boolean(p.yes) && "misplaced",
      refused && p.action === "destroy" && "destroy",
      refused && p.kind === "preview" && "preview",
      refused && p.kind === "staging" && "staging",
      refused && p.extra && "extra"
    );
  },
  model: (p) =>
    p.kind === "production" &&
    !p.extra &&
    (!p.yes || p.action === "deploy") &&
    ["deploy", "plan", "smoke"].includes(p.action)
      ? [p.action, "production", Boolean(p.yes)]
      : "ReleaseError",
  async driver(p, observe) {
    const args: string[] = [p.action, p.kind];

    if (p.yes) {
      args.push(...p.yes.split(" "));
    }

    if (p.extra) {
      args.push("rooms");
    }

    const value = await Effect.runPromise(
      releases.pipe(
        Effect.flatMap(({ resolveRelease }) =>
          resolveRelease(args).pipe(
            Effect.match({
              onFailure: (error) =>
                Redacted.isRedacted(error.cause) &&
                error.message.includes("production")
                  ? error._tag
                  : "invalid diagnostic",
              onSuccess: (r) => [r.action, r.target.stage, r.confirmed],
            })
          )
        )
      )
    ).catch(rejected);

    observe("result", value);
  },
  ...compare("stage admission", "preview", ["deploy", "production", false]),
});

// Change fingerprints only after the named command. A later publish or
// verification step then leaves an extra entry even if it ultimately fails.
const rehearsal = (
  journal: unknown[],
  drift: string,
  after: number,
  returned = () => false
) => {
  let step = 0;

  const fingerprint = (name: string) =>
    Effect.sync(() => {
      journal.push(name);

      return drift === name && (step >= after || returned())
        ? "changed"
        : "initial";
    });

  const checks: typeof workspace = {
    source: fingerprint("source"),
    build: fingerprint("build"),
    stack: Effect.sync(() => {
      journal.push("stack");
      step += 1;
    }),
    run: (args, env) =>
      Effect.sync(() => {
        journal.push([args, env ?? {}]);
        step += 1;
      }),
  };

  return checks;
};

const drift = fc.constantFrom("none", "source", "build");
const deploy = { action: "deploy", drift: "none" } as const;

oracleProperty({
  id: "release-commands",
  owns: [
    "src/deployment/release.ts#runRelease",
    "src/deployment/verification.ts#prepare",
  ],
  law: {
    statement:
      "Only deploy builds and plans before publishing unchanged outputs, passing --yes exactly for unattended or explicitly confirmed deploys; standalone actions run just their own command.",
    authority: `${releaseDocs}; test/release.test.ts: smoke and plan`,
    limits:
      "Successful scripts, production target, simulated fingerprint drift.",
  },
  ...campaign(
    fc.record({
      action: fc.constantFrom("deploy", "smoke", "plan"),
      drift,
      interactive: fc.boolean(),
      yes: fc.boolean(),
    }),
    {
      deploy: { ...deploy, interactive: true, yes: false },
      confirmed: { ...deploy, interactive: true, yes: true },
      unattended: { ...deploy, interactive: false, yes: false },
      source: { ...deploy, drift: "source" },
      output: { ...deploy, drift: "build" },
      plan: { action: "plan" },
      smoke: { action: "smoke" },
    }
  ),
  reached: (p, trace) => {
    const value = trace[0]?.value;

    if (!journalTrace(value)) {
      return [];
    }

    const last = value.journal.at(-1);

    if (value.decision === "VerificationError") {
      return hits(last === "source" && "source", last === "build" && "output");
    }

    if (!commandEntry(last)) {
      return [];
    }

    const [args] = last;

    return hits(
      args[0] === "smoke" ? "smoke" : args[6],
      args.includes("--yes") && (p.interactive ? "confirmed" : "unattended")
    );
  },
  model: (p) => {
    const name = "production";

    const command = (action: string, ...flags: string[]) => [
      [
        "varlock",
        "run",
        "--",
        "bun",
        "run",
        "alchemy",
        action,
        "--stage",
        name,
        ...flags,
      ],
      {},
    ];

    if (p.action !== "deploy") {
      return {
        decision: "ok",
        journal: [
          p.action === "smoke" ? [["smoke", name], {}] : command(p.action),
        ],
      };
    }

    const journal: unknown[] = [
      "source",
      [["--cwd", "../..", "build"], {}],
      "build",
      command("plan"),
      "source",
    ];

    if (p.drift !== "source") {
      journal.push("build");
    }

    if (p.drift === "none") {
      journal.push(
        p.interactive && !p.yes ? command("deploy") : command("deploy", "--yes")
      );
    }

    return {
      journal,
      decision: p.drift === "none" ? "ok" : "VerificationError",
    };
  },
  async driver(p, observe) {
    const journal: unknown[] = [];

    const decision = await Effect.runPromise(
      releases.pipe(
        Effect.flatMap(({ resolveRelease, runRelease }) =>
          resolveRelease(
            p.action === "deploy" && p.yes
              ? ["deploy", "production", "--yes"]
              : [p.action, "production"]
          ).pipe(
            Effect.flatMap((r) =>
              result(
                runRelease(r, rehearsal(journal, p.drift, 2), p.interactive)
              )
            )
          )
        ),
        Effect.provide([BunServices.layer, Digest.layerWebCrypto])
      )
    ).catch(rejected);

    observe("result", { decision, journal });
  },
  ...compare("publish barrier", "deploy", {
    decision: "ok",
    journal: ["deploy"],
  }),
});

const verificationSteps = (all: boolean) => [
  [["--cwd", "../..", "check"], {}],
  [["--cwd", "../..", "test:oracles"], { ORACLE_SEED: "42" }],
  "stack",
  [["--cwd", "../..", "tools/mutation.ts", all ? "--all" : "--changed"], {}],
];

// The same argv boundary must route verification, credential administration,
// and release actions before any child process is allowed to start.
const cliInvocations = [
  "verify",
  "verify extra",
  "verify --all",
  "verify --all extra",
  "profile list",
  "plan production",
] as const;

oracleProperty({
  id: "release-dispatch",
  owns: ["src/deployment/release.ts"],
  law: {
    statement:
      "Every release invocation routes exactly one action. Only verify with optional --all runs the offline suite, profile forwards its arguments to Alchemy, and a release announces its target before executing.",
    authority: `${releaseDocs}; README.md: Before deployment and Cloudflare profile administration`,
    limits:
      "The argv and workspace boundaries, not Bun process launch, OS signals, or real child processes.",
  },
  histories: {
    enumerated: cliInvocations,
    states: ["verified", "all", "invalid", "profile", "plan"],
  },
  reached: (_, trace) => {
    const value = trace[0]?.value;

    if (!journalTrace(value)) {
      return [];
    }

    const [first] = value.journal;

    if (first === "source") {
      return [
        value.journal.some(
          (entry) => commandEntry(entry) && entry[0].includes("--all")
        )
          ? "all"
          : "verified",
      ];
    }

    if (commandEntry(first)) {
      return ["profile"];
    }

    if (first === undefined) {
      return ["invalid"];
    }

    return ["plan"];
  },
  model: (command) => {
    if (command === "verify extra" || command === "verify --all extra") {
      return { decision: "ReleaseError", journal: [] };
    }

    if (command === "profile list") {
      return {
        decision: "ok",
        journal: [[["alchemy", "profile", "list"], {}]],
      };
    }

    if (command === "plan production") {
      return {
        decision: "ok",
        journal: [
          "plan production  https://wordrally.devryan.io",
          [
            [
              "varlock",
              "run",
              "--",
              "bun",
              "run",
              "alchemy",
              "plan",
              "--stage",
              "production",
            ],
            {},
          ],
        ],
      };
    }

    const journal: unknown[] = [
      "source",
      [["--cwd", "../..", "build", "--force"], {}],
      "build",
    ];

    for (const phase of verificationSteps(command === "verify --all")) {
      journal.push(phase, "source", "build");
    }

    journal.push("Word Rally verification passed.");

    return { decision: "ok", journal };
  },
  async driver(command, observe) {
    const journal: unknown[] = [];
    const argv = ["bun", "release.ts", ...command.split(" ")];

    const decision = await Effect.runPromise(
      releases.pipe(
        Effect.flatMap(({ releaseCommand }) =>
          result(releaseCommand(argv, rehearsal(journal, "none", 0)))
        ),
        Effect.updateService(Console.Console, (c) => ({
          assert: c.assert.bind(c),
          clear: c.clear.bind(c),
          count: c.count.bind(c),
          countReset: c.countReset.bind(c),
          debug: c.debug.bind(c),
          dir: c.dir.bind(c),
          dirxml: c.dirxml.bind(c),
          error: c.error.bind(c),
          group: c.group.bind(c),
          groupCollapsed: c.groupCollapsed.bind(c),
          groupEnd: c.groupEnd.bind(c),
          info: c.info.bind(c),
          log: (...args: readonly unknown[]) => {
            journal.push(...args);
          },
          table: c.table.bind(c),
          time: c.time.bind(c),
          timeEnd: c.timeEnd.bind(c),
          timeLog: c.timeLog.bind(c),
          trace: c.trace.bind(c),
          warn: c.warn.bind(c),
        }))
      )
    ).catch(rejected);

    observe("result", { decision, journal });
  },
  check: (_, trace, expected) =>
    differs("result", "dispatch", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "ignore an excess argument",
      law: "dispatch",
      history: { enumerated: 1 },
      corrupt: () => [
        { checkpoint: "result", value: { decision: "ok", journal: [] } },
      ],
    },
  ],
});

oracleProperty({
  id: "verification-drift",
  owns: ["src/deployment/verification.ts#verify"],
  law: {
    statement:
      "For every verification, force only the build, check, run oracles with seed 42, exercise the stack and mutate changed scopes (all on request), rejecting source or output drift after every phase.",
    authority: "README.md: Before deployment; test/release.test.ts",
    limits:
      "Injected fingerprints and successful command exits; no filesystem or digest algorithms.",
  },
  ...campaign(
    fc.record({
      drift,
      all: fc.boolean(),
      after: fc.integer({ min: 2, max: 6 }),
    }),
    {
      stable: { drift: "none" },
      ...Object.fromEntries(
        [2, 3, 4, 5, 6].flatMap((after) =>
          ["source", "build"].map((name) => [
            name + after,
            { drift: name, after },
          ])
        )
      ),
    }
  ),
  reached: (_p, trace) => {
    const value = trace[0]?.value;

    if (!journalTrace(value)) {
      return [];
    }

    const last = value.journal.at(-1);
    const reads = value.journal.filter((entry) => entry === "source").length;

    return hits(
      value.decision === "ok" && reads === 6 && "stable",
      value.decision === "VerificationError" &&
        Predicate.isString(last) &&
        last + reads
    );
  },
  model: (p) => {
    const journal: unknown[] = [
      "source",
      [["--cwd", "../..", "build", "--force"], {}],
      "build",
    ];

    for (const [i, phase] of verificationSteps(p.all).entries()) {
      journal.push(phase, "source");
      const changed = p.drift !== "none" && i + 2 === p.after;

      if (!(changed && p.drift === "source")) {
        journal.push("build");
      }

      if (changed) {
        break;
      }
    }

    // A caller may recheck the same fingerprints after verify returns.
    if (p.drift === "none" || p.after === 6) {
      journal.push("source");

      if (p.drift !== "source") {
        journal.push("build");
      }
    }

    return {
      journal,
      decision: p.drift === "none" ? "ok" : "VerificationError",
    };
  },
  async driver(p, observe) {
    const journal: unknown[] = [];

    let returned = false;
    const checks = rehearsal(journal, p.drift, p.after, () => returned);

    const decision = await Effect.runPromise(
      result(
        Effect.suspend(() => verify(checks, p.all)).pipe(
          Effect.flatMap((guard) => {
            returned = true;

            return guard.unchanged;
          })
        )
      ).pipe(Effect.provide([BunServices.layer, Digest.layerWebCrypto]))
    ).catch(rejected);

    observe("result", { journal, decision });
  },
  ...compare("verification barriers", "stable", {
    decision: "ok",
    journal: ["stack"],
  }),
});

// Hold the watch open: completing a finite stream can flush debounce early.
// Sample 249 and 250 ms after the second edit and at the first deadline.
const { Update } = Data.taggedEnum<FileSystem.WatchEvent>();

const windowsPaths = {
  relativeWindows: ".\\foo.ts",
  hiddenWindows: "src\\.cache\\foo.ts",
  dependencyWindows: "src\\node_modules\\foo.ts",
  nearDependency: "node_modules-old\\foo.ts",
  nearNested: "src/node_modules2/foo.ts",
};

const edit = { failure: false, path: "foo.ts", gap: 100 } as const;

oracleProperty({
  id: "recursive-changes",
  owns: ["src/local/changes.ts#changes"],
  law: {
    statement:
      "For every watched root only the last eligible edit after 250 quiet milliseconds reloads; ./ is relative and hidden or dependency segments anywhere are excluded. A failed watch reports LocalError.",
    authority:
      "README.md: watch sources; test/changes.test.ts and local reload contract",
    limits:
      "Two updates less than 250ms apart; no absolute paths, symlinks, or simultaneous deadline races.",
  },
  ...campaign(
    fc.record({
      failure: fc.boolean(),
      root: fc.constantFrom(
        "src",
        "../core/src",
        "../../apps/web/src",
        "../../apps/web/artwork/experiments"
      ),
      path: fc.constantFrom(
        "foo.ts",
        "./foo.ts",
        ...Object.values(windowsPaths),
        "a/.git/x.ts",
        "a/node_modules/x.ts",
        "node_modules/x.ts",
        ".cache/x.ts",
        "a/x.css",
        "x.svg",
        "x.webp",
        "x.html",
        "x.md"
      ),
      gap: fc.integer({ min: 1, max: 249 }),
    }),
    {
      edit,
      failedWatch: { failure: true },
      ...Object.fromEntries(
        Object.entries(windowsPaths).map(([name, path]) => [
          name,
          { path, failure: false },
        ])
      ),
      relative: { failure: false, path: "./foo.ts" },
      hidden: { failure: false, path: "a/.git/x.ts" },
      dependency: { failure: false, path: "a/node_modules/x.ts" },
      ignored: { failure: false, path: "x.md" },
      stylesheet: { failure: false, path: "a/x.css" },
      vector: { failure: false, path: "x.svg" },
      artwork: { failure: false, path: "x.webp" },
      markup: { failure: false, path: "x.html" },
      cache: { failure: false, path: ".cache/x.ts" },
      library: { failure: false, path: "node_modules/x.ts" },
      boundary: { ...edit, gap: 249 },
    }
  ),
  reached: (p, trace) => {
    const value = trace[0]?.value;

    if (value === "LocalError") {
      return ["failedWatch"];
    }

    if (!Schema.is(Schema.Array(Schema.Array(Schema.String)))(value)) {
      return [];
    }

    const last = value.at(-1)?.[0];

    if (last === "first.ts") {
      return hits(
        namedValue(windowsPaths, p.path),
        namedValue(
          {
            hidden: "a/.git/x.ts",
            dependency: "a/node_modules/x.ts",
            ignored: "x.md",
            cache: ".cache/x.ts",
            library: "node_modules/x.ts",
          },
          p.path
        )
      );
    }

    if (last !== p.path) {
      return [];
    }

    return hits(
      namedValue(windowsPaths, last),
      namedValue(
        {
          edit: "foo.ts",
          relative: "./foo.ts",
          stylesheet: "a/x.css",
          vector: "x.svg",
          artwork: "x.webp",
          markup: "x.html",
        },
        last
      ),
      p.gap === 249 && value[1]?.length === 0 && "boundary"
    );
  },
  model: (p) => {
    if (p.failure) {
      return "LocalError";
    }

    const segments = p.path
      .replaceAll("\\", "/")
      .split("/")
      .filter((s) => s !== ".");

    const accepted =
      segments.every((s) => !s.startsWith(".") && s !== "node_modules") &&
      /\.(?:ts|css|svg|webp|html)$/u.test(p.path);

    return accepted
      ? [[], [], [p.path]]
      : [["first.ts"], ["first.ts"], ["first.ts"]];
  },
  async driver(p, observe) {
    const scheduler = new Scheduler.MixedScheduler();
    const dispatcher = scheduler.makeDispatcher();

    const samples = await Effect.runPromise(
      Effect.gen(function* watch() {
        const { changes } = yield* watcher;

        // Drain runnable stream fibers before advancing the next virtual deadline.
        const drain = Effect.sync(() => {
          dispatcher.flush();
        });

        const queue = yield* Queue.unbounded<FileSystem.WatchEvent>();
        const paths: string[] = [];
        let failure: string | undefined;
        yield* changes.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              paths.push(event.path);
            })
          ),
          Effect.catch((error) =>
            Effect.sync(() => {
              failure = error._tag;
            })
          ),
          Effect.provide(
            FileSystem.layerNoop({
              watch: (root, opts) => {
                if (root !== p.root || opts?.recursive !== true) {
                  return Stream.never;
                }

                return p.failure
                  ? FileSystem.makeNoop({}).watch(root)
                  : Stream.fromQueue(queue);
              },
            })
          ),
          Effect.forkScoped({ startImmediately: true })
        );
        yield* Queue.offer(queue, Update({ path: "first.ts" }));
        yield* drain;
        yield* TestClock.adjust(p.gap);
        yield* drain;
        yield* Queue.offer(queue, Update({ path: p.path }));
        yield* drain;
        yield* TestClock.adjust(250 - p.gap);
        yield* drain;
        const first = [...paths];
        yield* TestClock.adjust(p.gap - 1);
        yield* drain;
        const second = [...paths];
        yield* TestClock.adjust(1);
        yield* drain;

        return failure ?? [first, second, [...paths]];
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
      {
        scheduler: {
          executionMode: scheduler.executionMode,
          shouldYield: (fiber) => scheduler.shouldYield(fiber),
          makeDispatcher: () => dispatcher,
        },
      }
    ).catch(rejected);

    observe("result", samples);
  },
  ...compare("quiet window", "edit", [[], [], []]),
});

// Numeric ranges, not a prefix expression, define private IPv4 space.
const addressPair = Schema.is(
  Schema.Tuple([Schema.UndefinedOr(Schema.String), Schema.String])
);

const firstAddress = (pair: Observation["value"]) =>
  addressPair(pair) ? pair[0] : undefined;

const wifi = {
  name: "Wi-Fi",
  internal: false,
  extra: false,
  override: false,
  prefix: "172.16",
} as const;

const virtualNames = [
  "VirtualBox",
  "vEthernet",
  "Docker",
  "VMware",
  "WSL",
  "Tailscale",
  "utun0",
];

const adapter = (address: string, internal: boolean) => ({
  address,
  internal,
  family: "IPv4" as const,
  netmask: "255.255.255.0",
  cidr: `${address}/24`,
  mac: "00:11:22:33:44:55",
});

oracleProperty({
  id: "lan-selection",
  owns: ["src/local/site.ts#selectLan", "src/local/site.ts#lanAddress"],
  law: {
    statement:
      "Only one eligible external RFC1918 address can be selected, with an explicit match required to use a virtual adapter. The configured host must agree or fail with LocalError.",
    authority: localDocs,
    limits:
      "Valid IPv4 addresses and known adapter families; no malformed OS records or duplicate IPs.",
  },
  ...campaign(
    fc.record({
      name: fc.constantFrom("Wi-Fi", ...virtualNames),
      prefix: fc.constantFrom(
        "172.15",
        "172.16",
        "172.20",
        "172.31",
        "172.32",
        "10.2",
        "192.168",
        "192.169",
        "203.0"
      ),
      n: fc.integer({ min: 1, max: 254 }),
      internal: fc.boolean(),
      extra: fc.boolean(),
      override: fc.constantFrom(true, false, "absent"),
    }),
    {
      wifi,
      unmatched: { ...wifi, extra: true, override: "absent" },
      virtualOnlyExcluded: { ...wifi, name: "Docker", extra: true },
      publicOverride: { ...wifi, prefix: "203.0", override: true },
      internalOverride: { ...wifi, internal: true, override: true },
      lowerOutside: { ...wifi, prefix: "172.15" },
      ten: { ...wifi, prefix: "10.2" },
      home: { ...wifi, prefix: "192.168" },
      upper: { ...wifi, prefix: "172.31" },
      outside: { ...wifi, prefix: "172.32" },
      ambiguous: { ...wifi, extra: true },
      selected: { ...wifi, extra: true, override: true },
      loopback: { ...wifi, internal: true },
      virtualOverride: { ...wifi, name: "Docker", override: true },
      ...Object.fromEntries(
        virtualNames.map((name) => [name, { ...wifi, name }])
      ),
    },
    100
  ),
  reached: (p, trace) => {
    const pair = trace[0]?.value;
    const value = firstAddress(pair);

    if (value === "10.1.0.2") {
      return hits(p.name !== "Wi-Fi" && "virtualOnlyExcluded");
    }

    if (Predicate.isString(value)) {
      return hits(
        p.override === true && p.extra && "selected",
        p.override === true && p.name !== "Wi-Fi" && "virtualOverride",
        namedValue(
          { wifi: "172.16", home: "192.168", ten: "10.2", upper: "172.31" },
          value.split(".").slice(0, 2).join(".")
        )
      );
    }

    return hits(
      p.override === "absent" && "unmatched",
      p.internal && (p.override === true ? "internalOverride" : "loopback"),
      p.override === true && p.prefix === "203.0" && "publicOverride",
      p.override === false && p.extra && "ambiguous",
      p.override === false && p.name !== "Wi-Fi" && p.name,
      p.prefix === "172.15" && "lowerOutside",
      p.prefix === "172.32" && "outside"
    );
  },
  model: (p) => {
    const privateIp = [
      "172.16",
      "172.20",
      "172.31",
      "10.2",
      "192.168",
    ].includes(p.prefix);

    const choices = [];

    if (
      privateIp &&
      !p.internal &&
      p.override !== "absent" &&
      (p.override === true || p.name === "Wi-Fi")
    ) {
      choices.push(`${p.prefix}.0.${p.n}`);
    }

    if (p.extra && p.override === false) {
      choices.push("10.1.0.2");
    }

    const host = choices.length === 1 ? choices[0] : undefined;

    return [host, host ?? "LocalError"];
  },
  async driver(p, observe) {
    const ip = `${p.prefix}.0.${p.n}`;
    const requested = p.override === "absent" ? "10.9.8.7" : ip;

    try {
      const interfaces = {
        [p.name]: [adapter(ip, p.internal)],
        ethernet: p.extra ? [adapter("10.1.0.2", false)] : undefined,
      };

      const override = p.override === false ? undefined : requested;

      const host = await Effect.runPromise(
        lanAddress(() => interfaces).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown(
                override !== undefined && override !== ""
                  ? { WORD_RALLY_LAN_IP: override }
                  : {}
              )
            )
          ),
          Effect.catchTag("LocalError", () => Effect.succeed("LocalError"))
        )
      );

      observe("result", [selectLan(interfaces, override), host]);
    } catch (error) {
      observe("result", rejected(error));
    }
  },
  ...compare("unique interface", "wifi", [undefined, "LocalError"]),
});
