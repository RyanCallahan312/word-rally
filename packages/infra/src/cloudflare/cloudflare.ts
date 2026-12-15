import * as Cloudflare from "@alchemy.run/cloudflare";
import { ConfigProvider, Layer } from "effect";

export { gatewayDomain, isAccessLogin } from "#cloudflare/access";

export { checkHostname } from "#cloudflare/host";

// Why: Rivet uses the caller's profile, so only Cloudflare gets the Word Rally override.
export const cloudflare: ReturnType<typeof Cloudflare.providers> =
  Cloudflare.providers().pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ ALCHEMY_PROFILE: "word-rally" })
      )
    )
  );
