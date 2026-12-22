import type { RpcCallError } from "alchemy/Rpc";
import { Effect, Layer } from "effect";
import { SecureRandom } from "effect/crypto";
import type { HttpServerRequest } from "effect/http";

import type { RoomNamespace } from "../../src/cloudflare/admission.ts";

type RoomStub = ReturnType<RoomNamespace["getByName"]>;

export interface RoomHandlers {
  readonly admit?: (
    code: string,
    request: Parameters<RoomStub["admit"]>[1]
  ) => Effect.Effect<unknown, RpcCallError>;
  readonly info?: (code: string) => Effect.Effect<unknown, RpcCallError>;
  readonly fetch?: (
    code: string,
    request: HttpServerRequest.HttpServerRequest
  ) => ReturnType<RoomStub["fetch"]>;
}

const unexpected = (method: string) =>
  Effect.sync(() => {
    throw new Error(`Unexpected GameRoom.${method} call`);
  });

const roomNamespace = (handlers: RoomHandlers): RoomNamespace => ({
  getByName: (name) => ({
    admit: (code, request) =>
      handlers.admit ? handlers.admit(code, request) : unexpected("admit"),
    info: (code) => (handlers.info ? handlers.info(code) : unexpected("info")),
    fetch: (request) =>
      handlers.fetch ? handlers.fetch(name, request) : unexpected("fetch"),
  }),
});

// Replace the Durable Object namespace and entropy at the Worker boundary.
// Tests exercise the real gateway and admission codecs against these stubs.
export const workerRuntime = (
  handlers: RoomHandlers,
  bytes: (size: number) => Uint8Array = (size) => new Uint8Array(size)
) => ({
  rooms: roomNamespace(handlers),
  random: Layer.succeed(SecureRandom.SecureRandom, SecureRandom.make(bytes)),
});
