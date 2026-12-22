import { expect, test } from "vitest";

import { mutationPlan } from "./mutation.ts";

test("shared tests select all of their infra consumers once", () => {
  const plan = mutationPlan(
    ["--changed", "--base", "release", "--force"],
    (base) => {
      expect(base).toBe("release");

      return [
        "packages/infra/test/alchemy.test.ts",
        "packages/infra/src/rooms/game-room.ts",
        "packages\\infra\\test\\local.test.ts",
      ];
    }
  );

  expect(plan).toEqual({
    args: ["--force"],
    scopes: [
      "infra/rooms",
      "infra/deployment",
      "infra/local",
      "infra/platform",
    ],
  });
});

const changed = (file: string) =>
  mutationPlan(["--changed"], (base) => {
    expect(base).toBe("origin/main");

    return [file];
  }).scopes;

test("changed-only mutations distinguish shared, dependent and unrelated inputs", () => {
  expect(changed("README.md")).toEqual([]);
  expect(changed("packages/core/test/campaign.test.ts")).toEqual(["core"]);
  expect(changed("packages/core/src/protocol/wire.ts")).toEqual([
    "core",
    "web",
    "infra/rooms",
    "puzzle-compiler",
  ]);
  expect(changed("packages/infra/test/alchemy.test.ts")).toEqual([
    "infra/rooms",
    "infra/deployment",
  ]);
  expect(changed("packages/infra/test/support/fixture.ts")).toHaveLength(4);
  expect(changed("packages/test-support/setup.ts")).toHaveLength(7);
});

test("only Stryker sources and their unit suites trigger mutation", () => {
  for (const path of [
    "packages/core/src/game/campaign.ts",
    "apps/web/src/player/draft.ts",
    "packages/infra/src/cloudflare/gateway.ts",
    "packages/infra/src/deployment/target.ts",
    "packages/infra/src/rooms/actor.ts",
    "packages/puzzle-compiler/src/schema.ts",
    "packages/infra/test/rooms.oracle.ts",
    "apps/web/test/theme.oracle.ts",
    "packages/infra/test/cloudflare.test.ts",
  ]) {
    expect(changed(path)).toEqual([]);
  }

  expect(changed("packages/infra/src/deployment/smoke.ts")).toEqual([
    "infra/deployment",
  ]);
  expect(changed("apps/web/src/theme/browser.ts")).toEqual(["web"]);
  expect(changed("packages/puzzle-compiler/src/cli.ts")).toEqual([
    "puzzle-compiler",
  ]);
});

const noDiff = () => expect.fail("unexpected diff");

test("explicit scopes and full runs bypass Git and preserve Stryker flags", () => {
  expect(mutationPlan(["--changed", "--all"], noDiff).scopes).toHaveLength(7);
  expect(
    mutationPlan(["--scope", "web", "--changed", "--force"], noDiff)
  ).toEqual({
    args: ["--force"],
    scopes: ["web"],
  });
  expect(mutationPlan(["infra", "--force"], noDiff).scopes).toHaveLength(4);
  expect(() => mutationPlan(["--scope", "typo"], noDiff)).toThrow("Unknown");
  expect(() => mutationPlan(["--changed", "--base", "--stat"], noDiff)).toThrow(
    "value"
  );
});
