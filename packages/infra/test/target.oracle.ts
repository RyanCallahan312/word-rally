/**
 * targetFor in src/deployment/target.ts owns the production identity even
 * for direct Alchemy callers that bypass the release CLI.
 *
 * ```
 * targetFor("production") // → wordrally-production on wordrally.devryan.io
 * targetFor("preview-rooms") // → InvalidStage
 * ```
 *
 * A retired stage must never alias production. Only the literal production
 * stage selects the public Worker. A rejected name
 * may be private, so its schema cause stays redacted. README's cloud table
 * supplies the expected identities. We force both former stage forms amid
 * arbitrary names and check the result, not DNS or provider behavior.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { Effect, Redacted } from "effect";
import * as fc from "fast-check";

import { loadModule } from "./support/load-module.ts";

const deployment = await loadModule(import("../src/deployment/target.ts"));

const production = {
  stage: "production",
  worker: "wordrally-production",
  hostname: "wordrally.devryan.io",
  url: "https://wordrally.devryan.io",
};

const stages = [
  "production",
  "staging",
  "preview-rooms",
  "Production",
  "",
] as const;

const law = "production identity";

oracleProperty({
  id: "production-target",
  owns: ["src/deployment/target.ts"],
  law: {
    statement:
      "Only production resolves to the public Word Rally identity; invalid inputs fail privately.",
    authority: "README.md: Cloud deployments; test/alchemy.test.ts",
    limits:
      "Stage strings sampled up to 128 code points and retired stage forms. No provider requests.",
  },
  histories: {
    arbitrary: fc.oneof(
      fc.constantFrom(...stages),
      fc.string({ unit: "binary", maxLength: 128 })
    ),
    runs: 100,
    fixedSeeds: [7419],
    states: ["accepted", "refused"],
    constructed: stages.map((input, i) => ({
      name: `stage ${i}`,
      enters: [input === "production" ? "accepted" : "refused"],
      build: () => input,
    })),
  },
  resolve: (input) => input,
  reached: (_, trace) => [
    trace[0]?.value === "InvalidStage" ? "refused" : "accepted",
  ],
  model: (input) => (input === "production" ? production : "InvalidStage"),
  async driver(input, observe) {
    const value = await Effect.runPromise(
      deployment.pipe(
        Effect.flatMap(({ targetFor }) =>
          targetFor(input).pipe(
            Effect.match({
              onFailure: (e) =>
                Redacted.isRedacted(e.cause) ? e._tag : "exposed",
              onSuccess: ({ stage, worker, hostname, url }) => ({
                stage,
                worker,
                hostname,
                url,
              }),
            })
          )
        )
      )
    ).catch(String);

    observe("target", value);
  },
  check: (_, trace, expected) =>
    differs("target", law, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "staging aliases production",
      law,
      history: { constructed: "stage 1" },
      corrupt: () => [{ checkpoint: "target", value: production }],
    },
  ],
});
