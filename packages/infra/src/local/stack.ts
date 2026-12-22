import * as Cloudflare from "@alchemy.run/cloudflare";
import { Runtime } from "@alchemy.run/cloudflare-runtime/core";
import type { Module } from "@alchemy.run/cloudflare-runtime/core";
import { WorkerProxy } from "@alchemy.run/cloudflare-runtime/core/proxy/WorkerProxy";
import { getCompatibility } from "@alchemy.run/cloudflare/Workers/Compatibility";
import { materializeRuntimeBindings } from "@alchemy.run/cloudflare/Workers/RuntimeBindings";
import {
  WorkerBundle,
  workerBundleOptions,
} from "@alchemy.run/cloudflare/Workers/Sources/Rolldown";
import { Stack } from "alchemy";
import { Stage } from "alchemy/Stage";
import { inMemoryState } from "alchemy/State";
import { Console, Effect, Schema, ScopedRef } from "effect";

import Gateway from "#cloudflare/gateway";
import { stackName } from "#deployment/target";
import { health, LocalError } from "#local/session";
import { GameRoom } from "#rooms/rooms";

const stack = { name: stackName, stage: "local" };
export const accountId = "local";

// Why: Compile the actual Worker declaration and its Effect exports without planning a deployment.
const app = Stack(
  stack.name,
  { providers: Cloudflare.providers(), state: inMemoryState() },
  Gateway.pipe(
    Effect.map((worker) => ({ id: worker.LogicalId, props: worker.Props }))
  )
).pipe(Effect.provideService(Stage, stack.stage), Effect.scoped);

const roomBinding = Schema.Struct({
  type: Schema.Literal("durable_object_namespace"),
  name: Schema.NonEmptyString,
  className: Schema.Literal(GameRoom.LogicalId),
});

const bindingEnvelope = Schema.Struct({
  bindings: Schema.NonEmptyArray(Schema.Unknown),
});

const bundle = Effect.gen(function* bundle() {
  const {
    output: { id, props },
    bindings,
  } = yield* app;

  const { assets } = props;

  if (
    assets === undefined ||
    Schema.is(Schema.String)(assets) ||
    assets.directory === undefined ||
    assets.directory === ""
  ) {
    return yield* new LocalError({
      message: "Gateway must declare a web assets directory.",
    });
  }

  const envelope = yield* Schema.decodeUnknownEffect(bindingEnvelope)(
    bindings[id]?.find(({ sid }) => sid === GameRoom.LogicalId)?.data
  );

  const room = yield* Schema.decodeUnknownEffect(roomBinding)(
    envelope.bindings[0]
  );

  const compatibility = getCompatibility(props);
  const bundler = yield* WorkerBundle;

  const { files } = yield* bundler.build(
    workerBundleOptions({ id, props, stack, compatibility })
  );

  const modules: Module[] = [];

  for (const file of files) {
    if (file.path.endsWith(".map")) {
      continue;
    }

    if (!file.path.endsWith(".js") && !file.path.endsWith(".mjs")) {
      return yield* new LocalError({
        message: `Unsupported Gateway module: ${file.path}`,
      });
    }

    modules.push({
      type: "ESModule",
      name: file.path,
      content: Schema.is(Schema.String)(file.content)
        ? file.content
        : new TextDecoder().decode(file.content),
    });
  }

  return { assets, compatibility, modules, room };
}).pipe(Effect.withSpan("Local.bundle"));

export const serve = Effect.fn("Local.serve")(function* serve(
  host: string,
  port: number,
  name: string
) {
  const proxy = yield* (yield* WorkerProxy).serve({
    host,
    port,
    strictPort: true,
  });

  const origin = `http://${host}:${proxy.url.port}`;
  const runtime = yield* Runtime;
  const worker = yield* ScopedRef.fromAcquire(Effect.void);

  const start = Effect.fn("Local.start")(function* start({
    assets,
    compatibility,
    modules,
    room,
  }: Effect.Success<typeof bundle>) {
    const uniqueKey = `${name}-${room.className}`;

    const bindings = yield* materializeRuntimeBindings(
      {
        name,
        hasAssets: true,
        bindingDescriptors: [{ ...room, namespaceId: uniqueKey }],
      },
      { accountId, selfUrl: origin, stack }
    );

    const upstream = yield* runtime.start({
      name,
      publicUrl: origin,
      modules,
      // Why: Refresh after a rebuild must load the new client, including unversioned scripts.
      assets: { ...assets, headers: "/*\n  Cache-Control: no-store" },
      bindings,
      compatibilityDate: compatibility.date,
      compatibilityFlags: compatibility.flags,
      durableObjectNamespaces: [
        { className: room.className, sql: true, uniqueKey },
      ],
    });

    yield* proxy.set(upstream);
    yield* health(origin);
    yield* Console.log(`Word Rally at ${origin} (workerd)`);
  });

  const replace = Effect.fnUntraced(function* replace(
    built: Effect.Success<typeof bundle>
  ) {
    // Invariant: Close the process and its WebSockets before the next process opens the same SQLite files.
    yield* proxy.unset();
    yield* ScopedRef.set(worker, Effect.void);
    yield* ScopedRef.set(worker, start(built)).pipe(
      Effect.tapError(() => proxy.fail("Gateway failed to start."))
    );
  });

  const initial = yield* bundle;
  yield* replace(initial);

  return {
    origin,
    restart: replace(initial),
    reload: bundle.pipe(Effect.flatMap(replace)),
  };
});
