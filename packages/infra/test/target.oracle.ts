/**
 * This oracle owns stage resolution and branch identity in src/deployment/target.ts. It checks the
 * stage returned by previewStage and the isolated preview returned by
 * targetFor, including the HTTPS hostname a client actually parses.
 *
 * ```ts
 * previewStage("room-9") // → "preview-room-9"
 * previewStage("Room/9") // → a distinct stage with a digest
 * targetFor("preview-room-9") // → room-9-preview-wordrally.devryan.io and a fitting Worker
 * targetFor("production") // → wordrally.devryan.io, unlike staging-wordrally.devryan.io
 * targetFor("preview-") // → InvalidStage with a redacted schema cause
 * ```
 *
 * What if a branch is literally the slug assigned to "Room/9"? The readable
 * prefix is not an identity. The digest namespace must be reserved, even for
 * a short label that would otherwise fit. URL parsers reserve xn-- for
 * Punycode. Even "XN" would acquire that prefix from the digest separator.
 *
 * README.md and the deployment compatibility tests define the stage mapping.
 * For every branch, normalization preserves lowercase DNS labels up to 45
 * characters except names starting with xn-- or ending in -- and twelve
 * lowercase hex digits. Otherwise it uses up to 31 characters of lowercase
 * ASCII words joined by hyphens (branch if empty or exactly xn) and the original branch's
 * first twelve SHA-256 hex digits. Literal "xn" needs no digest and is safe.
 * For every pair of well-formed Unicode branches, equal inputs repeat and different inputs share neither
 * stage, hostname, Worker nor cluster. A collision could replace a preview.
 * For every branch, its stage resolves back to itself with RFC 1123 labels
 * and Worker of at most 63 characters and an HTTPS URL retaining its host.
 *
 * For every direct input, production and staging select their permanent
 * routes and valid preview stages resolve unchanged. Slugs beginning with
 * xn-- are invalid. These and other rejected strings fail with
 * InvalidStage, preview guidance and the original redacted schema cause.
 * The compatibility examples in deployment.test.ts anchor the spelling and
 * digest widths. We extract words and hash independently, compare identities
 * across calls, and parse the public URL rather than trusting its spelling.
 * Pairs straddle length boundaries, share words, or imitate generated names.
 *
 * These are sampled strings, not a proof against finite digest collisions.
 * Git UTF-8 refs cannot contain lone UTF-16 surrogates: WHATWG UTF-8
 * encoding replaces them with U+FFFD. Normalization and round trips still
 * cover that collapse; isolation excludes it.
 * No claim about Git ref admission or live provisioning. Diagnostic privacy
 * covers public string and JSON renderings, not external logging systems.
 */
import { createHash } from "node:crypto";

import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { Observation } from "@tanstack/oracles";
import { Effect, Redacted, Schema, SchemaIssue } from "effect";
import { Digest } from "effect/crypto";
import * as fc from "fast-check";

import type { InvalidStage } from "../src/deployment/target.ts";
import { loadModule } from "./support/load-module.ts";

const deployment = await loadModule(import("../src/deployment/target.ts"));

const Branches = Schema.Tuple([Schema.String, Schema.String]);

type Pair = typeof Branches.Type;

const authority =
  "README.md: preview stage mapping; test/deployment.test.ts: preview identity, digest lookalikes and boundary contracts; RFC 5890 §2.3.2.1: reserved xn-- prefix";

const limits =
  "Sampled strings up to 128 Unicode code points including lone surrogates; no Git admission, permanent stages or direct invalid stage inputs.";

// Extract words rather than replacing punctuation. The final word can be
// partial but the cut cannot leave a dangling separator.
const label = /^[a-z0-9-]{1,63}$/u;

const fits = (text: string) =>
  label.test(text) &&
  !text.startsWith("-") &&
  !text.endsWith("-") &&
  !text.startsWith("xn--");

const reserved = /--[\da-f]{12}$/u;
const words = /[a-z0-9]+/gu;

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

const normalize = (branch: string) => {
  if (branch.length <= 45 && fits(branch) && !reserved.test(branch)) {
    return `preview-${branch}`;
  }

  const readable = (branch.toLowerCase().match(words) ?? [])
    .join("-")
    .slice(0, 31);

  const prefix = readable.endsWith("-") ? readable.slice(0, -1) : readable;

  const stem = `${prefix || "branch"}--`;
  const safe = stem.startsWith("xn--") ? "branch--" : stem;

  return `preview-${safe}${digest(branch).slice(0, 12)}`;
};

