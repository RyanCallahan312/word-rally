import { BunRuntime } from "@effect/platform-bun";

import { releaseCommand } from "#deployment/release";

BunRuntime.runMain(releaseCommand(Bun.argv));
