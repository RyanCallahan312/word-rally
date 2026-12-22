import { it } from "@effect/vitest";
import { Cause, ConfigProvider, Deferred, Effect, Fiber } from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { expect, test } from "vitest";

import { useDirectories } from "../src/local/dev.ts";
import { devPort, health, LocalError, loopback } from "../src/local/session.ts";
import { lanAddress, selectLan } from "../src/local/site.ts";
import { httpFixture } from "./support/http-fixture.ts";

type Interfaces = Parameters<typeof selectLan>[0];

const network = (address: string, internal = false) => [
  {
    address,
    family: "IPv4" as const,
    internal,
    netmask: "255.255.255.0",
    mac: "00:00:00:00:00:00",
    cidr: null,
  },
];

test("selectLan accepts only one unique non-internal private IPv4 adapter", () => {
  const wifi = "192.168.1.31";

  const group: Interfaces = {
    Wifi: network(wifi),
    Tailscale: network("10.2.3.4"),
    public: network("203.0.113.8"),
  };

  expect(selectLan({})).toBeUndefined();
  expect(selectLan({ Wifi: network(wifi) })).toBe(wifi);
  expect(selectLan({ Ethernet: network("10.2.3.4") })).toBe("10.2.3.4");
  expect(selectLan({ Ethernet: network("172.16.0.1") })).toBe("172.16.0.1");
  expect(selectLan({ Ethernet: network("172.20.1.2") })).toBe("172.20.1.2");
  expect(selectLan({ Ethernet: network("172.31.255.254") })).toBe(
    "172.31.255.254"
  );

  for (const address of [
    "172.15.255.254",
    "172.32.0.1",
    "203.0.113.8",
    "169.254.1.1",
    "100.64.0.1",
    "127.0.0.1",
    "fd00::1",
  ]) {
    expect(selectLan({ Ethernet: network(address) }), address).toBeUndefined();
  }

  expect(selectLan({ Wifi: network(wifi, true) })).toBeUndefined();
  expect(
    selectLan({
      Wifi: network(wifi).map((info) => ({
        ...info,
        family: "IPv6",
        scopeid: 1,
      })),
    })
  ).toBeUndefined();
  expect(selectLan({ Ghost: undefined })).toBeUndefined();
  expect(selectLan(group)).toBe(wifi);
  expect(selectLan(group, "203.0.113.8")).toBeUndefined();

  const multi: Interfaces = {
    ...group,
    Ethernet: network("172.25.3.18"),
  };

  expect(selectLan(multi)).toBeUndefined();
  expect(selectLan(multi, wifi)).toBe(wifi);
  expect(selectLan(multi, "172.25.3.18")).toBe("172.25.3.18");
  expect(selectLan(multi, "192.168.1.99")).toBeUndefined();

  const virtual: Interfaces = {
    "vEthernet (WSL)": network("172.17.0.1"),
    "Docker Desktop": network("192.168.65.3"),
    "VMware Network Adapter": network("192.168.56.1"),
    Tailscale: network("10.2.3.4"),
    utun3: network("10.5.0.2"),
  };

  expect(selectLan(virtual)).toBeUndefined();
  expect(selectLan(virtual, "172.17.0.1")).toBe("172.17.0.1");
});

