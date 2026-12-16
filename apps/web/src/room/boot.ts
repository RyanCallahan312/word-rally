import { Code, Nickname } from "@word-rally/core/protocol";
import { Context, Effect, Layer, Option, Result, Schema, Stream } from "effect";
import { SecureRandom } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { KeyValueStore } from "effect/persistence";
import { Socket } from "effect/socket";
import { Component, Query } from "effect/ui";
import { BrowserHost } from "effect/ui/html";

import { Entry } from "#room/admission";
import type { Preflight, RequestData } from "#room/admission";
import { Game } from "#room/app";
import { canResume, services } from "#room/session";
import { observeScreen } from "#theme/browser";
import { Screen } from "#theme/surface";

const storage = Layer.suspend(() =>
  Result.try(() => window.sessionStorage).pipe(
    Result.match({
      onSuccess: (store) => KeyValueStore.layerStorage(() => store),
      onFailure: () => KeyValueStore.layerMemory,
    })
  )
);

const room = (origin: string, preflight?: Preflight) =>
  services(origin, preflight).pipe(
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

const launch = (
  origin: string,
  code: string,
  entry?: RequestData,
  name?: string,
  preflight?: Preflight
) => {
  const run = Effect.gen(function* run() {
    const hidden = yield* Effect.gen(function* mount() {
      const random = yield* SecureRandom.SecureRandom;
      const restore = entry ? false : yield* canResume(code);
      document.body.replaceChildren();

      const screen = Layer.effectContext(
        observeScreen(window).pipe(
          Effect.map((value) => Context.make(Screen, value))
        )
      );

      yield* BrowserHost.mountEffect(
        Component.provide(Game, [screen]),
        {
          origin,
          code,
          restore,
          tab: yield* random.uuidV4(),
          entry,
          name,
        },
        document.body
      );

      return yield* transition("pagehide");
    }).pipe(
      Effect.scoped,
      Effect.provide([
        room(origin, preflight),
        Query.layer(),
        SecureRandom.layerWebCrypto,
      ])
    );

    if (Option.exists(hidden, (event) => event.persisted)) {
      yield* transition("pageshow");
      window.location.reload();
    }
  });

  Effect.runFork(run);
};

export const bootHost = (origin: string, preflight?: Preflight) => {
  launch(origin, "", Entry.cases.Host.make({ index: 1 }), undefined, preflight);
};

export const bootJoin = (
  origin: string,
  code: string,
  name: string,
  preflight?: Preflight
) => {
  const entry =
    Schema.is(Code)(code) && Schema.is(Nickname)(name)
      ? Entry.cases.Join.make({ code, name, index: 1 })
      : undefined;

  launch(origin, code, entry, name || undefined, preflight);
};

export const bootRestore = (
  origin: string,
  code: string,
  preflight?: Preflight
) => {
  launch(origin, code, undefined, undefined, preflight);
};
