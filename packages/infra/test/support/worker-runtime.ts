import type { DurableObjectStub } from "@alchemy.run/rivet";
import { makeFetchRpcStub } from "alchemy/Rpc";
import { Effect, Layer, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpServerResponse,
} from "effect/http";
import type { HttpServerRequest } from "effect/http";

import type { AdmissionRuntime } from "../../src/cloudflare/admission.ts";
import type GameRoom from "../../src/rooms/game-room.ts";

// Rivet's namespaceAt closes over platform fetch and WebSocketPair. Substitute
// its transport at the namespace boundary but use Alchemy's real RPC codec.
export const workerRuntime = (
  send: (request: Request) => Effect.Effect<Response>,
  bytes: (size: number) => Uint8Array
): AdmissionRuntime => ({
  services: Layer.merge(
    Layer.succeed(SecureRandom.SecureRandom, SecureRandom.make(bytes)),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request, _url, signal) =>
        Effect.gen(function* api() {
          const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);

          const web = yield* HttpClientRequest.toWeb(request, { signal }).pipe(
            Effect.orDie
          );

          const response = yield* send(
            new Request(web, Option.getOrUndefined(init))
          );

          return HttpClientResponse.fromWeb(request, response);
        })
      )
    )
  ),
  namespace: (name, target) => ({
    name,
    getByKey: () => {
      throw new Error("Expected single room key");
    },
    getByName: (code) => {
      const forward = (path: string, request: Request) => {
        const url = new URL(request.url);

        const dest = new URL(
          `/gateway/${encodeURIComponent(name)}/${path}${url.pathname}`,
          target.endpoint
        );

        dest.search = url.search;
        dest.searchParams.set("rvt-key", code);
        dest.searchParams.set("rvt-namespace", target.namespace);
        dest.searchParams.set("rvt-runner", target.pool);
        dest.searchParams.set("rvt-method", "getOrCreate");
        dest.searchParams.set("rvt-crash-policy", "sleep");
        const outgoing = new Request(dest.href, request);
        outgoing.headers.set("x-rivet-token", target.token);

        return send(outgoing);
      };

      return makeFetchRpcStub<DurableObjectStub<GameRoom>>({
        fetch: (request) =>
          HttpClientRequest.toWeb(request).pipe(
            Effect.flatMap((web) => forward("request", web)),
            Effect.map((response) =>
              HttpClientResponse.fromWeb(request, response)
            )
          ),
        base: {
          fetch: (request: HttpServerRequest.HttpServerRequest) =>
            forward(
              "websocket",
              new Request(new URL(request.url, "https://relay.test").href, {
                method: request.method,
                headers: request.headers,
              })
            ).pipe(
              Effect.map((response) =>
                HttpServerResponse.raw(response, { status: response.status })
              )
            ),
        },
      });
    },
  }),
});
