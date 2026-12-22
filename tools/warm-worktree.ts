// Bootstrap runs before project dependencies (including Effect) are available.
import { readdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import path from "node:path";

const modules = "node_modules";

const isDirectory = (directory: string): boolean =>
  statSync(directory, { throwIfNoEntry: false })?.isDirectory() === true;

const sharedRoot = (): string | undefined => {
  const git = Bun.spawnSync(["git", "rev-parse", "--git-common-dir"]);

  if (!git.success) {
    return undefined;
  }

  const main = path.dirname(path.resolve(git.stdout.toString().trimEnd()));
  const lock = path.join(main, "bun.lock");

  if (
    main !== process.cwd() &&
    isDirectory(path.join(main, modules)) &&
    statSync("bun.lock", { throwIfNoEntry: false })?.isFile() === true &&
    statSync(lock, { throwIfNoEntry: false })?.isFile() === true &&
    readFileSync("bun.lock").equals(readFileSync(lock))
  ) {
    return main;
  }

  return undefined;
};

const warm = () => {
  if (isDirectory(modules)) {
    console.log("Worktree already warm.");

    return;
  }

  const main = sharedRoot();

  if (main === undefined) {
    const install = Bun.spawnSync(
      [process.execPath, "install", "--frozen-lockfile"],
      { stdio: ["inherit", "inherit", "inherit"] }
    );

    process.exitCode = install.exitCode ?? 1;

    return;
  }

  const kind = process.platform === "win32" ? "junction" : "dir";

  for (const root of ["apps", "packages"]) {
    if (!isDirectory(root)) {
      continue;
    }

    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const local = path.join(root, entry.name, modules);
      const source = path.join(main, local);

      if (entry.isDirectory() && isDirectory(source) && !isDirectory(local)) {
        symlinkSync(source, local, kind);
      }
    }
  }

  // Publish the fast-path marker only after all workspace links are ready.
  symlinkSync(path.join(main, modules), modules, kind);
  console.log("Worktree warm: linked dependencies from the main checkout.");
};

warm();