// Code units include lone surrogates, unlike Unicode scalar generators.
const surrogate = fc.constantFrom(
  ...Array.from({ length: 2048 }, (_, index) =>
    String.fromCodePoint(0xd8_00 + index)
  )
);

const unit = fc.oneof(
  fc.string({ unit: "binary", minLength: 1, maxLength: 1 }),
  surrogate
);

const branch = fc.oneof(
  fc.string({ unit, maxLength: 128 }),
  fc.string({ maxLength: 128 })
);

const edge = (
  name: string,
  build: (seed: string) => [string, string],
  matches: (pair: Pair) => boolean
) => ({ name, build, matches });

const boundaries = [
  edge(
    "length boundary",
    (s) => [s, `${s}a`],
    ([a, b]) => a.length === 45 && b.length === 46
  ),
  edge(
    "shared prefix",
    (s) => [`${s}a`, `${s}b`],
    ([a, b]) => a.length > 45 && a !== b && a.slice(0, 45) === b.slice(0, 45)
  ),
  edge(
    "separator at cut",
    (s) => [`${s.slice(0, 30)}/test`, "feature/_Beta__"],
    ([a]) => a[30] === "/"
  ),
  edge(
    "digest impersonation",
    (s) => {
      const a = `Room/${s}`;

      return [a, normalize(a).slice(8)];
    },
    ([a, b]) => reserved.test(b) && normalize(a) === `preview-${b}`
  ),
  edge(
    "internal hyphens",
    (s) => ["9--f", `a--${s.slice(0, 12)}-more`],
    ([a, b]) => a.includes("--") && !reserved.test(b) && b.includes("--")
  ),
  edge(
    "empty and whitespace",
    (s) => ["", " ".repeat(s.codePointAt(0) ?? 1)],
    ([a, b]) => a === "" && b !== "" && b.trim() === ""
  ),
  edge(
    "Unicode punctuation",
    (s) => [`--K/💬_${s}`, `k-${s}`],
    ([a]) => a.includes("💬")
  ),
  edge(
    "short labels",
    (s) => [s.slice(0, 1), s.slice(-1)],
    ([a, b]) => a.length === 1 && b.length === 1 && fits(a) && fits(b)
  ),
  edge(
    "case only",
    (s) => [`A${s.slice(1)}`, `a${s.slice(1)}`],
    ([a, b]) => a !== b && a.toLowerCase() === b
  ),
  edge(
    "nonhex tail",
    (s) => [
      `${s.slice(0, 12)}--zzzzzzzzzzzz`,
      `${s.slice(-12)}--${s.slice(0, 12)}`,
    ],
    ([a, b]) => a.endsWith("zzzzzzzzzzzz") && reserved.test(b)
  ),
  edge(
    "repeat",
    (s) => [s, s],
    ([a, b]) => a === b
  ),
  edge(
    "replacement and astral",
    (s) => [`${s}💬`, `${s}\uFFFD`],
    ([a, b]) => a.endsWith("💬") && b.endsWith("\uFFFD")
  ),
  edge(
    "punycode",
    (s) => ["xn--a", `xn--${s.slice(0, 12)}`],
    ([a]) => a.startsWith("xn--")
  ),
  edge(
    "digest creates ACE prefix",
    (s) => ["xn", `XN${".".repeat(Number.parseInt(s.slice(0, 1), 16))}`],
    ([a, b]) =>
      a === "xn" && b.toLowerCase().match(words)?.join("-") === "xn" && a !== b
  ),
  edge(
    "normalized ACE branches",
    (s) => ["xn--", `XN--${s}`],
    ([a, b]) => a === "xn--" && b.startsWith("XN--")
  ),
];

const allBoundaries = [
  ...boundaries,
  edge(
    "replacement collision",
    (s) => [`${s}\uD800`, `${s}\uFFFD`],
    ([a, b]) => a !== b && a.toWellFormed() === b.toWellFormed()
  ),
];

const pairs = (names: fc.Arbitrary<string>, edges: typeof boundaries) => ({
  arbitrary: fc.tuple(names, names),
  runs: 100,
  fixedSeeds: [42],
  fixed: [
    {
      name: "bare ACE stem",
      history: ["xn", "XN"] satisfies [string, string],
      enters: ["digest creates ACE prefix"],
    },
    {
      name: "literal ACE prefix",
      history: ["xn--a", "xn--aa"] satisfies [string, string],
      enters: ["punycode"],
    },
  ],
  states: edges.map((boundary) => boundary.name),
  measured: ["single character"],
  constructed: edges.map(({ name, build }) => ({
    name,
    enters: [name],
    build: (base: Pair) => build(digest(JSON.stringify(base)).slice(0, 45)),
  })),
});

