import { Code } from "@word-rally/core/protocol";
import { Effect, Layer, Option, Result, Schema, Stream } from "effect";
import { SecureRandom } from "effect/crypto";
import { FetchHttpClient, Url, UrlParams } from "effect/http";
import { KeyValueStore } from "effect/persistence";
import { Socket } from "effect/socket";
import { Query } from "effect/ui";
import { BrowserHost } from "effect/ui/html";

import { Game } from "./room/app.ts";
import { normalizeCode } from "./room/model.ts";
import { canResume, services } from "./room/session.ts";
import { browserScreen } from "./theme/browser.ts";
import { Screen } from "./theme/surface.ts";

const { origin, href } = window.location;

// Why: request keyboard resizing in Chromium without sending WebKit an unsupported viewport key.
if ("virtualKeyboard" in navigator) {
  const viewport = document.querySelector<HTMLMetaElement>(
    'meta[name="viewport"]'
  );

  if (viewport) {
    viewport.content += ", interactive-widget=resizes-content";
  }
}

const storage = Layer.suspend(() =>
  Result.try(() => window.sessionStorage).pipe(
    Result.match({
      onSuccess: (store) => KeyValueStore.layerStorage(() => store),
      onFailure: () => KeyValueStore.layerMemory,
    })
  )
);

const room = services(origin).pipe(
  Layer.provide([
    FetchHttpClient.layer,
    Socket.layerWebSocketConstructorGlobal,
    storage,
  ])
);

const transition = (event: "pagehide" | "pageshow") =>
  Stream.fromEventListener<PageTransitionEvent>(window, event, {
    once: true,
    bufferSize: 1,
  }).pipe(Stream.runHead);

const mount = Effect.gen(function* mount() {
  const random = yield* SecureRandom.SecureRandom;

  const code = Url.fromString(href).pipe(
    Result.getSuccess,
    Option.map(Url.urlParams),
    Option.flatMap(UrlParams.getFirst("room")),
    Option.map(normalizeCode),
    Option.filter(Schema.is(Code)),
    Option.getOrElse(() => "")
  );

  yield* BrowserHost.mountEffect(
    Game,
    {
      origin,
      code,
      restore: yield* canResume(code),
      tab: yield* random.uuidV4(),
    },
    document.body
  );

  return yield* transition("pagehide");
}).pipe(
  Effect.scoped,
  Effect.provideService(Screen, browserScreen(window)),
  Effect.provide([room, Query.layer(), SecureRandom.layerWebCrypto])
);

const app = Effect.gen(function* app() {
  const hidden = yield* mount;

  if (Option.exists(hidden, (event) => event.persisted)) {
    yield* transition("pageshow");
    window.location.reload();
  }
});

Effect.runFork(app);
