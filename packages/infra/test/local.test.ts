import { BunServices } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import { RpcCallError } from "alchemy/Rpc";
import {
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  Redacted,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vitest";

import { waitForRoom } from "../src/local/local.ts";
import type { LocalError } from "../src/local/session.ts";
import {
  devEndpoint,
  Local,
  publishSession,
  readSession,
} from "../src/local/session.ts";
import { selectLan } from "../src/local/site.ts";
import { WrongRoom } from "../src/rooms/probe.ts";

const token = Redacted.make("test");

test("local connections reject a cloud endpoint", () => {
  const decode = Schema.decodeUnknownOption(Local);

  expect(Option.isSome(decode({ endpoint: devEndpoint, token: "test" }))).toBe(
    true
  );
  expect(
    Option.isNone(
      decode({ endpoint: "https://example.onrivet.dev", token: "test" })
    )
  ).toBe(true);
  expect(Option.isNone(decode({ endpoint: devEndpoint, token: "" }))).toBe(
    true
  );
});

it.effect(
  "retries actor startup but stops immediately on authorization or a wrong room",
  () =>
    Effect.gen(function* readiness() {
      const unavailable = new RpcCallError({
        method: "info",
        status: 503,
        cause: "starting",
      });

      const forbidden = new RpcCallError({
        method: "info",
        status: 403,
        cause: "forbidden",
      });

      let attempts = 0;

      const ping = Effect.suspend(() => {
        attempts += 1;

        return Effect.fail(attempts === 1 ? unavailable : forbidden);
      });

      const fiber = yield* ping.pipe(
        waitForRoom,
        Effect.flip,
        Effect.forkChild
      );

      yield* TestClock.adjust("45 seconds");

      expect(yield* Fiber.join(fiber)).toBe(forbidden);
      expect(attempts).toBe(2);
      expect(
        yield* Effect.fail(new WrongRoom()).pipe(waitForRoom, Effect.flip)
      ).toBeInstanceOf(WrongRoom);
    })
);

it.live("interruption revokes the published local session", () =>
  Effect.gen(function* session() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const file = path.join(dir, "token");
    const published = yield* Deferred.make<undefined, LocalError>();
    yield* fs.writeFileString(file, "stale");

    const fiber = yield* publishSession(token, file).pipe(
      Effect.tapError((error) => Deferred.fail(published, error)),
      Effect.andThen(Deferred.succeed(published, undefined)),
      Effect.andThen(Effect.never),
      Effect.scoped,
      Effect.forkChild
    );

    yield* Deferred.await(published);
    const connection = yield* readSession(file);

    expect(connection.endpoint).toBe(devEndpoint);
    expect(Redacted.value(connection.token)).toBe("test");
    expect(JSON.stringify(connection)).not.toContain("test");
    expect(yield* fs.readDirectory(dir)).toEqual(["token"]);
    yield* Fiber.interrupt(fiber);
    expect(yield* fs.readDirectory(dir)).toEqual([]);
    yield* Effect.flip(readSession(file));
  }).pipe(Effect.provide(BunServices.layer), Effect.scoped)
);

const network = (address: string) => [
  {
    address,
    family: "IPv4" as const,
    internal: false,
    netmask: "255.255.255.0",
    mac: "00:00:00:00:00:00",
    cidr: null,
  },
];

test("LAN hosting requires one private interface or an explicit private address", () => {
  const wifi = "192.168.1.31";

  const group = {
    Wifi: network(wifi),
    Tailscale: network("10.2.3.4"),
    public: network("203.0.113.8"),
  };

  expect(selectLan(group)).toBe(wifi);
  expect(selectLan(group, "203.0.113.8")).toBeUndefined();
  const multi = { ...group, Ethernet: network("172.25.3.18") };
  expect(selectLan(multi)).toBeUndefined();
  expect(selectLan(multi, wifi)).toBe(wifi);
});