const histories = pairs(branch, allBoundaries);

const reached = (pair: Pair, trace: readonly Observation[]) => {
  if (
    trace.length !== pair.length ||
    !trace.every(({ value }) =>
      Schema.is(Schema.String)(value)
        ? value.startsWith("preview-")
        : identity(value) && value.resolved === value.stage
    )
  ) {
    return [];
  }

  const states = allBoundaries.flatMap((item) =>
    item.matches(pair) ? [item.name] : []
  );

  if (pair.some((text) => text.length === 1)) {
    states.push("single character");
  }

  return states;
};

// Keep rejected Effects in the trace and project the class and its getters
// to data so that the check can distinguish an error from an alias.
const resolveTarget = Effect.fnUntraced(function* resolvePreview(name: string) {
  const { previewStage, targetFor } = yield* deployment;
  const stage = yield* previewStage(name);
  const target = yield* targetFor(stage);

  return {
    stage,
    resolved: target.stage,
    hostname: target.hostname,
    worker: target.worker,
    cluster: target.cluster,
    url: target.url,
    isProduction: target.isProduction,
  };
});

const run = async <A, E>(effect: Effect.Effect<A, E, Digest.Digest>) => {
  try {
    return await Effect.runPromise(
      Effect.provide(effect, Digest.layerWebCrypto)
    );
  } catch (error) {
    return { error: String(error) };
  }
};

const driver = async (
  pair: Pair,
  observe: (checkpoint: string, value: Awaited<ReturnType<typeof run>>) => void
) => {
  for (const result of await Promise.all(
    pair.map((name) => run(resolveTarget(name)))
  )) {
    observe("target", result);
  }
};

const normalization = "preview normalization";

oracleProperty({
  id: normalization,
  owns: ["src/deployment/target.ts"],
  law: {
    statement:
      "For every branch preserve a fitting slug outside the xn-- and digest namespaces; otherwise use up to 31 word-prefix characters (branch if empty or xn) and 12 SHA-256 digits.",
    authority,
    limits,
  },
  histories,
  reached,
  model: (pair) => pair.map(normalize),
  driver: async (pair, observe) => {
    for (const result of await Promise.all(
      pair.map((name) =>
        run(
          deployment.pipe(
            Effect.flatMap(({ previewStage }) => previewStage(name))
          )
        )
      )
    )) {
      observe("stage", result);
    }
  },
  check: (_, trace, expected) =>
    differs(
      "stage",
      normalization,
      trace.map((item) => item.value),
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "preserve a digest impersonator",
      law: normalization,
      history: { constructed: "digest impersonation" },
      corrupt: (trace, [, b]) => [
        ...trace.slice(0, 1),
        { checkpoint: "stage", value: `preview-${b}` },
      ],
    },
  ],
});

const identity = Schema.is(
  Schema.Struct({
    stage: Schema.String,
    resolved: Schema.String,
    hostname: Schema.String,
    worker: Schema.String,
    cluster: Schema.String,
    url: Schema.String,
    isProduction: Schema.Boolean,
  })
);

const isolation = "preview isolation";

oracleProperty({
  id: isolation,
  owns: ["src/deployment/target.ts"],
  law: {
    statement:
      "For every pair of well-formed Unicode branches, each preview identity agrees exactly when the branches agree.",
    authority,
    limits:
      "Sampled up to 128 Unicode scalar values. Git UTF-8 refs exclude lone UTF-16 surrogates, which WHATWG UTF-8 encoding collapses to U+FFFD. No Git admission or proof of global injectivity with finite hashes.",
  },
  histories: pairs(fc.string({ unit: "binary", maxLength: 128 }), boundaries),
  reached,
  driver,
  model: ([a, b]) => a === b,
  check: (_, trace, equal) => {
    const a = trace[0]?.value;
    const b = trace[1]?.value;

    if (!identity(a) || !identity(b)) {
      return differs("target", isolation, trace, "two preview targets") ?? pass;
    }

    for (const key of [
      "stage",
      "resolved",
      "hostname",
      "worker",
      "cluster",
    ] as const) {
      const mismatch = differs(
        key,
        isolation,
        a[key] === b[key],
        equal,
        `${key}: ${a[key]} versus ${b[key]}`
      );

      if (mismatch) {
        return mismatch;
      }
    }

    return pass;
  },
  calibrations: [
    {
      name: "reuse the first target",
      law: isolation,
      history: { constructed: "length boundary" },
      corrupt: (trace) => [...trace.slice(0, 1), ...trace.slice(0, 1)],
    },
  ],
});

