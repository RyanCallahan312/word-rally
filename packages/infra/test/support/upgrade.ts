import * as Cloudflare from "@alchemy.run/cloudflare";
import { Admission, Admit, Grant, admitJson } from "@word-rally/core/protocol";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Context, Deferred, Effect, Schema } from "effect";
import { HttpServerRequest } from "effect/http";

import type { actor } from "../../src/rooms/actor.ts";
import type { RoomStorage } from "../../src/rooms/play.ts";
import { Room } from "../../src/rooms/seats.ts";

type Handlers = Effect.Success<typeof actor>;

type Peer = Parameters<Handlers["webSocketMessage"]>[0];

interface NativeSocket {
  readyState: number;
  send: (data: string | Uint8Array) => void;
  close: (code: number, reason: string) => void;
  serializeAttachment: (value: string) => void;
  deserializeAttachment: () => string | null;
}

interface Options {
  readonly create?: boolean;
}

export const upgradeFixture = Effect.fnUntraced(function* upgradeFixture<
  A extends Handlers,
>(
  boot: Effect.Effect<A, never, Cloudflare.DurableObjectState | RuntimeContext>,
  settings: Options = {}
) {
  const finished = yield* Deferred.make<true>();
  const rows = new Map<string, unknown>();
  const live = new Set<NativeSocket>();
  const closes: unknown[] = [];
  const frames: unknown[] = [];
  let alarm: number | null = null;
  let server: NativeSocket | undefined;
  let barrier: Effect.Effect<void> = Effect.void;
  let delivery: Effect.Effect<void> = Effect.void;

  const createRaw = (): NativeSocket => {
    let attachment: string | null = null;

    const raw: NativeSocket = {
      readyState: 1,
      send: (data) => {
        frames.push(data);
      },
      close: (code, reason) => {
        closes.push([code, reason]);
        raw.readyState = 3;
        live.delete(raw);
      },
      serializeAttachment: (value) => {
        attachment = value;
      },
      deserializeAttachment: () => attachment,
    };

    return raw;
  };

  const wrap = (raw: NativeSocket): Peer => ({
    ws: raw,
    send: (data) =>
      delivery.pipe(
        Effect.andThen(
          Effect.sync(() => {
            raw.send(data);
          })
        )
      ),
    close: (code, reason) =>
      Effect.sync(() => {
        raw.close(code, reason);
      }),
    serializeAttachment: (value) => {
      raw.serializeAttachment(Schema.decodeUnknownSync(Schema.String)(value));
    },
    deserializeAttachment: () => raw.deserializeAttachment(),
  });

  const storage: RoomStorage = {
    get: (key) => Effect.sync(() => rows.get(key)),
    put: (key, value) =>
      Effect.sync(() => {
        rows.set(key, value);
      }),
    delete: (keys) =>
      Effect.sync(() => {
        let deleted = 0;

        for (const key of keys) {
          if (rows.delete(key)) {
            deleted += 1;
          }
        }

        return deleted;
      }),
    list: (listOptions) =>
      Effect.sync(() => {
        const prefix = listOptions?.prefix ?? "";
        const limit = listOptions?.limit;

        const entries = [...rows.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .toSorted(([left], [right]) => {
            if (left < right) {
              return -1;
            }

            if (left > right) {
              return 1;
            }

            return 0;
          });

        return new Map(limit === undefined ? entries : entries.slice(0, limit));
      }),
    deleteAll: () =>
      Effect.sync(() => {
        rows.clear();
      }),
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
      Effect.suspend(() =>
        barrier.pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const snapshot = new Map(rows);
              const previousAlarm = alarm;

              return body.pipe(
                Effect.onError(() =>
                  Effect.sync(() => {
                    rows.clear();

                    for (const [key, value] of snapshot) {
                      rows.set(key, value);
                    }

                    alarm = previousAlarm;
                  })
                )
              );
            })
          )
        )
      ),
  };

  const state = {
    id: { name: "ABCD" },
    storage,
    getWebSockets: () => Effect.sync(() => [...live].map(wrap)),
    acceptWebSocket: (
      socket: { readonly ws: NativeSocket },
      _tags?: readonly string[]
    ) =>
      Effect.sync(() => {
        server = socket.ws;
        live.add(socket.ws);
      }),
    waitUntil: (work: Effect.Effect<void>) =>
      work.pipe(
        Effect.tap(() => Deferred.succeed(finished, true)),
        Effect.forkChild({ startImmediately: true }),
        Effect.asVoid
      ),
  };

  const State = Context.Service<Cloudflare.DurableObjectState, typeof state>(
    Cloudflare.DurableObjectState.key
  );

  const handlers = yield* boot.pipe(
    Effect.provideService(State, state),
    Effect.provide(RuntimeContext.phantom)
  );

  let pairs = 0;

  const WebSocketPair = function WebSocketPair() {
    pairs += 1;

    return [createRaw(), createRaw()];
  };

  const withWebSocketPair = <Result, Error, Requirement>(
    effect: Effect.Effect<Result, Error, Requirement>
  ) =>
    Effect.suspend(() => {
      const NativeResponse = global.Response;
      const keys = ["WebSocketPair", "Response"] as const;

      const previous = keys.map(
        (key) => [key, Object.getOwnPropertyDescriptor(global, key)] as const
      );

      const WorkerResponse = function WorkerResponse(
        ...args: ConstructorParameters<typeof NativeResponse>
      ) {
        const [body, init] = args;

        return new NativeResponse(
          body,
          init?.status === 101 ? { ...init, status: 200 } : init
        );
      };

      Reflect.set(global, "WebSocketPair", WebSocketPair);
      Reflect.set(global, "Response", WorkerResponse);

      return effect.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            for (const [key, descriptor] of previous) {
              if (descriptor) {
                Object.defineProperty(global, key, descriptor);
              } else {
                Reflect.deleteProperty(global, key);
              }
            }
          })
        )
      );
    });

  const fetch = (path = "/socket", upgrade = "WebSocket", method = "GET") =>
    withWebSocketPair(
      handlers.fetch.pipe(
        Effect.provideService(State, state),
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request(`https://game.test${path}`, {
              method,
              headers: upgrade ? { upgrade } : {},
            })
          )
        ),
        Effect.provide(RuntimeContext.phantom)
      )
    );

  const ticket =
    settings.create === false
      ? null
      : yield* Schema.encodeEffect(admitJson)(
          Admit.make({
            ticket: (yield* Schema.decodeUnknownEffect(Grant)(
              yield* handlers
                .admit("ABCD", Admission.cases.Create.make({}))
                .pipe(Effect.provide(RuntimeContext.phantom))
            )).ticket,
          })
        );

  const current = () => {
    if (!server) {
      throw new Error("No accepted socket");
    }

    return server;
  };

  const attached = () =>
    server !== undefined && server.deserializeAttachment() !== null;

  return {
    handlers,
    fetch,
    closes,
    frames,
    finished,
    accepted: () => live.size,
    pairs: () => pairs,
    send: (data: string | undefined = ticket ?? "") => {
      const socket = current();

      return handlers
        .webSocketMessage(wrap(socket), data)
        .pipe(Effect.provide(RuntimeContext.phantom));
    },
    close: (event: "close" | "error" = "close") => {
      const socket = current();

      live.delete(socket);
      socket.readyState = 3;

      const handler =
        event === "error" ? handlers.webSocketError : handlers.webSocketClose;

      return handler(wrap(socket)).pipe(Effect.provide(RuntimeContext.phantom));
    },
    pause: (wait: Effect.Effect<void>) => {
      barrier = wait;
    },
    pauseDelivery: (wait: Effect.Effect<void>) => {
      delivery = wait;
    },
    attached,
    room: () => Schema.decodeUnknownSync(Room)(rows.get("room")),
  };
});
