import { devNull } from "node:os";

import { runVitest } from "./run-vitest.ts";

runVitest(["--config", "tools/vitest.config.ts", ...Bun.argv.slice(2)], {
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
});