// DNS syntax alone cannot tell whether the URL consumer accepts an
// ASCII-compatible encoding. Check both spelling and parsed address.
const address = (name: string) => {
  const stage = normalize(name);
  const hostname = `${stage.slice(8)}-preview-wordrally.devryan.io`;

  return {
    stage,
    resolved: stage,
    hostname,
    worker: `wordrally-${stage}`,
    cluster: `word-rally-pr-${digest(stage).slice(0, 16)}`,
    isProduction: false,
    url: `https://${hostname}`,
    parsed: hostname,
    fits: true,
  };
};

const routing = "preview round trip";

const parsedHostname = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
};

oracleProperty({
  id: routing,
  owns: ["src/deployment/target.ts"],
  law: {
    statement:
      "For every branch the stage resolves to itself with a fitting Worker and RFC 1123 labels, retaining its hostname through HTTPS parsing.",
    authority: `${authority}; RFC 1123 §2.1; WHATWG URL host parsing`,
    limits: `${limits} No live DNS or deployment.`,
  },
  histories,
  reached,
  driver,
  model: (pair) => pair.map(address),
  check: (_, trace, expected) =>
    differs(
      "target",
      routing,
      trace.map(({ value }) =>
        identity(value)
          ? {
              ...value,
              parsed: parsedHostname(value.url),
              fits: value.hostname.split(".").every(fits) && fits(value.worker),
            }
          : value
      ),
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "overflow Worker",
      law: routing,
      history: { constructed: "length boundary" },
      corrupt: (trace) =>
        trace.map(({ checkpoint, value }) => ({
          checkpoint,
          value: identity(value)
            ? { ...value, worker: `${value.worker}x` }
            : value,
        })),
    },
  ],
});

// A direct stage is an address, not a branch to repair. In particular a
// digest-shaped slug is already disambiguated; hashing it again moves it.
const direct = "direct stage resolution";

const permanent = Schema.is(Schema.Literals(["production", "staging"]));

const admissible = (stage: string) =>
  stage.startsWith("preview-") && stage.length <= 53 && fits(stage.slice(8));

const predictDirect = (stage: string) => {
  if (!permanent(stage) && !admissible(stage)) {
    return {
      invalid: true,
      redacted: true,
      originalCause: true,
      guidance: true,
      private: true,
    };
  }

  const production = stage === "production";
  const prefix = production ? "" : "staging-";

  const host = permanent(stage)
    ? `${prefix}wordrally`
    : `${stage.slice(8)}-preview-wordrally`;

  const hostname = `${host}.devryan.io`;

  const cluster = permanent(stage)
    ? `word-rally${production ? "" : "-staging"}`
    : `word-rally-pr-${digest(stage).slice(0, 16)}`;

  return {
    stage,
    hostname,
    cluster,
    worker: `wordrally-${stage}`,
    isProduction: production,
    url: `https://${hostname}`,
    stack: "word-rally",
    zone: "devryan.io",
  };
};

// Only inspect the wrapped schema issue here. Never put unredacted diagnostic
// text in the trace. Schema errors omit input by default; the observable
// cause is a SchemaError with a real issue, not the rejected string. Short input strings can occur in the guidance itself.
const privateMarker = "private-stage-value";

const invalidObservation = (
  error: InvalidStage,
  stage: string,
  schema: typeof InvalidStage
) => {
  const redacted = Redacted.isRedacted(error.cause);
  const cause = redacted ? Redacted.value(error.cause) : undefined;

  return {
    invalid: Schema.is(schema)(error),
    redacted,
    originalCause:
      Schema.isSchemaError(cause) && SchemaIssue.isIssue(cause.issue),
    guidance: error.message.includes("bun run plan:preview"),
    private:
      !stage.includes(privateMarker) ||
      ![String(error), JSON.stringify(error)].some((text) =>
        text.includes(privateMarker)
      ),
  };
};

const directTarget = Effect.fnUntraced(function* directTarget(stage: string) {
  const { targetFor, stackName, zoneName, InvalidStage } = yield* deployment;

  return yield* targetFor(stage).pipe(
    Effect.map((target) => ({
      stage: target.stage,
      hostname: target.hostname,
      cluster: target.cluster,
      worker: target.worker,
      isProduction: target.isProduction,
      url: target.url,
      stack: stackName,
      zone: zoneName,
    })),
    Effect.catchTag("InvalidStage", (failure) =>
      Effect.succeed(invalidObservation(failure, stage, InvalidStage))
    )
  );
});

