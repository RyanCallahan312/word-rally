import { Effect, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import type { AdmissionRuntime } from "#cloudflare/admission";
import {
  Bindings,
  handle,
  live,
  rooms,
  unavailable,
} from "#cloudflare/admission";

export { Bindings, handle } from "#cloudflare/admission";

const headers = { "cache-control": "no-store" };
const isGet = Schema.is(Schema.Literal("GET"));
const isPing = Schema.is(Schema.Struct({ roomCode: Schema.Literal("PING") }));

export const serve = Effect.fnUntraced(function* serve<E>(
  request: Request,
  ping: Effect.Effect<unknown, E>
) {
  if (!isGet(request.method)) {
    return new Response(null, { status: 405, headers: { allow: "GET" } });
  }

  const path = new URL(request.url).pathname;

  if (path === "/") {
    return Response.json(
      { service: "word-rally", health: "/health" },
      { headers }
    );
  }

  if (path !== "/health") {
    return new Response(null, { status: 404 });
  }

  // Safety: The public endpoint hides RPC errors and bindings.
  const ok = yield* ping.pipe(
    Effect.timeout("15 seconds"),
    Effect.map(isPing),
    Effect.orElseSucceed(() => false)
  );

  return Response.json({ ok }, { status: ok ? 200 : 503, headers });
});

export const makeGateway = (runtime: AdmissionRuntime) => ({
  fetch(request: Request, env: typeof Bindings.Encoded) {
    const bindings = Schema.decodeEffect(Bindings)(env);
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      return Effect.runPromise(
        bindings.pipe(
          Effect.flatMap((settings) =>
            handle(
              HttpServerRequest.fromWeb(request),
              settings,
              url.origin,
              runtime
            )
          ),
          Effect.orElseSucceed(unavailable),
          Effect.map((response) => HttpServerResponse.toWeb(response)),
          Effect.scoped
        ),
        { signal: request.signal }
      );
    }

    const ping = bindings.pipe(
      Effect.flatMap((settings) =>
        rooms(settings, runtime).getByName("PING").info()
      )
    );

    return Effect.runPromise(serve(request, ping), { signal: request.signal });
  },
});

export default makeGateway(live);