it.effect(
  "lanAddress resolves a unique private interface or the configured override",
  () =>
    Effect.gen(function* lan() {
      const wifi = "192.168.1.31";

      const multi: Interfaces = {
        Wifi: network(wifi),
        Ethernet: network("172.25.3.18"),
        Tailscale: network("10.2.3.4"),
      };

      const resolve = (
        interfaces: Interfaces,
        settings: Readonly<Record<string, string>>
      ) =>
        lanAddress(() => interfaces).pipe(
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromUnknown(settings))
          )
        );

      expect(yield* resolve({ Wifi: network(wifi) }, {})).toBe(wifi);
      expect(yield* resolve(multi, { WORD_RALLY_LAN_IP: "172.25.3.18" })).toBe(
        "172.25.3.18"
      );
      expect(
        yield* resolve(
          { Tailscale: network("10.2.3.4") },
          {
            WORD_RALLY_LAN_IP: "10.2.3.4",
          }
        )
      ).toBe("10.2.3.4");

      const failures: readonly (readonly [
        Interfaces,
        Readonly<Record<string, string>>,
      ])[] = [
        [{}, {}],
        [multi, {}],
        [{ public: network("203.0.113.8") }, {}],
        [{ Wifi: network(wifi) }, { WORD_RALLY_LAN_IP: "203.0.113.8" }],
        [{ Wifi: network(wifi) }, { WORD_RALLY_LAN_IP: "192.168.1.99" }],
        [{ Wifi: network(wifi, true) }, { WORD_RALLY_LAN_IP: wifi }],
      ];

      for (const [interfaces, settings] of failures) {
        const failure = yield* Effect.flip(resolve(interfaces, settings));
        expect(failure).toBeInstanceOf(LocalError);
        expect(failure.message).toBe(
          "Choose a private interface with WORD_RALLY_LAN_IP"
        );
      }
    })
);

it.effect("health requires a 200 healthy JSON response from the gateway", () =>
  Effect.gen(function* probe() {
    const origin = `http://${loopback}:${devPort}`;
    const requests: string[] = [];

    const ready = yield* health(origin).pipe(
      Effect.provide(
        httpFixture((request) => {
          requests.push(`${request.method} ${request.url}`);

          return Response.json({ ok: true });
        })
      )
    );

    expect(ready).toEqual({ ok: true });
    expect(requests).toEqual([`GET ${origin}/health`]);

    for (const status of [201, 204, 400, 404, 500, 503]) {
      const failure = yield* health(origin).pipe(
        Effect.provide(
          httpFixture(
            () =>
              new Response(
                status === 204
                  ? null
                  : JSON.stringify({ ok: true, detail: "private-body" }),
                {
                  status,
                  headers: { "content-type": "application/json" },
                }
              )
          )
        ),
        Effect.flip
      );

      expect(failure).toBeInstanceOf(LocalError);
      expect(failure.message).toBe(`Gateway health returned ${status}.`);
      expect(JSON.stringify(failure)).not.toContain("private-body");
    }

    for (const response of [
      new Response("not JSON", { status: 200 }),
      Response.json({ ok: false }),
      Response.json({ ok: "true" }),
      Response.json({}),
      Response.json(null),
    ]) {
      const failure = yield* health(origin).pipe(
        Effect.provide(httpFixture(() => response)),
        Effect.flip
      );

      expect(failure).toBeDefined();
    }
  })
);

it.effect("health times out a stalled gateway probe", () =>
  Effect.gen(function* stalled() {
    const hanging = HttpClient.make(() => Effect.never);

    const fiber = yield* health(`http://${loopback}:${devPort}`).pipe(
      Effect.provideService(HttpClient.HttpClient, hanging),
      Effect.flip,
      Effect.forkChild
    );

    yield* TestClock.adjust("19 seconds");
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 second");
    const failure = yield* Fiber.join(fiber);

    expect(Cause.isTimeoutError(failure)).toBe(true);
  })
);

it.effect(
  "an interrupted stack restores the caller's Alchemy environment",
  () =>
    Effect.gen(function* restore() {
      const cases = [
        [{ ALCHEMY_DIR: "existing" }, "word-rally-test"],
        [
          { ALCHEMY_DIR: "existing", ALCHEMY_HOME: "existing-home", KEEP: "1" },
          "word-rally-dev",
        ],
        [{}, "word-rally-test"],
      ] as const;

      for (const [initial, name] of cases) {
        const env: NodeJS.ProcessEnv = { ...initial };
        const started = yield* Deferred.make<undefined>();

        const fiber = yield* useDirectories(env, name).pipe(
          Effect.andThen(Deferred.succeed(started, undefined)),
          Effect.andThen(Effect.never),
          Effect.scoped,
          Effect.forkChild
        );

        yield* Deferred.await(started);
        expect(env).toEqual({
          ...initial,
          ALCHEMY_DIR: `.cache/${name}`,
          ALCHEMY_HOME: `.cache/${name}/home`,
        });
        yield* Fiber.interrupt(fiber);
        expect(env).toStrictEqual(initial);
      }
    })
);
