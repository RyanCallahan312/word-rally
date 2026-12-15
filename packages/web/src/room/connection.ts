import { Machine } from "@typeonce/effect-machine";
import {
  Code,
  Command,
  Connection,
  Outcome,
  Receipt,
  Snapshot,
} from "@word-rally/core/protocol";
import { Schema } from "effect";
import type { Effect, Stream } from "effect";
import { UiSchema } from "effect/ui";

import { Offline, unavailable } from "#room/admission";

export const Signal = UiSchema.TaggedEnum({
  Board: {
    board: Snapshot,
    code: Code,
    player: Connection.fields.player,
    time: Schema.Int,
  },
  Answer: { receipt: Receipt },
  Connecting: {},
  End: { reason: Schema.String },
});

const Control = Schema.Union([
  Command.cases.StartCampaign,
  Command.cases.NextLevel,
  Command.cases.PlayAgain,
  Command.cases.Leave,
  Command.cases.SetTheme,
]);

export const Events = Machine.events({ Control: { action: Control } });

const leaving = Command.isAnyOf(["Leave"]);
const left = Schema.is(Outcome.pick(["Left"]));

const Delivery = Schema.Union([Signal.cases.Board, Signal.cases.Answer]);
const Incoming = Schema.Union([...Delivery.members, Signal.cases.End]);

export type Input = typeof Incoming.Type;

const unconfirmed = {
  reason: "Leave could not be confirmed. Reload to try reconnecting.",
  forget: false,
};

export const Link = Machine.state({
  fields: { frame: Schema.NullOr(Delivery) },
  states: {
    Socket: {
      states: {
        AwaitingBoard: {},
        Online: {},
        Confirming: { fields: { action: Control } },
      },
    },
    Disconnected: { type: "final", fields: { failure: Offline } },
    Ended: {
      type: "final",
      fields: { reason: Schema.String, forget: Schema.Boolean },
    },
  },
});

const incoming = Machine.internalEventsFromSchemas(
  ...Incoming.members,
  Offline
);

// Invariant: Each attempt owns a fresh socket. Only the surrounding stream retries admission.
export const connection = (
  receive: Stream.Stream<Input, Offline>,
  send: (action: typeof Control.Type) => Effect.Effect<void, Offline>
) =>
  Machine.make({
    id: "RoomConnection",
    root: Link,
    events: Events,
    internalEvents: incoming,
    streams: { receive },
    effects: { send },
    timers: { firstBoard: "12 seconds", confirmation: "5 seconds" },
  }).handle({
    root: () => ({ frame: null }),
    initial: { target: "Socket" },
    states: {
      Socket: {
        initial: { target: "Socket.AwaitingBoard" },
        invoke: {
          src: "receive",
          onElement: {
            stay: true,
            commands: ({ element }, enqueue) => enqueue.raise(element),
          },
          onFailure: {
            stay: true,
            commands: ({ error }, enqueue) => enqueue.raise(error),
          },
          onDone: {
            stay: true,
            commands: (_, enqueue) => enqueue.raise(unavailable(true)),
          },
        },
        on: {
          Offline: {
            target: "Disconnected",
            data: ({ event }) => ({ failure: event }),
          },
          End: {
            target: "Ended",
            data: ({ event }) => ({ reason: event.reason, forget: true }),
          },
        },
        states: {
          AwaitingBoard: {
            invoke: {
              src: "firstBoard",
              onDone: {
                target: "Disconnected",
                data: () => ({ failure: unavailable(true) }),
              },
            },
            on: {
              Board: {
                target: "Socket.Online",
                update: { root: ({ event }) => ({ frame: event }) },
              },
            },
          },
          Online: {
            on: {
              Board: { update: { root: ({ event }) => ({ frame: event }) } },
              Answer: {
                guard: ({ event }) => !left(event.receipt.outcome),
                update: { root: ({ event }) => ({ frame: event }) },
              },
              Control: {
                target: "Socket.Confirming",
                data: ({ event }) => ({ action: event.action }),
              },
            },
          },
          Confirming: {
            invoke: [
              {
                src: "send",
                input: ({ state }) => state.action,
                onDone: { stay: true },
                onFailure: {
                  stay: true,
                  commands: ({ error }, enqueue) => enqueue.raise(error),
                },
              },
              {
                src: "confirmation",
                onDone: {
                  stay: true,
                  commands: (_, enqueue) => enqueue.raise(unavailable(true)),
                },
              },
            ],
            on: {
              Offline: {
                guard: ({ state }) => leaving(state.action),
                target: "Ended",
                data: unconfirmed,
              },
              Board: { update: { root: ({ event }) => ({ frame: event }) } },
              Answer: {
                branches: [
                  { decline: true },
                  { target: "Ended" },
                  { target: "Socket.Online", update: "root" },
                  { update: "root" },
                ],
                resolve: ({ state, event, select }) => {
                  const matches = event.receipt.id === state.action.id;

                  if (left(event.receipt.outcome)) {
                    return matches && leaving(state.action)
                      ? select.target("Ended", {
                          data: { reason: "", forget: true },
                        })
                      : select.decline();
                  }

                  return matches
                    ? select.target("Socket.Online", {
                        update: { root: { frame: event } },
                      })
                    : select.update({ root: { frame: event } });
                },
              },
            },
          },
        },
      },
      Disconnected: {},
      Ended: {},
    },
  });
