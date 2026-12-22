import { networkInterfaces } from "node:os";

import { Config, Effect, Option, Schema } from "effect";

import { LocalError } from "#local/session";

const privateAddress = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u;
const virtual = /(?:virtual|vEthernet|docker|vmware|wsl|tailscale|utun)/iu;

export const selectLan = (
  interfaces: ReturnType<typeof networkInterfaces>,
  override?: string
) => {
  const candidates = Object.entries(interfaces).flatMap(([name, group]) =>
    (group ?? [])
      .filter(
        (info) =>
          !info.internal &&
          Schema.is(Schema.Literal("IPv4"))(info.family) &&
          privateAddress.test(info.address) &&
          (override !== undefined && override !== ""
            ? override === info.address
            : !virtual.test(name))
      )
      .map((info) => info.address)
  );

  return candidates.length === 1 ? candidates[0] : undefined;
};

export const lanAddress = (interfaces = networkInterfaces) =>
  Config.option(Config.String("WORD_RALLY_LAN_IP")).pipe(
    Effect.flatMap((override) => {
      const host = selectLan(interfaces(), Option.getOrUndefined(override));

      return host !== undefined && host !== ""
        ? Effect.succeed(host)
        : Effect.fail(
            new LocalError({
              message: "Choose a private interface with WORD_RALLY_LAN_IP",
            })
          );
    })
  );
