import * as Cloudflare from "@alchemy.run/cloudflare";
import { Config, Effect, Redacted, Schema } from "effect";

import type { Target } from "#deployment/target";

const Email = Schema.String.check(
  Schema.isPattern(/^[^@\s,;*]+@[^@\s,;*]+\.[^@\s,;*]+$/u)
);

const accessHost =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+cloudflareaccess\.com$/u;

export const isAccessLogin = (
  hostname: string,
  status: number,
  location: string | undefined
) => {
  if (status !== 302 || !location || !URL.canParse(location)) {
    return false;
  }

  const url = new URL(location);

  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.port === "" &&
    url.hostname.length <= 253 &&
    accessHost.test(url.hostname) &&
    url.pathname === `/cdn-cgi/access/login/${hostname}`
  );
};

// Safety: The deployer's identity must never select who can enter the stage.
export const gatewayDomain = Effect.fn("WordRally.gatewayDomain")(
  function* domain(target: Target) {
    if (target.isProduction) {
      return target.hostname;
    }

    const email = yield* Config.schema(
      Schema.Redacted(Email),
      "WORD_RALLY_ACCESS_EMAIL"
    );

    const pin = yield* Config.schema(
      Schema.String.check(Schema.isUUID()),
      "WORD_RALLY_ACCESS_IDP_ID"
    );

    const application = yield* Cloudflare.Access.Application("Access", {
      type: "self_hosted",
      name: `Word Rally ${target.stage}`,
      domain: target.hostname,
      appLauncherVisible: false,
      allowedIdps: [pin],
      policies: [
        {
          name: "Word Rally owner",
          decision: "allow",
          include: [{ email: Redacted.value(email) }],
        },
      ],
    });

    // Invariant: The domain depends on Access so it is created last and removed first.
    return application.domain;
  }
);
