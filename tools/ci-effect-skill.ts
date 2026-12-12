// Both validators must succeed without diagnostics on stderr.
for (const file of ["check-links.ts", "verify-apis.ts"]) {
  const result = Bun.spawnSync(
    [process.execPath, `.agents/skills/effect-ts/scripts/${file}`],
    { stdout: "inherit" }
  );

  if (result.exitCode !== 0 || result.stderr.length > 0) {
    console.error(file, result.stderr.toString());
    process.exitCode = 1;
    break;
  }
}
