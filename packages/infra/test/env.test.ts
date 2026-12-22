import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";

import { it } from "@effect/vitest";
import { expect } from "vitest";

const envSchema = readFileSync(
  new URL("../.env.schema", import.meta.url),
  "utf-8"
);

it("infra env schema declares only the optional private LAN override", () => {
  expect(envSchema).toMatch(
    /^# @defaultSensitive=false @defaultRequired=infer\r?\n# ---\r?\n/u
  );
  expect(envSchema).not.toMatch(
    /RIVET|DOCKER|WORD_RALLY_ACCESS|protonPass|@plugin|@required|@sensitive/u
  );

  const lines = envSchema.split(/\r?\n/u);
  const declarations = lines.filter((line) => /^[A-Z][A-Z0-9_]*=/u.test(line));

  expect(declarations).toEqual(["WORD_RALLY_LAN_IP="]);

  const index = lines.indexOf("WORD_RALLY_LAN_IP=");
  expect(index).toBeGreaterThan(0);

  const comments: string[] = [];

  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const line = lines[cursor];

    if (line === undefined || !line.startsWith("#")) {
      break;
    }

    comments.unshift(line);
  }

  expect(comments).toContain("# @optional @type=ip");
  const exampleLine = comments.find((line) => line.startsWith("# @example="));

  const example = /^# @example="(?<address>[^"]+)"$/u.exec(exampleLine ?? "")
    ?.groups?.["address"];

  expect(example).toBeDefined();
  expect(isIPv4(example ?? "")).toBe(true);
  expect(example ?? "").toMatch(
    /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u
  );
});
