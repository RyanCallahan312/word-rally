/**
 * These guards decide whether a stage can bind, publish and pass smoke,
 * and when a local site can reload or serve. We check returns and the
 * requests, commands and files exposed along the way.
 *
 * ```
 * checkHostname(target) // → only the owned domain or proven NXDOMAIN
 * verifyGateway(target) // → healthy production or five Access challenges
 * runRelease(release) // → deploy only after an unchanged plan
 * dockerEnvironment() // → Linux engine unless explicitly configured
 * selectLan(interfaces) // → one eligible private address or undefined
 * site(connection, port, false) // → only local reads of listed assets
 * ```
 *
 * What if the Worker owns the right hostname but also another on page two?
 * Deploy replaces the whole list. Both views must be complete, agree and
 * belong to the active account zone. For every empty pair guardHostname
 * requires untruncated NXDOMAIN, not merely no A records.
 * For each anonymous nonproduction probe isAccessLogin requires a real
 * HTTPS Access tenant redirect for this stage, regardless of query.
 * Production instead owes healthy JSON from /health.
 *
 * Only bare verify starts verification; profile forwards its arguments to Alchemy.
 * For every release resolveRelease validates previews before execution and
 * requires an explicit preview for destruction. Deploy builds, plans and
 * rechecks fingerprints before publishing. Full verification guards each
 * of check, seed-42 oracles, stack and mutation. Windows deploy shares
 * engine settings across plan and publish; a Windows daemon cannot build
 * Linux images.
 *
 * For every recursive watch a ./ prefix is harmless but any hidden or
 * dependency directory excludes an edit. Only the last eligible change
 * survives 250 quiet milliseconds. For every LAN selection only a unique
 * non-internal RFC1918 adapter qualifies; virtual adapters need an override.
 *
 * Generated provider facts predict decisions; a command journal exposes
 * ordering and virtual time separates silence from delivery.
 * For every static request Host and read method must authorize the file.
 * A memory server records actual file access. Fingerprint bytes,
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
  Layer,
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
import {
  Headers,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
  HttpPlatform,
} from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import { TestClock } from "effect/testing";
import * as fc from "fast-check";

import { isAccessLogin } from "../src/cloudflare/access.ts";
import { checkHostname, guardHostname } from "../src/cloudflare/host.ts";
import { verifyGateway } from "../src/deployment/smoke.ts";
import { targetFor } from "../src/deployment/target.ts";
import { verify } from "../src/deployment/verification.ts";
import type { workspace } from "../src/deployment/verification.ts";
import { Local } from "../src/local/session.ts";
import { selectLan, site } from "../src/local/site.ts";
import { CommandError } from "../src/platform/command.ts";
import { dockerEnvironment } from "../src/platform/docker.ts";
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

const gitTrace = Schema.is(
  Schema.Struct({
    commands: Schema.Array(Schema.Array(Schema.String)),
    release: Schema.Unknown,
  })
);

const commandEntry = Schema.is(
  Schema.Tuple([Schema.Array(Schema.String), Schema.Unknown])
);

const namedValue = (values: Record<string, string>, value: string) =>
  Object.entries(values).find(([, v]) => v === value)?.[0];

// Compare each decision with its ordered journal as one observation.
const compare = <Wrong>(law: string, constructed: string, wrong: Wrong) => ({
  check: <P, T>(_plan: P, trace: readonly Observation[], expected: T) =>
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

const cloud = "README.md: Cloud deployments / Cloudflare Access";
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
  hostname: "staging-wordrally.devryan.io",
  service: "wordrally-staging",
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
      targetFor("staging").pipe(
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
      targetFor("staging").pipe(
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

// Generate URL components, not the parsed predicates used by the recognizer.
// RFC 1035 §2.3.4: three 63-byte labels plus one 40-byte label,
// separators and the Access suffix occupy 255 bytes on the DNS wire.
const longest = [
  ...Array.from({ length: 3 }, () => "a".repeat(63)),
  "b".repeat(40),
].join(".");

const tenants = {
  nested: "one.team-2",
  interiorDot: "one..team",
  leadingHyphen: "-one.team",
  trailingHyphen: "one-.team",
  underscore: "one_team",
  longLabel: "a".repeat(64),
  longest,
  overflow: `${longest}b`,
};

const login = {
  status: 302,
  scheme: "https",
  auth: "",
  tenant: "team",
  port: "",
  suffix: "",
  domain: "cloudflareaccess.com",
} as const;

oracleProperty({
  id: "access-login",
  owns: ["src/cloudflare/access.ts#isAccessLogin"],
  law: {
    statement:
      "Only a 302 HTTPS login for the exact host on a nonempty Access tenant without credentials or nonstandard port qualifies, independent of query.",
    authority: cloud,
    limits:
      "ASCII tenants, URL default port normalization; no IDNA or encoded path equivalence.",
  },
  ...campaign(
    fc.record({
      status: fc.constantFrom(302, 301, 200, 307),
      scheme: fc.constantFrom("https", "http", ""),
      auth: fc.constantFrom("", "u@", "u:p@"),
      tenant: fc.constantFrom(
        "team",
        "",
        " .team",
        ".team",
        ...Object.values(tenants)
      ),
      port: fc.constantFrom("", ":443", ":8443", ":bad"),
      suffix: fc.constantFrom("", "/", "x"),
      domain: fc.constantFrom(
        "cloudflareaccess.com",
        "cloudflareaccess.com.example"
      ),
      query: fc.string(),
      n: fc.nat(),
    }),
    {
      login,
      ...Object.fromEntries(
        Object.entries(tenants).map(([name, tenant]) => [
          name,
          { ...login, tenant },
        ])
      ),
      defaultPort: { ...login, port: ":443" },
      otherPort: { ...login, port: ":8443" },
      emptyTenant: { ...login, tenant: "" },
      leadingDot: { ...login, tenant: ".team" },
      credentials: { ...login, auth: "u@" },
      wrongHost: { ...login, suffix: "x" },
      wrongStatus: { ...login, status: 307 },
      plain: { ...login, scheme: "http" },
      lookalike: { ...login, domain: "cloudflareaccess.com.example" },
    },
    100
  ),
  reached: (p, trace) => {
    const value = trace[0]?.value;
    const tenant = namedValue(tenants, p.tenant);

    if (value === true) {
      return hits(
        p.port === ":443" && "defaultPort",
        p.tenant === "team" && "login",
        tenant
      );
    }

    return hits(
      tenant,
      p.status !== 302 && "wrongStatus",
      p.scheme === "http" && "plain",
      p.auth !== "" && "credentials",
      p.port === ":8443" && "otherPort",
      p.tenant === "" && "emptyTenant",
      p.tenant === ".team" && "leadingDot",
      p.suffix !== "" && "wrongHost",
      p.domain !== login.domain && "lookalike"
    );
  },
  model: (p) =>
    p.status === 302 &&
    p.scheme === "https" &&
    !p.auth &&
    ["team", tenants.nested, longest].includes(p.tenant) &&
    ["", ":443"].includes(p.port) &&
    !p.suffix &&
    p.domain === "cloudflareaccess.com",
  driver(p, observe) {
    const host = `stage${p.n}.example`;
    observe(
      "result",
      isAccessLogin(
        host,
        p.status,
        `${p.scheme}://${p.auth}${p.tenant}.${p.domain}${p.port}/cdn-cgi/access/login/${host}${p.suffix}?${p.query}`
      )
    );
  },
  ...compare("tenant", "login", false),
});

const probes = [
  "GET /health",
  "GET /",
  "GET /app.js",
  "POST /api/rooms",
  "GET /api/rooms/ABCD/socket",
];

const stage = { stage: "staging", fail: 0 } as const;

oracleProperty({
  id: "gateway-smoke",
  owns: ["src/deployment/smoke.ts#verifyGateway"],
  law: {
    statement:
      "Every protected route including a complete WebSocket handshake must challenge anonymous traffic, stopping on first failure; public health instead requires successful healthy JSON.",
    authority: `${releaseDocs}; RFC 6455 §4.1 handshake fields`,
    limits:
      "Five routes and one failing response at a time; no deployed actor or network timeout.",
  },
  ...campaign(
    fc.record({
      stage: fc.constantFrom("staging", "preview-rooms", "production"),
      fail: fc.integer({ min: 0, max: 5 }),
      fault: fc.constantFrom("status", "body", "location"),
    }),
    {
      all: stage,
      preview: { ...stage, stage: "preview-rooms" },
      healthy: { stage: "production", fail: 0 },
      unhealthy: { stage: "production", fail: 1, fault: "body" },
      down: { stage: "production", fail: 1, fault: "status" },
      ...Object.fromEntries(
        probes.map((path, i) => [path, { ...stage, fail: i + 1 }])
      ),
    }
  ),
  reached: (p, trace) => {
    const value = trace[0]?.value;

    if (!requestsTrace(value)) {
      return [];
    }

    const last = value.requests.at(-1)?.[0];

    if (p.stage === "production") {
      return hits(
        value.decision === "ok" && "healthy",
        value.decision === "SmokeError" && p.fault === "status" && "down",
        value.decision === "SmokeError" && p.fault === "body" && "unhealthy"
      );
    }

    if (value.decision === "SmokeError" && Predicate.isString(last)) {
      return [last];
    }

    return hits(
      value.requests.length === 5 && (p.stage === "staging" ? "all" : "preview")
    );
  },
  model: (p) => {
    const prod = p.stage === "production";
    const origin = `https://${{ production: "wordrally", staging: "staging-wordrally", "preview-rooms": "rooms-preview-wordrally" }[p.stage]}.devryan.io`;

    return {
      decision: p.fail ? "SmokeError" : "ok",
      requests: probes
        .slice(0, prod ? 1 : p.fail || 5)
        .map((path, i) => [
          path,
          origin,
          "manual",
          "text/html",
          prod ? null : origin,
          i === 4 ? "websocket" : null,
          i === 4 ? "upgrade" : null,
          i === 4 ? "13" : null,
          i === 4 ? 16 : null,
        ]),
    };
  },
  async driver(p, observe) {
    const requests: unknown[] = [];

    const decision = await Effect.runPromise(
      targetFor(p.stage).pipe(
        Effect.flatMap((t) =>
          result(verifyGateway(t)).pipe(
            Effect.provide(
              httpFixture((req) => {
                const url = new URL(req.url);
                const key = req.headers.get("sec-websocket-key");
                requests.push([
                  `${req.method} ${url.pathname}`,
                  url.origin,
                  req.redirect,
                  ...["accept", "origin", "upgrade"].map((k) =>
                    req.headers.get(k)
                  ),
                  req.headers.get("connection")?.toLowerCase() ?? null,
                  req.headers.get("sec-websocket-version"),
                  key ? atob(key).length : null,
                ]);

                const bad = t.isProduction
                  ? p.fail !== 0
                  : p.fail === requests.length;

                if (t.isProduction) {
                  return Response.json(
                    { ok: !bad || p.fault === "status" },
                    { status: bad && p.fault === "status" ? 503 : 200 }
                  );
                }

                return new Response(null, {
                  status: bad && p.fault === "status" ? 200 : 302,
                  headers: {
                    location: `https://team.cloudflareaccess.com/cdn-cgi/access/login/${bad && p.fault !== "status" ? "other" : t.hostname}`,
                  },
                });
              })
            )
          )
        ),
        Effect.provide(Digest.layerWebCrypto)
      )
    ).catch(rejected);

    observe("result", { decision, requests });
  },
  ...compare("probe matrix", "all", { decision: "ok", requests: [] }),
});

// Preview safety is visible before any script: Git checks a name but never
// switches the checkout. Simple labels avoid sharing the slug implementation.
const preview = {
  excess: false,
  action: "deploy",
  kind: "preview",
  branch: "rooms",
} as const;

oracleProperty({
  id: "release-arguments",
  owns: ["src/deployment/release.ts"],
  law: {
    statement:
      "Every valid action resolves its stage, checking Git only for previews; destroy requires an explicit preview and invalid shapes execute nothing. Release errors redact their cause.",
    authority: releaseDocs,
    limits:
      "Simple lowercase labels, one Git-rejected ref and option-like names; hashing belongs to target.",
  },
  ...campaign(
    fc.record({
      action: fc.constantFrom("deploy", "plan", "destroy", "smoke", "other"),
      kind: fc.constantFrom("production", "preview", "staging", "prod"),
      excess: fc.boolean(),
      branch: fc.constantFrom(undefined, "rooms", "-bad", "../bad", ""),
      current: fc.constantFrom("topic", "", "-bad"),
      n: fc.nat(),
    }),
    {
      explicit: preview,
      extraArgument: { ...preview, excess: true },
      current: { ...preview, branch: undefined, current: "topic" },
      detached: { ...preview, branch: undefined, current: "" },
      currentOption: { ...preview, branch: undefined, current: "-bad" },
      emptyBranch: { ...preview, branch: "" },
      destroy: { ...preview, action: "destroy" },
      implicitDestroy: { ...preview, action: "destroy", branch: undefined },
      badRef: { ...preview, branch: "../bad" },
      option: { ...preview, branch: "-bad" },
      production: {
        excess: false,
        action: "plan",
        kind: "production",
        branch: undefined,
      },
    }
  ),
  reached: (p, trace) => {
    const value = trace[0]?.value;

    if (!gitTrace(value)) {
      return [];
    }

    const commands = new Set(value.commands.map(([, verb]) => verb));
    const current = commands.has("branch");
    const checked = commands.has("check-ref-format");

    if (Schema.is(Schema.Array(Schema.String))(value.release)) {
      return hits(
        checked && (current ? "current" : "explicit"),
        value.release[0] === "destroy" && "destroy",
        value.release[1] === "production" && "production"
      );
    }

    if (
      !Schema.is(
        Schema.Struct({
          tag: Schema.Literal("ReleaseError"),
          redacted: Schema.Literal(true),
        })
      )(value.release)
    ) {
      return [];
    }

    if (current) {
      return [p.current === "" ? "detached" : "currentOption"];
    }

    if (checked) {
      return ["badRef"];
    }

    return hits(
      p.branch !== undefined && p.excess && "extraArgument",
      p.branch === undefined && p.action === "destroy" && "implicitDestroy",
      p.branch === "" && "emptyBranch",
      p.branch === "-bad" && "option"
    );
  },
  model: (p) => {
    const commands: string[][] = [];
    const pr = p.kind === "preview";
    const explicit = p.branch !== undefined;

    const invalid = {
      commands,
      release: {
        tag: "ReleaseError",
        message:
          "Choose plan, deploy, or smoke for production, staging, or preview. Destroy requires an explicit preview branch.",
        redacted: true,
      },
    };

    if (
      (p.excess && explicit) ||
      p.action === "other" ||
      p.kind === "prod" ||
      (p.action === "destroy" && !(pr && explicit)) ||
      (explicit && (!pr || !p.branch || p.branch.startsWith("-")))
    ) {
      return invalid;
    }

    const branch =
      p.branch ?? (p.current === "topic" ? `topic${p.n}` : p.current);

    if (pr) {
      if (!explicit) {
        commands.push(["git", "branch", "--show-current"]);
      }

      invalid.release.message =
        "Specify a valid Git branch name for the preview.";

      if (!branch || branch.startsWith("-")) {
        return invalid;
      }

      commands.push(["git", "check-ref-format", "--branch", branch]);

      if (branch.includes("..")) {
        return invalid;
      }
    }

    return { commands, release: [p.action, pr ? `preview-${branch}` : p.kind] };
  },
  async driver(p, observe) {
    const commands: string[][] = [];

    const args: string[] = [p.action, p.kind];

    if (p.branch !== undefined) {
      args.push(p.branch);

      if (p.excess) {
        args.push("extra");
      }
    }

    const release = await Effect.runPromise(
      releases.pipe(
        Effect.flatMap(({ resolveRelease }) =>
          resolveRelease(args, (command, argv) => {
            commands.push([command, ...argv]);

            return argv.includes("../bad")
              ? Effect.fail(
                  new CommandError({ command, message: "invalid ref" })
                )
              : Effect.succeed(
                  p.current === "topic" ? `topic${p.n}` : p.current
                );
          }).pipe(
            Effect.match({
              onFailure: (e) =>
                Predicate.isTagged(e, "ReleaseError")
                  ? {
                      tag: e._tag,
                      message: e.message,
                      redacted: Redacted.isRedacted(e.cause),
                    }
                  : e._tag,
              onSuccess: (r) => [r.action, r.target.stage],
            })
          )
        ),
        Effect.provide([BunServices.layer, Digest.layerWebCrypto])
      )
    ).catch(rejected);

    observe("result", { commands, release });
  },
  ...compare("Git admission", "explicit", {
    commands: [],
    release: ["deploy", "preview-rooms"],
  }),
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
const engine = { DOCKER_HOST: "npipe:////./pipe/linux", DOCKER_BUILDKIT: "0" };
const deploy = { action: "deploy", drift: "none" } as const;

oracleProperty({
  id: "release-commands",
  owns: [
    "src/deployment/release.ts#runRelease",
    "src/deployment/verification.ts#prepare",
  ],
  law: {
    statement:
      "Only deploy builds and plans before publishing unchanged outputs, sharing Windows Docker settings between both Alchemy commands; standalone actions run just their own command.",
    authority: `${releaseDocs}; test/release.test.ts: smoke, plan and preview removal`,
    limits:
      "Host OS, successful scripts and Docker probe, simple preview stages. Standalone plan has no documented requirement to discover a Windows engine.",
  },
  ...campaign(
    fc.record({
      action: fc.constantFrom("deploy", "smoke", "plan", "destroy"),
      drift,
      n: fc.nat(),
    }),
    {
      deploy,
      source: { ...deploy, drift: "source" },
      output: { ...deploy, drift: "build" },
      plan: { action: "plan" },
      destroy: { action: "destroy" },
      smoke: { action: "smoke" },
    }
  ),
  reached: (_p, trace) => {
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

    return hits(args[0] === "smoke" ? "smoke" : args[6]);
  },
  model: (p) => {
    const name = `preview-r${p.n}`;
    const windows = process.platform === "win32" && p.action === "deploy";

    const command = (action: string) => [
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
      ],
      windows ? engine : {},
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
    ];

    if (windows) {
      journal.push("docker");
    }

    journal.push(command("plan"), "source");

    if (p.drift !== "source") {
      journal.push("build");
    }

    if (p.drift === "none") {
      journal.push(command("deploy"));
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
          resolveRelease([p.action, "preview", `r${p.n}`], () =>
            Effect.succeed("ok")
          ).pipe(
            Effect.flatMap((r) =>
              result(
                runRelease(r, rehearsal(journal, p.drift, 2), () =>
                  Effect.sync(() => {
                    journal.push("docker");

                    return engine;
                  })
                )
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

const verificationSteps = [
  [["--cwd", "../..", "check"], { TURBO_FORCE: "true" }],
  [["--cwd", "../..", "test:oracles"], { ORACLE_SEED: "42" }],
  "stack",
  [["--cwd", "../..", "tools/mutation.ts"], {}],
];

// The same argv boundary must route verification, credential administration,
// and release actions before any child process is allowed to start.
const cliInvocations = [
  "verify",
  "verify extra",
  "profile list",
  "plan staging",
] as const;

oracleProperty({
  id: "release-dispatch",
  owns: ["src/deployment/release.ts"],
  law: {
    statement:
      "Every release invocation routes exactly one action. Only bare verify runs the offline suite, profile forwards its arguments to Alchemy, and a release announces its target before executing.",
    authority: `${releaseDocs}; README.md: Before deployment and Cloudflare profile administration`,
    limits:
      "The argv and workspace boundaries, not Bun process launch, OS signals, or real child processes.",
  },
  histories: {
    enumerated: cliInvocations,
    states: ["verified", "invalid", "profile", "plan"],
  },
  reached: (_, trace) => {
    const value = trace[0]?.value;

    if (!journalTrace(value)) {
      return [];
    }

    const [first] = value.journal;

    if (first === "source") {
      return ["verified"];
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
    if (command === "verify extra") {
      return { decision: "ReleaseError", journal: [] };
    }

    if (command === "profile list") {
      return {
        decision: "ok",
        journal: [[["alchemy", "profile", "list"], {}]],
      };
    }

    if (command === "plan staging") {
      return {
        decision: "ok",
        journal: [
          "plan staging  https://staging-wordrally.devryan.io  word-rally-staging",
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
              "staging",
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

    for (const phase of verificationSteps) {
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
          ...c,
          log: (...args: readonly unknown[]) => {
            journal.push(...args);
          },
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
      "For every full verification, force build and check, run oracles with seed 42, exercise the stack and run mutation in order, rejecting source or output drift after every phase.",
    authority: "README.md: Before deployment; test/release.test.ts",
    limits:
      "Injected fingerprints and successful command exits; no filesystem or digest algorithms.",
  },
  ...campaign(fc.record({ drift, after: fc.integer({ min: 2, max: 6 }) }), {
    stable: { drift: "none" },
    ...Object.fromEntries(
      [2, 3, 4, 5, 6].flatMap((after) =>
        ["source", "build"].map((name) => [
          name + after,
          { drift: name, after },
        ])
      )
    ),
  }),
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

    for (const [i, phase] of verificationSteps.entries()) {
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
        Effect.suspend(() => verify(checks)).pipe(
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

// An explicit engine is the caller's decision. Auto-discovery must not
// confuse a reachable daemon with one capable of running the Linux image.
const linux = { setting: "", daemon: "linux" } as const;

oracleProperty({
  id: "docker-linux",
  owns: ["src/platform/docker.ts#dockerEnvironment"],
  law: {
    statement:
      "Explicit Docker configuration wins; otherwise use only a Linux daemon or verified Linux Podman pipe, or report DockerUnavailable.",
    authority: `${releaseDocs}; DockerUnavailable: Start a Linux Docker engine`,
    limits:
      "Windows named pipes and reported linux/windows OS; no live engine or explicit host validation.",
  },
  ...campaign(
    fc.record({
      setting: fc.constantFrom("", "DOCKER_HOST", "DOCKER_CONTEXT"),
      daemon: fc.constantFrom("linux", "windows", ""),
      pipe: fc.boolean(),
      fallback: fc.constantFrom("linux", "windows", ""),
      n: fc.nat(),
    }),
    {
      linux,
      windows: { ...linux, daemon: "windows", pipe: false },
      windowsFallback: {
        ...linux,
        daemon: "windows",
        pipe: true,
        fallback: "linux",
      },
      host: { setting: "DOCKER_HOST" },
      context: { setting: "DOCKER_CONTEXT" },
      podman: { setting: "", daemon: "", pipe: true, fallback: "linux" },
      wrongPipe: { setting: "", daemon: "", pipe: true, fallback: "windows" },
    }
  ),
  reached: (p, trace) => {
    const value = trace[0]?.value;

    if (
      !Schema.is(
        Schema.Struct({
          calls: Schema.Array(Schema.String),
          env: Schema.Unknown,
        })
      )(value)
    ) {
      return [];
    }

    const failed = value.env === "DockerUnavailable";

    return hits(
      !value.calls.length && p.setting === "DOCKER_HOST" && "host",
      !value.calls.length && p.setting === "DOCKER_CONTEXT" && "context",
      value.calls.length === 1 && !failed && "linux",
      value.calls.length === 2 && failed && p.daemon === "windows" && "windows",
      value.calls.length === 3 && failed && "wrongPipe",
      value.calls.length === 3 &&
        !failed &&
        (p.daemon === "windows" ? "windowsFallback" : "podman")
    );
  },
  model: (p) => {
    if (p.setting) {
      return { env: {}, calls: [] };
    }

    const calls = ["docker version --format {{.Server.Os}}"];

    if (p.daemon === "linux") {
      return { env: {}, calls };
    }

    calls.push(
      "podman machine inspect --format {{.ConnectionInfo.PodmanPipe.Path}}"
    );
    const socket = `npipe:////./pipe/engine${p.n}`;

    if (p.pipe) {
      calls.push(`docker --host ${socket} version --format {{.Server.Os}}`);
    }

    return {
      env:
        p.pipe && p.fallback === "linux"
          ? { DOCKER_HOST: socket, DOCKER_BUILDKIT: "0" }
          : "DockerUnavailable",
      calls,
    };
  },
  async driver(p, observe) {
    const calls: string[] = [];

    const env = await Effect.runPromise(
      Effect.suspend(() =>
        dockerEnvironment((cmd, args) => {
          calls.push([cmd, ...args].join(" "));

          if (cmd === "podman") {
            return Effect.succeed(p.pipe ? `\\\\.\\pipe\\engine${p.n}` : "");
          }

          const os = args.includes("--host") ? p.fallback : p.daemon;

          return os
            ? Effect.succeed(os)
            : Effect.fail(
                new CommandError({ command: cmd, message: "offline" })
              );
        })
      ).pipe(
        Effect.match({ onFailure: (e) => e._tag, onSuccess: (value) => value }),
        Effect.provide([
          BunServices.layer,
          ConfigProvider.layer(
            ConfigProvider.fromUnknown(
              p.setting ? { [p.setting]: "chosen" } : {}
            )
          ),
        ])
      )
    ).catch(rejected);

    observe("result", { env, calls });
  },
  ...compare("Linux discovery", "linux", { env: {}, calls: [] }),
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
        const drain = Effect.sync(() => dispatcher.flush());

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
                if (root !== p.root || !opts?.recursive) {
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
  owns: ["src/local/site.ts#selectLan"],
  law: {
    statement:
      "Only one eligible external RFC1918 address can be selected, with an explicit match required to use a virtual adapter.",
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
    const value = trace[0]?.value;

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
      !p.override && p.extra && "ambiguous",
      !p.override && p.name !== "Wi-Fi" && p.name,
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
      (p.override || p.name === "Wi-Fi")
    ) {
      choices.push(`${p.prefix}.0.${p.n}`);
    }

    if (p.extra && !p.override) {
      choices.push("10.1.0.2");
    }

    return choices.length === 1 ? choices[0] : undefined;
  },
  driver(p, observe) {
    const ip = `${p.prefix}.0.${p.n}`;
    const requested = p.override === "absent" ? "10.9.8.7" : ip;

    try {
      observe(
        "result",
        selectLan(
          {
            [p.name]: [adapter(ip, p.internal)],
            ethernet: p.extra ? [adapter("10.1.0.2", false)] : [],
          },
          p.override ? requested : undefined
        )
      );
    } catch (error) {
      observe("result", rejected(error));
    }
  },
  ...compare("unique interface", "wifi", undefined),
});

// Replace only the socket layer. Each scoped invocation supplies its own
// server, which runs the real application and journals every attempted file.
const get = {
  lan: false,
  missing: false,
  method: "GET",
  host: "local",
  path: "/app.js",
} as const;

oracleProperty({
  id: "local-assets",
  owns: ["src/local/site.ts"],
  law: {
    statement:
      "The returned origin matches the loopback or requested private bind. An unavailable LAN override fails with LocalError. Only reads with the exact Host serve uncached assets. Wrong Host and originless requests to the canonical rooms API are forbidden; queried API routes and missing or unlisted reads return 404; static writes return 405 with Allow GET.",
    authority: `${localDocs}; local static asset allowlist and HTTP read contract`,
    limits:
      "Static routes, GET versus POST/PUT; HEAD and live API exchange not specified.",
  },
  ...campaign(
    fc.record({
      lan: fc.boolean(),
      available: fc.boolean(),
      missing: fc.boolean(),
      method: fc.constantFrom("GET", "POST", "PUT"),
      host: fc.constantFrom("local", "foreign", "port"),
      path: fc.constantFrom(
        "/",
        "/app.js",
        "/app.css",
        "/theme-61.css",
        "/theme-61-bg.webp.map",
        "/theme-61-bg.webp",
        "/chunk-1234abcd.js",
        "/app.js.map",
        "/.env",
        "/chunk-123.js",
        "/api/rooms"
      ),
      port: fc.integer({ min: 3000, max: 9000 }),
      query: fc.string(),
    }),
    {
      get,
      missing: { ...get, missing: true },
      unavailable: { lan: true, available: false },
      privateBind: { ...get, lan: true, available: true },
      index: { ...get, path: "/" },
      api: { ...get, path: "/api/rooms", query: "" },
      queriedApi: { ...get, path: "/api/rooms", query: "page=1" },
      post: { ...get, method: "POST" },
      put: { ...get, method: "PUT" },
      postApi: { ...get, method: "POST", path: "/api/rooms", query: "" },
      stylesheet: { ...get, path: "/app.css" },
      theme: { ...get, path: "/theme-61.css" },
      background: { ...get, path: "/theme-61-bg.webp" },
      nearBackground: { ...get, path: "/theme-61-bg.webp.map" },
      sourceMap: { ...get, path: "/app.js.map" },
      shortChunk: { ...get, path: "/chunk-123.js" },
      foreign: { ...get, host: "foreign" },
      port: { ...get, host: "port" },
      secret: { ...get, path: "/.env" },
      chunk: { ...get, path: "/chunk-1234abcd.js" },
    }
  ),
  reached: (p, trace) => {
    const value = trace[0]?.value;

    if (
      !Schema.is(
        Schema.Struct({
          status: Schema.Finite,
          origin: Schema.String,
          files: Schema.Array(Schema.Array(Schema.String)),
          binds: Schema.Array(Schema.Unknown),
          allow: Schema.UndefinedOr(Schema.String),
        })
      )(value)
    ) {
      return [];
    }

    if (value.origin === "LocalError" && !value.binds.length) {
      return ["unavailable"];
    }

    if (value.status === 403) {
      return hits(
        p.host !== "local" && p.host,
        p.host === "local" && (p.method === "POST" ? "postApi" : "api")
      );
    }

    if (value.status === 405 && value.allow === "GET") {
      return hits(p.method === "POST" && "post", p.method === "PUT" && "put");
    }

    const file = value.files[0]?.[0];

    if (value.status === 404) {
      return hits(
        file !== undefined && "missing",
        !file &&
          namedValue(
            {
              secret: "/.env",
              nearBackground: "/theme-61-bg.webp.map",
              sourceMap: "/app.js.map",
              shortChunk: "/chunk-123.js",
              queriedApi: "/api/rooms",
            },
            p.path
          )
      );
    }

    if (value.status !== 200 || !file) {
      return [];
    }

    return hits(
      value.origin.startsWith("http://192.168.") && "privateBind",
      namedValue(
        {
          get: "app.js",
          index: "index.html",
          stylesheet: "app.css",
          theme: "theme-61.css",
          background: "theme-61-bg.webp",
          chunk: "chunk-1234abcd.js",
        },
        file.slice("../../apps/web/dist/".length)
      )
    );
  },
  model: (p) => {
    if (p.lan && !p.available) {
      return {
        origin: "LocalError",
        binds: [],
        files: [],
        status: 0,
        allow: undefined,
      };
    }

    const hostname = p.lan ? "192.168.1.20" : "127.0.0.1";

    const base = {
      origin: `http://${hostname}:${p.port}`,
      binds: [{ hostname, port: p.port }],
      allow: undefined,
    };

    if (p.host !== "local" || p.path === "/api/rooms") {
      return {
        ...base,
        status: p.host === "local" && p.query ? 404 : 403,
        files: [],
      };
    }

    if (p.method !== "GET") {
      return { ...base, status: 405, allow: "GET", files: [] };
    }

    if (
      ![
        "/",
        "/app.js",
        "/app.css",
        "/theme-61.css",
        "/theme-61-bg.webp",
        "/chunk-1234abcd.js",
      ].includes(p.path)
    ) {
      return { ...base, status: 404, files: [] };
    }

    return {
      status: p.missing ? 404 : 200,
      ...base,
      files: [
        [
          `../../apps/web/dist/${p.path === "/" ? "index.html" : p.path.slice(1)}`,
          "no-store",
        ],
      ],
    };
  },
  async driver(p, observe) {
    const ip = p.lan ? "192.168.1.20" : "127.0.0.1";
    const origin = `${ip}:${p.port}`;

    const host = {
      local: origin,
      foreign: `example.org:${p.port}`,
      port: `${ip}:${p.port + 1}`,
    }[p.host];

    const suffix = p.query ? `?${encodeURIComponent(p.query)}` : "";

    const request = new Request(`http://${origin}${p.path}${suffix}`, {
      method: p.method,
      headers: { host },
    });

    const files: unknown[] = [];
    let status = 0;
    let allow: string | undefined;
    const binds: unknown[] = [];

    const server = HttpServer.make({
      address: NetAddress.unixPathAddress("memory"),
      serve: (app) =>
        Effect.gen(function* serve() {
          const platform = yield* HttpPlatform.HttpPlatform;

          const response = yield* app.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(request)
            ),
            Effect.provideService(HttpPlatform.HttpPlatform, {
              ...platform,
              fileResponse: (path, options) => {
                files.push([
                  path,
                  Headers.fromInput(options?.headers)["cache-control"],
                ]);

                if (p.missing) {
                  return Effect.as(
                    FileSystem.makeNoop({}).stat(path),
                    HttpServerResponse.empty()
                  );
                }

                return Effect.succeed(
                  HttpServerResponse.empty({ status: 200 })
                );
              },
            }),
            Effect.orDie
          );

          ({ status } = response);
          ({ allow } = response.headers);
        }).pipe(Effect.provide(HttpServer.layerServices)),
    });

    const local = Local.make({
      endpoint: "http://127.0.0.1:6420",
      token: Redacted.make("fixture"),
    });

    const served = await Effect.runPromise(
      Effect.suspend(() =>
        site(
          local,
          p.port,
          p.lan,
          p.lan,
          (options) => {
            binds.push(options);

            return Layer.mergeAll(
              Layer.succeed(HttpServer.HttpServer, server),
              HttpServer.layerServices,
              BunServices.layer
            );
          },
          () => ({ wifi: [adapter("192.168.1.20", false)] })
        )
      ).pipe(
        Effect.catchTag("LocalError", (error) => Effect.succeed(error._tag)),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              WORD_RALLY_LAN_IP: p.available ? "192.168.1.20" : "203.0.113.1",
            })
          )
        ),
        Effect.updateService(Console.Console, (c) => ({
          ...c,
          log: () => Effect.void,
        })),
        Effect.scoped
      )
    ).catch(rejected);

    observe("result", { origin: served, binds, files, status, allow });
  },
  ...compare("static reads", "get", { status: 404, files: [] }),
});
