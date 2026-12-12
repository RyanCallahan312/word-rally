import { Code } from "@starter/core/protocol";
import { Effect, Fiber, Layer, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { Query } from "effect/ui";
import { BrowserHost } from "effect/ui/html";

import { Game } from "./room/app.ts";
import { loadSeat, services } from "./room/session.ts";

const { origin, search } = window.location;
const scanned = new URLSearchParams(search).get("room")?.toUpperCase();
const code = Schema.is(Code)(scanned) ? scanned : "";
const prior = loadSeat(sessionStorage);

const app = Effect.gen(function* mount() {
  const random = yield* SecureRandom.SecureRandom;

  const props = {
    origin,
    code,
    restore: !!prior && (!code || prior.code === code),
    tab: yield* random.uuidV4(),
  };

  const mounted = BrowserHost.mount(Game, props, document.body).pipe(
    Layer.provide([services(origin, sessionStorage), Query.layer()])
  );

  return yield* Layer.launch(mounted);
}).pipe(Effect.provide(SecureRandom.layerWebCrypto));

const run = Effect.runFork(app);

window.addEventListener("pagehide", () => Effect.runFork(Fiber.interrupt(run)));

window.addEventListener("pageshow", (event) => {
  if (event.persisted) {
    window.location.reload();
  }
});