// Vary raw inputs too: a forced bad prefix alone would not test the
// distinction between a valid slug and one character beyond its budget.
const directEdges = [
  {
    name: "production",
    build: () => "production",
    matches: (s: string) => s === "production",
  },
  {
    name: "staging",
    build: () => "staging",
    matches: (s: string) => s === "staging",
  },
  { name: "empty stage", build: () => "", matches: (s: string) => s === "" },
  {
    name: "missing slug",
    build: () => "preview-",
    matches: (s: string) => s === "preview-",
  },
  {
    name: "edge hyphen",
    build: (s: string) => `preview-${s.slice(0, 10)}-`,
    matches: (s: string) =>
      s.startsWith("preview-") && s.endsWith("-") && s.length > 8,
  },
  {
    name: "leading hyphen",
    build: (s: string) => `preview--${s.slice(0, 10)}`,
    matches: (s: string) => s.startsWith("preview--"),
  },
  {
    name: "private input",
    build: (s: string) => `preview-${privateMarker}/${s.slice(0, 10)}`,
    matches: (s: string) => s.includes(privateMarker) && s.includes("/"),
  },
  {
    name: "last valid slug",
    build: (s: string) => `preview-${s.slice(0, 45)}`,
    matches: (s: string) => s.length === 53 && admissible(s),
  },
  {
    name: "overlong slug",
    build: (s: string) => `preview-${s.slice(0, 46)}`,
    matches: (s: string) => s.length === 54 && s.startsWith("preview-"),
  },
  {
    name: "reserved ACE label",
    build: (s: string) => `preview-xn--${s.slice(0, 10)}`,
    matches: (s: string) => s.startsWith("preview-xn--"),
  },
  {
    name: "nonhex slug",
    build: (s: string) => `preview-room-z${s.slice(0, 12)}`,
    matches: (s: string) => admissible(s) && s.startsWith("preview-room-z"),
  },
  {
    name: "resolved digest",
    build: (s: string) => `preview-a--${s.slice(0, 12)}`,
    matches: (s: string) => admissible(s) && reserved.test(s),
  },
];

const resolveStages = async (
  [before, stage, after]: readonly [string, string, string],
  observe: (checkpoint: string, value: Observation["value"]) => void
) => {
  observe("resolution", await run(directTarget(before)));
  observe("resolution", await run(directTarget(stage)));
  observe("resolution", await run(directTarget(after)));
};

oracleProperty({
  id: direct,
  owns: ["src/deployment/target.ts"],
  law: {
    statement:
      "For every direct stage, resolve permanent routes and valid preview labels unchanged; reject xn-- preview labels and other invalid inputs as InvalidStage with guidance and their original redacted schema cause.",
    authority: `${authority}; test/deployment.test.ts permanent routes and invalid stage diagnostics`,
    limits:
      "No live deployment. Checks a private marker in string and JSON diagnostics, not arbitrary logging sinks.",
  },
  histories: {
    arbitrary: fc.tuple(branch, branch, branch),
    runs: 100,
    fixedSeeds: [42],
    states: directEdges.map((item) => item.name),
    measured: ["rejected stage"],
    constructed: directEdges.map(({ name, build }) => ({
      name,
      enters: [name],
      build: ([before, seed, after]): [string, string, string] => [
        before,
        build(digest(seed)),
        after,
      ],
    })),
  },
  reached: ([, stage], trace) => {
    const result = trace[1]?.value;

    const rejected = Schema.is(
      Schema.Struct({ invalid: Schema.Literal(true) })
    )(result);

    const resolved =
      Schema.is(Schema.Struct({ stage: Schema.String }))(result) &&
      result.stage === stage;

    if (permanent(stage) || admissible(stage) ? !resolved : !rejected) {
      return [];
    }

    const states = directEdges.flatMap((item) =>
      item.matches(stage) ? [item.name] : []
    );

    if (rejected) {
      states.push("rejected stage");
    }

    return states;
  },
  model: (stages) => stages.map(predictDirect),
  driver: resolveStages,
  check: (_, trace, expected) =>
    differs(
      "resolution",
      direct,
      trace.map((item) => item.value),
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "route staging to production",
      law: direct,
      history: { constructed: "staging" },
      driver: ([before, , after], observe) =>
        resolveStages([before, "production", after], observe),
    },
    {
      name: "drop original cause",
      law: direct,
      history: { constructed: "private input" },
      driver: async ([before, stage, after], observe) => {
        observe("resolution", await run(directTarget(before)));
        const { InvalidStage } = await Effect.runPromise(deployment);
        observe(
          "resolution",
          invalidObservation(
            new InvalidStage({ cause: Redacted.make(null) }),
            stage,
            InvalidStage
          )
        );
        observe("resolution", await run(directTarget(after)));
      },
    },
  ],
});
