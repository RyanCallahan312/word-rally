# Alchemy effect-cluster additions

**Session ID:** ses_d98823ba2ffeLf1dX9IGetWvow **Created:** 12/11/2026, 5:43:45 PM **Updated:** 12/11/2026, 5:52:03 PM

---

## User

What does @alchemy 's `effect-cluster` add on top of @effect 's cluster module?

---

## Assistant

**Effect Cluster gives you the distributed runtime. Alchemy's `@alchemy.run/effect-cluster` gives you a way to deploy, host, and consume that runtime as infrastructure.**

It's mostly an infrastructure and integration layer, with some genuinely new runtime functionality.

## How they fit together

```mermaid
graph TD
    App["Your application<br/>Entities, workflows, RPCs"]

    subgraph Alchemy["Alchemy effect-cluster"]
        Resources["Infrastructure declarations"]
        Gateway["Typed gateway & client bindings"]
        Pools["Runner pools & placement"]
    end

    subgraph Effect["Effect Cluster"]
        Entities["Entity lifecycle & messaging"]
        Sharding["Sharding & coordination"]
        Persistence["Message persistence"]
    end

    Infra["Docker · AWS · GCP · Kubernetes<br/>Fly · Hetzner · Railway"]

    App --> Resources
    App --> Gateway
    Resources --> Pools
    Gateway --> Entities
    Pools --> Sharding
    Entities --> Sharding
    Sharding --> Persistence
    Pools --> Infra
```

## What each provides

| Capability | Effect Cluster | Alchemy effect-cluster |
| --- | --- | --- |
| Typed entities and RPCs | Native | Reuses Effect |
| Entity lifecycle and mailboxes | Native | Reuses Effect |
| Sharding and rebalancing | Native | Configures placement |
| Durable messaging | Native | Provisions and connects storage |
| Workflows, singletons, crons | Native | Deployable resources |
| HTTP transport | Native | Configures and hosts it |
| Database provisioning | — | Managed or existing Postgres |
| Runner provisioning | — | Provider-specific compute pools |
| Application-facing gateway | Proxy primitives | Automatically deployed and authenticated |
| Infrastructure dependency injection | — | Native Alchemy bindings |
| Durable Object hosting | Separate Effect platform package | Integrated alternative runtime |
| Object storage abstraction | — | Alchemy `ObjectHost` integration |

## 1. Infrastructure as dependencies

This is probably the biggest addition.

With vanilla Effect Cluster, you compose your runtime yourself:

```ts
const Cluster = NodeClusterHttp.layer({
  transport: "http",
  storage: "sql",
}).pipe(
  Layer.provide(
    PgClient.layerConfig({
      url: Config.Redacted("DATABASE_URL"),
    })
  )
);

const Main = RoomLive.pipe(Layer.provide(Cluster));
```

You still need to arrange the database, compute, networking, deployment, configuration, and discovery.

With Alchemy, infrastructure itself becomes a Layer:

```ts
import * as ClusterDocker from "@alchemy.run/effect-cluster/Docker";

export const Database = ClusterDocker.Database("Cluster");

export const Default = ClusterDocker.SwarmPool("Default", {
  replicas: 2,
}).pipe(Layer.provide(Database));
```

You then provide that pool to your entity implementation.

Alchemy collects the implementations assigned to the pool, bundles them into a runner program, builds the image, and provisions the infrastructure.

You can swap the Docker pool for an AWS ECS pool or a Kubernetes deployment without rewriting the entity's business logic.

