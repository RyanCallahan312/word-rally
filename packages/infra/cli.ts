import { BunRuntime } from "@effect/platform-bun";

import { launch, Mode } from "#local/local";

export const verifyStack = launch(process.env, "verify");

if (import.meta.main) {
  const mode = Mode.literals.find((candidate) =>
    Bun.argv.includes(`--${candidate}`)
  );

  BunRuntime.runMain(launch(process.env, mode ?? "dev"));
}
