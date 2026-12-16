import * as Rivet from "@alchemy.run/rivet";
import { Admission, Admit, Grant, admitJson } from "@word-rally/core/protocol";
import {
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Redacted,
  Schema,
} from "effect";
import { Digest } from "effect/crypto";
import { HttpServerRequest } from "effect/http";

import type { actor } from "../../src/rooms/actor.ts";
import { proof } from "../../src/rooms/broker.ts";
import type { RoomStorage } from "../../src/rooms/play.ts";
import { Room } from "../../src/rooms/seats.ts";

type Handlers = Effect.Success<typeof actor>;

type Peer = Parameters<Handlers["webSocketMessage"]>[0];

export const upgradeFixture = Effect.fnUntraced(function* upgradeFixture<
  A extends Handlers,
>(boot: Effect.Effect<A, never, Rivet.DurableObjectState>) {
  const finished = yield* Deferred.make<true>();
  const rows = new Map<string, unknown>();
  const live = new Set<Peer>();
  const closes: unknown[] = [];
  const frames: unknown[] = [];
  let attachment: string | null = null;
  let alarm: number | null = null;
  let barrier = Effect.void;
  let delivery = Effect.void;

  const storage: RoomStorage = {
    get: (key) => Effect.sync(() => rows.get(key)),
    put: (key, value) =>
      Effect.sync(() => {
        rows.set(key, value);
      }),
    deleteAll: () => Effect.sync(() => rows.clear()),
    getAlarm: () => Effect.sync(() => alarm),
    setAlarm: (time) =>
      Effect.sync(() => {
        alarm = Number(time);
      }),
    deleteAlarm: () =>
      Effect.sync(() => {
        alarm = null;
      }),
    transaction: (body) =>
      Effect.suspend(() => barrier.pipe(Effect.andThen(body))),
  };

  const socket: Peer = {
    deserializeAttachment: () => attachment,
    serializeAttachment: (value) => {
      attachment = Schema.decodeUnknownSync(Schema.String)(value);
    },
    send: (data) =>
      delivery.pipe(
        Effect.andThen(
          Effect.sync(() => {
            frames.push(data);
          })
        )
      ),
    close: (code, reason) =>
      Effect.sync(() => {
        closes.push([code, reason]);
        live.delete(socket);
      }),
  };

  const state = {
    id: { name: "ABCD" },
    storage,
    getWebSockets: () => Effect.sync(() => [...live]),
    waitUntil: (work: Effect.Effect<void>) =>
      work.pipe(
        Effect.tap(() => Deferred.succeed(finished, true)),
        Effect.forkChild({ startImmediately: true }),
        Effect.asVoid
      ),
  };

  // Rivet.upgrade reads this request-local service. Only the adapter's
  // consumed operations are implemented; no platform globals are installed.
  const pending = {
    accept: () =>
      Effect.sync(() => {
        live.add(socket);

        return socket;
      }),
  };

  const State = Context.Service<Rivet.DurableObjectState, typeof state>(
    Rivet.DurableObjectState.key
  );

  const Pending = Context.Service<typeof pending>("Rivet.PendingWebSocket");

  const handlers = yield* boot.pipe(
    Effect.provideService(State, state),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ RIVET_TOKEN: "fixture" })
      )
    )
  );

  const fetch = (path = "/socket", upgrade = "WebSocket") =>
    handlers.fetch.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request(`https://game.test${path}`, {
            headers: upgrade ? { upgrade } : {},
          })
        )
      ),
      Effect.provideService(Pending, pending)
    );

  const secret = yield* proof(Redacted.make("fixture")).pipe(
    Effect.provide(Digest.layerWebCrypto)
  );

  const grant = yield* Schema.decodeUnknownEffect(Grant)(
    yield* handlers.admit(secret, Admission.cases.Create.make({}))
  );

  const ticket = yield* Schema.encodeEffect(admitJson)(
    Admit.make({ ticket: grant.ticket })
  );

  return {
    handlers,
    fetch,
    closes,
    frames,
    finished,
    send: (data = ticket) => handlers.webSocketMessage(socket, data),
    close: () => {
      live.delete(socket);

      return handlers.webSocketClose(socket);
    },
    pause: (wait: Effect.Effect<void>) => {
      barrier = wait;
    },
    pauseDelivery: (wait: Effect.Effect<void>) => {
      delivery = wait;
    },
    attached: () => attachment !== null,
    room: () => Schema.decodeUnknownSync(Room)(rows.get("room")),
  };
});