[PoolHost.ts](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/effect-cluster/src/internal/PoolHost.ts#L1-L58) · [SwarmPool.ts](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/effect-cluster/src/Docker/SwarmPool.ts#L96-L140)

## 2. Pools as a deployment and scaling boundary

Effect already has **shard groups**. Alchemy turns them into deployable infrastructure units.

For example, you could have:

```mermaid
graph TD
    DB[(Shared Postgres)]

    subgraph A["Interactive pool · 3 replicas"]
        Room["Room entity"]
        Cart["Cart entity"]
    end

    subgraph B["Background pool · 8 replicas"]
        Import["Import workflow"]
        Billing["Billing workflow"]
        Cleanup["Cleanup cron"]
    end

    A --> DB
    B --> DB
```

Each pool can have different compute resources, replica counts, and hosted workloads while participating in the same cluster.

Alchemy maps those placements onto Effect's existing shard-group machinery.

[Bootstrap.ts:282–345](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/effect-cluster/src/internal/Bootstrap.ts#L282-L345)

## 3. Location-transparent clients

This is arguably the most valuable application-level feature.

With Alchemy, accessing an entity looks like accessing any other service:

```ts
const rooms = yield * Room;
const lobby = yield * rooms.getByName("lobby");

yield * lobby.Join({ name: "sam" });
```

The same code works from a runner, Lambda, Worker, or container.

Alchemy selects the appropriate communication path:

- **Inside the cluster:** Uses Effect's native `Entity.client` through `Sharding`.
- **Outside the cluster:** Uses an authenticated HTTP RPC gateway that Alchemy deploys and binds into the caller.

External callers don't need database access, knowledge of runner addresses, or their own cluster runtime.

Effect already provides `EntityProxy` and `EntityProxyServer`. Alchemy's contribution is making the gateway, authentication, deployment, and client binding automatic.

[Gateway.ts:243–342](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/effect-cluster/src/internal/Gateway.ts#L243-L342) · [Effect EntityProxyServer.ts](https://github.com/Effect-TS/effect/blob/0029d511f3135e7c5f35d574de0b8efd325fcb48/packages/effect/src/cluster/EntityProxyServer.ts#L1-L10)

## 4. Alternative execution models

This is where Alchemy goes beyond infrastructure orchestration.

For traditional compute providers, Alchemy literally constructs Effect's own:

```ts
NodeClusterHttp.layer({
  transport: "http",
  storage: "sql",
  shardingConfig: {/* ... */},
});
```

It also uses Effect's `ClusterWorkflowEngine.layer`, `Singleton.make`, and `ClusterCron.make`.

But for **Cloudflare and workerd**, Alchemy implements a different runtime behind Effect's abstractions.

| Traditional runners                 | Durable Objects                 |
| ----------------------------------- | ------------------------------- |
| Entity assigned to a shard          | Entity mapped to a named object |
| Runner owns multiple shards         | Platform owns object placement  |
| Postgres message storage            | Object-local SQLite             |
| Runner polls for scheduled messages | Object alarms                   |
| Explicit runner replicas            | Platform-managed instances      |

Alchemy implements its own `Sharding` adapter and entity runtime for this model, preserving the Effect entity programming interface.

One important nuance: the attached Effect repository also has its own experimental `@effect/platform-cloudflare` implementation, including an Alchemy integration. Durable Object support is therefore **not exclusive to Alchemy**.

[Alchemy ObjectSharding.ts](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/effect-cluster/src/internal/ObjectSharding.ts#L1-L14) · [Alchemy EntityRuntime.ts](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/effect-cluster/src/internal/EntityRuntime.ts#L1-L33) · [Effect CloudflareCluster.ts](https://github.com/Effect-TS/effect/blob/0029d511f3135e7c5f35d574de0b8efd325fcb48/packages/platform/cloudflare/src/CloudflareCluster.ts#L1-L13)

## 5. Durable Object semantics on ordinary infrastructure

There's also an interesting inversion in Alchemy's `layerObjectHost`.

Rather than just running Effect Cluster on Durable Objects, it can run **Durable Object-style programs on Effect Cluster**.

It provides:

- Named object instances backed by Effect entities.
- Per-object persistent key-value storage backed by Postgres.
- Alarms backed by persisted cluster messages.
- Live socket support.
- Integration with Alchemy's Domain models and AI sessions.

This is a higher-level application abstraction than vanilla Effect Cluster provides.

[ObjectHost.ts:375–419](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/effect-cluster/src/ObjectHost.ts#L375-L419)

## What it doesn't add

Alchemy doesn't fundamentally improve Effect's distributed computing semantics on conventional runners. It doesn't give you stronger consistency, automatic persistence of arbitrary in-memory entity state, or exactly-once external side effects.

In fact, Alchemy explicitly supports deploying an **existing Effect Cluster runner program unchanged**, alongside its own gateway.

[Existing programs documentation](https://alchemy.run/cluster/existing-programs)

## My take

I'd think of the relationship as three distinct layers:

- **Effect Cluster:** How distributed stateful programs execute.
- **Alchemy effect-cluster:** Where those programs execute, how they get deployed, and how other programs reach them.
- **Alchemy Domain / AI:** Higher-level programming models built on that execution substrate.

If I were designing an application around these, I'd keep my entity protocols and business logic in vanilla Effect Cluster and introduce Alchemy at the composition and deployment boundary.

That preserves portability while getting most of what Alchemy adds — particularly its infrastructure dependency graph, independently scalable pools, and transparent client bindings.

---

## User

Using `@alchemy.run/effect-cluster` could I write programs with `@effect/cluster` and deploy to rivet?

---

## Assistant

**Not out of the box — but Alchemy's architecture is remarkably close to supporting it.**

I checked both implementations in the attached repositories. Alchemy currently treats Rivet and Effect Cluster as **sibling runtimes**, rather than Rivet as a deployment target for Effect Cluster.

## What's supported today

```mermaid
graph TD
    EC["effect/cluster"]
    RK["@rivetkit/effect"]
    AC["@alchemy.run/effect-cluster"]
    AR["@alchemy.run/rivet"]

    EC --> AC
    RK --> AR
    AC --> Runners["Traditional runners + Postgres"]
    AC --> DO["Cloudflare / workerd Durable Objects"]
    AR --> Rivet["Rivet Actors"]
    AC -.->|Missing adapter| Rivet
```

You can't currently take an Alchemy `Cluster.Entity` and provide it with a `RivetCloud.Pool`. They implement different services:

- [`Cluster.PoolHost`](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/effect-cluster/src/internal/PoolHostService.ts#L12-L25)
- [`Rivet.PoolHost`](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/rivet/src/Host.ts#L19-L40)

## Interestingly, the foundation already exists

Look at the opening comment in Alchemy's [`ObjectSharding.ts`](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/effect-cluster/src/internal/ObjectSharding.ts#L1-L14):

> Effect Cluster on durable objects, in Effect's shape: there are no shards or runners to place an instance on, because a durable object (a Cloudflare Durable Object, a Rivet actor) already is one instance per name.

And [`EntityRuntime.ts`](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/effect-cluster/src/internal/EntityRuntime.ts#L1-L33):

> One entity instance on its durable object (a Cloudflare Durable Object, a Rivet actor), run the way Effect Cluster's runners run one.

**Rivet is explicitly contemplated by the implementation.** However, only Cloudflare and workerd currently implement that integration.

The underlying abstractions are already designed around a host supplying:

- Named object instances.
- SQLite storage.
- Alarms.
- Remote object invocation.
- An implementation of Effect's `Sharding` service.

A Rivet adapter could reuse much of this machinery rather than reimplementing Effect Cluster.

## What I would want the API to look like

Hypothetically, with the missing adapter:

```ts
import * as ClusterRivet from "@alchemy.run/effect-cluster/Rivet";
import * as RivetCloud from "@alchemy.run/rivet/Cloud";
import * as Layer from "effect/Layer";

const ControlPlane = RivetCloud.ControlPlane("Rivet");

const Nodes = RivetCloud.Pool("Default").pipe(Layer.provide(ControlPlane));

export const Default = ClusterRivet.ActorPool("Actors").pipe(
  Layer.provide(Nodes)
);
```

Everything above the hosting layer could remain expressed in Effect Cluster's entity and RPC abstractions.

**That `ClusterRivet` module doesn't exist today.** This is the integration I'd propose.

## What you can do today instead

| Approach | Supported | Trade-off |
| --- | --- | --- |
| `effect/cluster` → Rivet Actors | ❌ | Requires a custom adapter |
| `@rivetkit/effect` → Rivet Actors | ✅ | Rivet-specific actor API |
| `effect/workflow` → Rivet | ✅ | Workflows rather than general entities |
| `@alchemy.run/domain` → Rivet or Effect Cluster | ✅ | Higher-level domain programming model |
| `effect/cluster` → Cloudflare Durable Objects | ✅ | Different hosting platform |

The workflow option is particularly interesting: Alchemy already implements Effect's `WorkflowEngine` interface on Rivet through [`Rivet.layerWorkflowEngine`](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/rivet/src/WorkflowEngine.ts#L210-L293).

And if you're primarily interested in portable business logic, [Alchemy Domain](https://alchemy.run/domain) already supports both runtimes through interchangeable hosting Layers.

## My recommendation

If your goal is **write once against Effect's native abstractions and deploy anywhere, including Rivet**, I think the missing Rivet adapter is worth exploring.

I'd start with a small proof of concept supporting:

1. `Entity.make` definitions and handlers.
2. One Rivet actor per entity ID.
3. Native `Entity.client` calls through an adapted `Sharding` service.
4. Persisted messages and recovery across actor restarts.

The fourth is the important test. Getting RPCs to reach an actor is relatively straightforward; preserving Effect Cluster's delivery, interruption, and recovery semantics is what determines whether the abstraction is genuinely portable.

Also, for Effect v4, the import is `effect/cluster`, rather than the former `@effect/cluster` package.

---

## User

I know there a special `@alchemy.run/rivet` package. what does that do differently?

---

## Assistant

`@alchemy.run/rivet` is actually **both an infrastructure provider and an Effect-native actor framework built on top of RivetKit**.

It's more than a way to deploy Rivet. Alchemy has built its own programming abstraction over Rivet Actors, modeled after Cloudflare Durable Objects, rather than Effect Cluster entities.

## How the three packages relate

```mermaid
graph TD
    App["Your Effect application"]

    App --> EC["effect/cluster<br/>Entity.make"]
    App --> RD["@alchemy.run/rivet<br/>Rivet.DurableObject"]
    App --> RK["@rivetkit/effect<br/>Actor.make"]

    EC --> AC["@alchemy.run/effect-cluster"]
    RD --> Runtime["Alchemy's Rivet actor runtime"]
    Runtime --> RivetKit["RivetKit"]
    RK --> RivetKit

    AC --> Postgres["Effect runners + Postgres"]
    AC --> CF["Cloudflare / workerd"]
    RivetKit --> Rivet["Rivet control plane + nodes"]
```

Alchemy's Rivet runtime ultimately constructs actual RivetKit actors using `actor({...})`, wiring up storage, lifecycle hooks, requests, WebSockets, and scheduled callbacks.

[Source: `rivet/src/internal/Runtime.ts:362–403`](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/rivet/src/internal/Runtime.ts#L362-L403)

## 1. A different programming model

With Effect Cluster, you define an RPC protocol and implement it:

```ts
const Counter = Entity.make("Counter", [
  Rpc.make("Increment", {
    payload: { amount: Schema.Number },
    success: Schema.Number,
  }),
]);

const CounterLive = Counter.toLayer(
  Effect.gen(function* () {
    const count = yield* Ref.make(0);

    return Counter.of({
      Increment: ({ payload }) =>
        Ref.updateAndGet(count, (n) => n + payload.amount),
    });
  })
);
```

With Alchemy Rivet, you define a Durable Object and return its methods:

```ts
export default class Counter extends Rivet.DurableObject<Counter>()(
  "Counter",
  { main: import.meta.url },
  Effect.gen(function* () {
    return Effect.gen(function* () {
      const state = yield* Rivet.DurableObjectState;

      return {
        increment: (amount: number) =>
          state.storage.transaction(
            Effect.gen(function* () {
              const count = (yield* state.storage.get<number>("count")) ?? 0;

              yield* state.storage.put("count", count + amount);

              return count + amount;
            })
          ),
      };
    });
  }).pipe(Effect.provide(Default))
) {}
```

And calling it is simply:

```ts
const counters = yield * Counter;

const result = yield * counters.getByName("visits").increment(1);
```

The important distinction is that the Rivet example has **durable application state** through its storage API. The Effect Cluster example's `Ref` is ephemeral, even if you enable persistent messaging.

[Source: Rivet README](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/rivet/README.md#L21-L85)

## 2. Different runtime semantics

This is where I think the architectural choice becomes interesting.

| Capability | Effect Cluster | Alchemy Rivet |
| --- | --- | --- |
| Primary abstraction | Entity | Durable Object / Actor |
| API definition | Schema-first RPC protocol | Effect-returning methods |
| Addressing | Entity type + ID | Actor name + key |
| Placement | Shards and runners | Rivet control plane |
| Application storage | Bring your own | Per-actor SQLite and KV |
| Storage transactions | Application-defined | Built in |
| Message persistence | Native, opt-in | Different semantics; not Effect's mailbox |
| Default concurrency | Sequential | Parallel |
| Scheduled execution | `DeliverAt`, cron | Alarms and durable callbacks |
| Idle lifecycle | Entity passivation | Actor sleep/wake |
| WebSockets | Requires integration | Built into actor runtime |
| Effect Workflows | `ClusterWorkflowEngine` | `Rivet.layerWorkflowEngine` |

### The concurrency difference is particularly important

Effect Cluster processes one message at a time per entity by default.

Alchemy Rivet allows overlapping calls to the same actor by default. A read-modify-write operation therefore needs a transaction to prevent lost updates.

Alchemy also offers `Workers.InputGate` to emulate Cloudflare's storage-gating behavior.

- [Effect entity manager](https://github.com/Effect-TS/effect/blob/0029d511f3135e7c5f35d574de0b8efd325fcb48/packages/effect/src/cluster/internal/entityManager.ts#L389)
- [Alchemy Rivet concurrency](https://alchemy.run/rivet/concurrency)

## 3. It manages the entire Rivet infrastructure

`@alchemy.run/rivet` models two separate infrastructure concerns:

- **Control plane:** Actor identity, placement, durable data, routing, and gateway.
- **Node pools:** Machines executing your actor code.

You can use managed Rivet Cloud:

```ts
import * as RivetCloud from "@alchemy.run/rivet/Cloud";

const ControlPlane = RivetCloud.ControlPlane("Rivet");

const Default = RivetCloud.Pool("Default").pipe(Layer.provide(ControlPlane));
```

Or self-host on AWS:

```ts
import * as RivetAWS from "@alchemy.run/rivet/AWS";

const ControlPlane = RivetAWS.Ec2ControlPlane("Rivet");

const Default = RivetAWS.EcsPool("Default").pipe(Layer.provide(ControlPlane));
```

Your actor implementation doesn't change.

You can even separate the control plane and compute across different providers, subject to connectivity.

[Control planes](https://alchemy.run/rivet/control-planes) · [Pools](https://alchemy.run/rivet/pools)

## 4. It supports multiple ways to write actors

You're not forced into Alchemy's Durable Object abstraction.

`@alchemy.run/rivet` can also deploy:

- Native RivetKit TypeScript actors.
- Native `@rivetkit/effect` actors.
- Rust RivetKit actors.
- Existing Rivet-compatible Docker images.

For example, you can point it at an existing `@rivetkit/effect` program:

```ts
export const Counter = Rivet.DurableObject("Counter", {
  main: "./src/main.ts",
}).pipe(Effect.provide(Default));
```

In that mode, Alchemy handles deployment, but you use RivetKit's own client and programming model rather than Alchemy's generated bindings.

[Source: `DurableObject.ts:485–512`](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/rivet/src/DurableObject.ts#L485-L512)

## 5. It implements Effect's native WorkflowEngine

This might be the most interesting part for what you're exploring.

Alchemy implements `effect/workflow`'s `WorkflowEngine` directly on Rivet Actors.

Each workflow execution gets:

- Its own actor.
- Its own SQLite execution journal.
- Durable sleeps, signals, and retries.
- Replay of completed activities from stored results.

You can therefore write native Effect workflows without coupling their business logic to Rivet.

[Source: `WorkflowEngine.ts:210–225`](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/rivet/src/WorkflowEngine.ts#L210-L225)

## Which abstraction would I choose?

It depends on what you want to be portable.

| Goal | I'd choose |
| --- | --- |
| Native Effect distributed programming | `effect/cluster` |
| Native Rivet programming with Effect | `@rivetkit/effect` |
| Stateful actors with integrated infrastructure and storage | `@alchemy.run/rivet` |
| Portable durable orchestration | `effect/workflow` |
| Portable domain models across Rivet, Cloudflare and Effect Cluster | `@alchemy.run/domain` |

**My observation is that Alchemy has effectively built two competing actor programming models, but a shared higher-level abstraction above them.**

That shared abstraction is `alchemy/Workers/ObjectHost`. Both `@alchemy.run/rivet` and `@alchemy.run/effect-cluster` implement it, and Alchemy's Domain and AI packages build on top of it.

If your underlying ambition is to write Effect-native, stateful applications without committing to a particular distributed runtime, **I'd investigate `ObjectHost` next.** That's where Alchemy's implementations actually converge.

---

## User

If I wanted to quickly make a realtime multiplayer party game where 8 people join a session and play which is the better option?

---

## Assistant

For an eight-player realtime party game, **I'd choose `@alchemy.run/rivet` over `@alchemy.run/effect-cluster`.** Specifically, I'd use `Rivet.DurableObject` with one actor per game session.

The problem maps almost perfectly onto Rivet's programming model.

## Architecture

```mermaid
graph TD
    Host["TV / Host display"]
    Players["8 players on their phones"]

    Host <-->|WebSocket| API
    Players <-->|WebSockets| API

    API["HTTP API / WebSocket upgrade"]

    API <--> Room

    subgraph Rivet["Rivet"]
        Room["GameRoom · ABCD"]
        State["Game state"]
        Timer["Round timer"]
        Storage[("SQLite")]

        Room --> State
        Room --> Timer
        Room --> Storage
    end
```

Each game session owns:

- Its four-letter join code.
- Connected players.
- Current game phase.
- Player answers and votes.
- Round timers.
- Scores.
- WebSocket connections.

No coordination between sessions is necessary.

## Why Rivet wins here

| Requirement | Rivet | Effect Cluster |
| --- | --- | --- |
| One instance per game | Native | Native |
| WebSocket connections | Built in | Additional integration |
| Broadcast to players | Built-in socket registry | Custom integration |
| Persistent game state | Per-actor SQLite/KV | Bring your own |
| Round deadlines | Alarms | Scheduled messages |
| Idle session cleanup | Automatic sleep | Entity passivation |
| Sequential command processing | Implement explicitly | Default behavior |
| Infrastructure complexity | Lower with Rivet Cloud | Higher with traditional runners |

Rivet already exposes the primitives you'd want:

```ts
const [response, socket] = yield * Rivet.upgrade();

const players = yield * state.getWebSockets();

for (const player of players) {
  yield * player.send(JSON.stringify(gameState));
}
```

You don't need to build a separate realtime messaging layer.

[WebSocket implementation](https://github.com/alchemy-run/alchemy/blob/e24e5976e3c71579eeb3c64d6ca77e08bb1ebe8d/packages/rivet/src/WebSocket.ts#L35-L65) · [Durable Object documentation](https://alchemy.run/rivet/durable-objects)

## How I'd structure the game

I'd keep the actual game engine completely independent of Rivet.

```text
src/
  game/
    GameState.ts
    Command.ts
    Event.ts
    Game.ts
    Scoring.ts

  server/
    GameRoom.ts
    Api.ts

  web/
    host/
    player/

  infrastructure/
    Rivet.ts
```

The core game would be a pure state machine using Effect Schema for its data contracts.

### Commands

```ts
type Command =
  | JoinGame
  | LeaveGame
  | StartGame
  | SubmitAnswer
  | SubmitVote
  | EndRound
  | NextRound;
```

### Game lifecycle

```mermaid
stateDiagram-v2
    [*] --> Lobby
    Lobby --> Instructions: Start
    Instructions --> Answering
    Answering --> Voting: All answered or timeout
    Voting --> Results: All voted or timeout
    Results --> Answering: Next round
    Results --> GameOver: Final round
    GameOver --> Lobby: Play again
```

### The actor's responsibilities

The Rivet actor would simply:

1. Receive a command.
2. Validate it against the current state.
3. Apply the game rules.
4. Persist the updated state.
5. Broadcast each player's appropriate view.
6. Schedule the next deadline.

I'd serialize state transitions explicitly, since Rivet allows concurrent calls by default.

I'd also send **individual player views**, rather than broadcasting the entire authoritative game state. That prevents players from inspecting other people's hidden answers or votes.

## What I'd use for the stack

| Concern         | Choice                                       |
| --------------- | -------------------------------------------- |
| Frontend        | TanStack Start + React                       |
| Game logic      | Effect + Effect Schema                       |
| Realtime        | WebSockets                                   |
| Session runtime | `@alchemy.run/rivet`                         |
| Hosting         | Rivet Cloud                                  |
| Infrastructure  | Alchemy                                      |
| Persistence     | Actor-local SQLite/KV                        |
| Authentication  | Anonymous player sessions + reconnect tokens |
| Testing         | Vitest + Effect TestClock                    |

Keep Rivet credentials server-side, with the API forwarding authenticated WebSocket upgrades.

## One alternative worth considering

If **speed to a playable prototype** is your overriding priority, I'd also seriously consider `@alchemy.run/cloudflare` with native Durable Objects.

It gives you a similar programming model, integrated WebSockets, and the ability to host the frontend, API, and game sessions on one platform. Alchemy deliberately makes its Rivet and Cloudflare Durable Object APIs similar, although their concurrency semantics differ.

I'd choose between those two before considering Effect Cluster.

## What I'd build first

Assuming this is a Jackbox-style experience rather than a physics-intensive action game:

- Host creates a room and displays a QR code.
- Eight players join from their phones without accounts.
- Host starts a 30-second round.
- Everyone submits an answer.
- Everyone votes.
- Scores appear on the shared display.
- Refreshing a phone restores its player session.

**One room, one actor, one authoritative state machine.**

I wouldn't introduce Effect Cluster, durable workflows, event sourcing, a separate database, or a message broker for the first version. The game itself is the interesting problem; Rivet already handles most of the infrastructure around it.
