import path from "node:path";
import { fileURLToPath } from "node:url";

import stryker from "@stryker-mutator/core/package.json" with { type: "json" };

// The root bunfig puts a temporary Node alias on PATH. Stryker needs actual
// Node workers. Keep the normal Bun runtime for every other project command.
const searchPath = process.env["PATH"]
  ?.split(path.delimiter)
  .filter((dir) => !path.basename(dir).startsWith("bun-node-"))
  .join(path.delimiter);

const node = searchPath && Bun.which("node", { PATH: searchPath });

if (!node) {
  throw new Error("Install Node.js 22 or newer to run Stryker.");
}

const manifest = import.meta.resolve("@stryker-mutator/core/package.json");
const cli = fileURLToPath(new URL(stryker.bin.stryker, manifest));

const result = Bun.spawnSync([node, cli, "run", ...Bun.argv.slice(2)], {
  env: { ...process.env, PATH: searchPath },
  stdout: "inherit",
  stderr: "inherit",
});

process.exitCode = result.exitCode;
