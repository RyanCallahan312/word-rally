import path from "node:path";
import { pathToFileURL } from "node:url";

// Why: The root bunfig puts a temporary Node alias on PATH. Stryker and
// mutant-cafe require actual Node 24+ workers, and Windows needs the preload
// so child processes stay hidden and directory symlinks fall back to junctions.
const searchPath = process.env["PATH"]
  ?.split(path.delimiter)
  .filter((dir) => !path.basename(dir).startsWith("bun-node-"))
  .join(path.delimiter);

const preloadUrl = pathToFileURL(
  path.resolve(import.meta.dirname, "windows-preload.mjs")
).href;

export const resolveNodeBinary = (): string => {
  const node =
    searchPath !== undefined && searchPath !== ""
      ? Bun.which("node", { PATH: searchPath })
      : null;

  if (node === null || node === "") {
    throw new Error(
      "Install Node.js 24 or newer to run Stryker and mutant-cafe."
    );
  }

  return node;
};

export const nodeChildEnv = (
  extra: Record<string, string | undefined> = {}
) => {
  const env = { ...extra };

  if (searchPath !== undefined && searchPath !== "") {
    env["PATH"] = searchPath;
  }

  const existingOptions = process.env["NODE_OPTIONS"]?.trim() ?? "";
  const preloadFlag = `--import ${preloadUrl}`;

  if (process.platform === "win32" && !existingOptions.includes(preloadUrl)) {
    env["NODE_OPTIONS"] = [existingOptions, preloadFlag]
      .filter(Boolean)
      .join(" ");
  } else if (existingOptions) {
    env["NODE_OPTIONS"] = existingOptions;
  }

  return env;
};
