import * as Cloudflare from "@alchemy.run/cloudflare";
import { ConfigProvider, Layer } from "effect";

export { default as Gateway } from "#cloudflare/gateway";

export { checkHostname } from "#cloudflare/host";

// Why: Use the dedicated Word Rally login without changing the caller's profile.
export const cloudflare: ReturnType<typeof Cloudflare.providers> =
  Cloudflare.providers().pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ ALCHEMY_PROFILE: "word-rally" })
      )
    )
  );
