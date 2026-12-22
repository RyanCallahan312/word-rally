import childProcess from "node:child_process";
import fs from "node:fs";
import module from "node:module";

import { Predicate } from "effect";

const isEperm = (cause) =>
  Predicate.isObject(cause) && "code" in cause && cause.code === "EPERM";

const hideWindow = (options) => {
  if (!Predicate.isObject(options)) {
    return { windowsHide: true };
  }

  if ("windowsHide" in options && options.windowsHide !== undefined) {
    return options;
  }

  return { ...options, windowsHide: true };
};

const retryWithJunction = (originalSymlink, target, linkPath, done) =>
  originalSymlink(target, linkPath, (cause) => {
    if (isEperm(cause)) {
      originalSymlink(target, linkPath, "junction", done);

      return;
    }

    done(cause);
  });

// Compat: Node on Windows without Developer Mode rejects directory symlinks
// with EPERM, and Vitest's forks/watchdog pool calls child_process.fork without
// windowsHide, which spawns visible Windows Terminal windows under headless
// parents. Apply both safeguards before Stryker or mutant-cafe loads plugins.
if (process.platform === "win32") {
  const originalSpawn = childProcess.spawn.bind(childProcess);

  childProcess.spawn = (command, args, options) => {
    if (Array.isArray(args)) {
      return originalSpawn(command, args, hideWindow(options));
    }

    return originalSpawn(command, hideWindow(args));
  };

  const originalFork = childProcess.fork.bind(childProcess);

  childProcess.fork = (modulePath, args, options) => {
    if (Array.isArray(args)) {
      return originalFork(modulePath, args, hideWindow(options));
    }

    return originalFork(modulePath, hideWindow(args));
  };

  const originalExecFile = childProcess.execFile.bind(childProcess);

  childProcess.execFile = (file, args, options, done) => {
    if (Array.isArray(args)) {
      if (Predicate.isFunction(options)) {
        return originalExecFile(file, args, { windowsHide: true }, options);
      }

      return originalExecFile(file, args, hideWindow(options), done);
    }

    if (Predicate.isFunction(args)) {
      return originalExecFile(file, { windowsHide: true }, args);
    }

    return originalExecFile(file, hideWindow(args), options);
  };

  const originalExec = childProcess.exec.bind(childProcess);

  childProcess.exec = (command, options, done) => {
    if (Predicate.isFunction(options)) {
      return originalExec(command, { windowsHide: true }, options);
    }

    return originalExec(command, hideWindow(options), done);
  };

  const originalSpawnSync = childProcess.spawnSync.bind(childProcess);

  childProcess.spawnSync = (command, args, options) => {
    if (Array.isArray(args)) {
      return originalSpawnSync(command, args, hideWindow(options));
    }

    return originalSpawnSync(command, hideWindow(args));
  };

  const originalExecFileSync = childProcess.execFileSync.bind(childProcess);

  childProcess.execFileSync = (file, args, options) => {
    if (Array.isArray(args)) {
      return originalExecFileSync(file, args, hideWindow(options));
    }

    return originalExecFileSync(file, hideWindow(args));
  };

  const originalExecSync = childProcess.execSync.bind(childProcess);

  childProcess.execSync = (command, options) =>
    originalExecSync(command, hideWindow(options));

  const originalSymlink = fs.symlink.bind(fs);

  fs.symlink = (target, linkPath, typeOrDone, maybeDone) => {
    if (Predicate.isFunction(typeOrDone)) {
      retryWithJunction(originalSymlink, target, linkPath, typeOrDone);

      return;
    }

    if (typeOrDone === undefined) {
      retryWithJunction(originalSymlink, target, linkPath, maybeDone);

      return;
    }

    originalSymlink(target, linkPath, typeOrDone, maybeDone);
  };

  const originalPromisesSymlink = fs.promises.symlink.bind(fs.promises);

  fs.promises.symlink = async (target, linkPath, type) => {
    try {
      await originalPromisesSymlink(target, linkPath, type);
    } catch (error) {
      if (type === undefined && isEperm(error)) {
        await originalPromisesSymlink(target, linkPath, "junction");

        return;
      }

      throw error;
    }
  };

  module.syncBuiltinESMExports();
}
