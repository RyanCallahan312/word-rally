import assert from "node:assert/strict";

import {
  Admission,
  Code,
  Connection,
  messageJson,
} from "@word-rally/core/protocol";
import type {
  AdmissionData,
  AdmissionResponse,
  MessageData,
} from "@word-rally/core/protocol";
import { sleepWitness } from "@word-rally/test-support/sync";
import { Clock, Context, Effect, Layer, Predicate, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { KeyValueStore } from "effect/persistence";
import { Socket } from "effect/socket";
import { Component, Query } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestHtmlHost } from "effect/ui/html/testing";
import { TestHost, TestQuery } from "effect/ui/testing";

import { Game } from "../src/room/app.ts";
import type { Props } from "../src/room/model.ts";
import { preloadLink, services } from "../src/room/session.ts";

export const origin = "https://game.test";
export const code = Code.make("ABCD");
export const player = "June";
export const guess = HtmlLocator.label("Your guess");
export const send = HtmlLocator.role("button", { name: "Send" });

export const grant = (ticket: string) =>
  Connection.make({
    code,
    player,
    credential: "seat",
    ticket,
    protocols: ["game"],
    url: "/api/rooms/ABCD/socket",
  });

class Peer extends EventTarget implements Socket.WebSocketLike {
  readyState = 1;
  readonly writes: string[] = [];
  readonly releases: number[] = [];

  send(data: string | Uint8Array) {
    this.writes.push(
      Schema.is(Schema.String)(data) ? data : new TextDecoder().decode(data)
    );
  }

  close(status = 1000) {
    this.releases.push(status);
  }

  disconnect(status: number) {
    this.dispatchEvent(Object.assign(new Event("close"), { code: status }));
  }

  receive(message: MessageData) {
    this.dispatchEvent(
      new MessageEvent("message", {
        data: Schema.encodeSync(messageJson)(message),
      })
    );
  }
}

// The mounted game uses its real session. Only the browser and network are in memory.
export const room = (
  ...responses: readonly (typeof AdmissionResponse.Type)[]
) => {
  const saved = new Map<string, string>();

  const storage: Storage = {
    get length() {
      return saved.size;
    },
    key: (index) => [...saved.keys()][index] ?? null,
    clear: () => {
      saved.clear();
    },
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => {
      saved.set(key, value);
    },
    removeItem: (key) => {
      saved.delete(key);
    },
  };

  const admissions: AdmissionData[] = [];
  const sockets: Peer[] = [];
  const firstSocket = new Peer();

  const http = HttpClient.make((request, url) =>
    Effect.gen(function* admit() {
      assert.equal(request.method, "POST");
      assert.ok(Predicate.isTagged(request.body, "Uint8Array"));
      const body = new TextDecoder().decode(request.body.body);
      const reply = responses[admissions.length];
      assert.ok(reply !== undefined, "Unexpected admission request");

      const latest = yield* Schema.decodeEffect(
        Schema.fromJsonString(Admission)
      )(body).pipe(Effect.orDie);

      admissions.push(latest);
      assert.equal(
        url.href,
        Admission.guards.Create(latest)
          ? `${origin}/api/rooms`
          : `${origin}/api/rooms/ABCD/admissions`
      );

      const status = Schema.is(Connection)(reply) ? 200 : 409;

      return HttpClientResponse.fromWeb(
        request,
        Response.json(reply, { status })
      );
    })
  );

  let denyNextOpen = false;

  const failNextOpen = () => {
    denyNextOpen = true;
  };

  const platform = Layer.mergeAll(
    KeyValueStore.layerStorage(() => storage),
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.succeed(Socket.WebSocketConstructor, (url, protocols) => {
      assert.equal(url, "wss://game.test/api/rooms/ABCD/socket");
      assert.deepEqual(protocols, ["game"]);

      if (denyNextOpen) {
        denyNextOpen = false;
        throw new DOMException("Network unavailable", "NetworkError");
      }

      const socket = sockets.length === 0 ? firstSocket : new Peer();
      sockets.push(socket);

      return socket;
    })
  );

  const runtime = services(origin).pipe(Layer.provide(platform));

  return { admissions, sockets, storage, runtime, failNextOpen, firstSocket };
};

export const hosts = Layer.merge(TestHtmlHost.layer(), TestQuery.layer()).pipe(
  Layer.provideMerge(TestHost.layer())
);

export class Room extends Context.Service<
  Room,
  ReturnType<typeof room> & {
    readonly sleeps: Effect.Success<ReturnType<typeof sleepWitness>>;
  }
>()("test/Room") {
  static readonly make = (
    ...responses: readonly (typeof AdmissionResponse.Type)[]
  ) =>
    sleepWitness().pipe(
      Effect.map((sleeps) => ({ ...room(...responses), sleeps }))
    );

  static readonly layer = (
    ...responses: readonly (typeof AdmissionResponse.Type)[]
  ) => Layer.effect(this, this.make(...responses));
}

export const configured = (
  saved: string | undefined,
  ...responses: readonly (typeof AdmissionResponse.Type)[]
) =>
  Layer.unwrap(
    Room.useSync((test) => {
      if (saved !== undefined) {
        test.storage.setItem("word-rally.room.v1", saved);
      }

      return test.runtime.pipe(
        Layer.provideMerge(hosts),
        Layer.provideMerge(Layer.succeed(Clock.Clock, test.sleeps.clock))
      );
    })
  ).pipe(Layer.provideMerge(Room.layer(...responses)));

export const runtime = (
  ...responses: readonly (typeof AdmissionResponse.Type)[]
) => configured(undefined, ...responses);

// A mount normally creates a private cache. Bind this test's observed cache
// inside the tree so TestQuery sees the same streams as the component.
export const mountGame = Effect.fn("test.mountGame")(function* mountGame(
  props: typeof Props.Type
) {
  const cache = yield* Query.Cache;
  const observed = Component.provide(Game, [Layer.succeed(Query.Cache, cache)]);

  return yield* HtmlPlay.make(observed, props);
});

export const join = Effect.gen(function* join() {
  yield* Effect.tryPromise({
    try: preloadLink,
    catch: () => "Link preload failed" as const,
  });

  const phone = yield* mountGame({
    origin,
    code,
    restore: false,
    tab: "phone",
  });

  yield* phone.type(HtmlLocator.label("Nickname"), "  June  ");
  yield* phone.click("Join game");

  return phone;
}).pipe(Effect.withSpan("test.join"));
