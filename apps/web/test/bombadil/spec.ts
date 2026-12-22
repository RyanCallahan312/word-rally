import assert from "node:assert/strict";

import { Effect, Schema } from "effect";
import type { Page } from "playwright-core";

import { playwright } from "../browser.ts";

const Screen = Schema.Struct({
  overflow: Schema.Int,
  text: Schema.String,
  theme: Schema.NullOr(Schema.String),
  settingsOpen: Schema.Boolean,
  focusedSettings: Schema.Boolean,
  settingsButton: Schema.Boolean,
  focused: Schema.NullOr(
    Schema.Struct({ role: Schema.String, name: Schema.String })
  ),
  online: Schema.Boolean,
  players: Schema.Int,
  lobby: Schema.Boolean,
  startDisabled: Schema.NullOr(Schema.Boolean),
  playing: Schema.Boolean,
  draft: Schema.String,
  sendDisabled: Schema.NullOr(Schema.Boolean),
  feedback: Schema.String,
  picker: Schema.Boolean,
  found: Schema.Array(Schema.String),
});

const capture = (page: Page, code: string) =>
  playwright(async () => {
    const last = await page.evaluate(() => document.timeline.currentTime);

    await page.waitForFunction(
      (time) => document.timeline.currentTime !== time,
      last,
      { polling: "raf", timeout: 3000 }
    );

    const settings = page.getByRole("button", {
      name: "Settings",
      exact: true,
    });

    const hasSettings = (await settings.count()) > 0;
    const openerFocused = await settings.and(page.locator(":focus")).count();

    return await page.evaluate(
      ({ room, settingsButton, focusedSettings }) => {
        const root = document.querySelector<HTMLElement>(".room");
        const active = document.querySelector<HTMLElement>(":focus");

        const focus = () => {
          if (
            !active ||
            active.tabIndex < 0 ||
            active.matches(':disabled, [aria-disabled="true"]') ||
            !active.checkVisibility({
              visibilityProperty: true,
              opacityProperty: true,
            })
          ) {
            return null;
          }

          return {
            role:
              active.getAttribute("role") ??
              (active.matches("input") ? "textbox" : active.localName),
            name:
              active.getAttribute("aria-label") ?? active.textContent.trim(),
          };
        };

        const walker = document.createTreeWalker(
          document.body,
          NodeFilter.SHOW_TEXT
        );

        const visible: string[] = [];

        while (walker.nextNode()) {
          if (
            walker.currentNode.parentElement?.closest(
              ".slots, .rack, .personal p"
            ) &&
            walker.currentNode.parentElement.checkVisibility({
              visibilityProperty: true,
            })
          ) {
            visible.push(walker.currentNode.textContent ?? "");
          }
        }

        const live = document.querySelectorAll(
          '[aria-live], [role="status"], [role="alert"]'
        );

        const labels = document.querySelectorAll(
          ".board[aria-label], .controller[aria-label], :is(.board, .controller, [aria-live], [role=status], [role=alert]) [aria-label]"
        );

        return {
          overflow: document.documentElement.scrollWidth - innerWidth,
          text: [
            ...visible,
            ...Array.from(live, (node) => node.textContent),
            ...Array.from(labels, (node) =>
              node.checkVisibility() ? node.getAttribute("aria-label") : ""
            ),
          ].join("\n"),
          theme: root?.dataset["theme"] ?? null,
          settingsButton,
          settingsOpen: Boolean(document.querySelector("dialog[open]")),
          focused: focus(),
          focusedSettings: focusedSettings === 1,
          online:
            document.querySelector(".room header span")?.textContent === room,
          players: document.querySelectorAll(".lobby .member:not(.away)")
            .length,
          lobby: Boolean(document.querySelector(".lobby")),
          startDisabled:
            document.querySelector<HTMLButtonElement>(".lobby button.primary")
              ?.disabled ?? null,
          playing: Boolean(document.querySelector(".phone .timer")),
          draft:
            document.querySelector<HTMLInputElement>(
              '[aria-label="Your guess"]'
            )?.value ?? "",
          sendDisabled:
            document.querySelector<HTMLButtonElement>(
              '.compose button[type="submit"]'
            )?.disabled ?? null,
          feedback: document.querySelector(".feedback")?.textContent ?? "",
          picker: Boolean(document.querySelector(".picker")),
          found: Array.from(
            document.querySelectorAll(".slot.found b"),
            (node) => node.textContent ?? ""
          ),
        };
      },
      {
        room: code,
        settingsButton: hasSettings,
        focusedSettings: openerFocused,
      }
    );
  }).pipe(Effect.flatMap(Schema.decodeEffect(Screen)));

const observation = (host: Page, phone: Page, code: string) =>
  Effect.all(
    { host: capture(host, code), phone: capture(phone, code) },
    { concurrency: 2 }
  );

type State = Effect.Success<ReturnType<typeof observation>>;

// Check every sample, including intermediate frames while a response is in flight.
// A submitted answer may reach either screen first. Unsubmitted answers stay secret.
const always = (
  { host, phone }: State,
  secret: ReadonlySet<string>,
  pending: boolean
) => {
  for (const view of [host, phone]) {
    assert.ok(view.overflow <= 1, `Horizontal overflow: ${view.overflow}px`);

    for (const token of view.text.match(/\b[A-Za-z]{3,}\b/gu) ?? []) {
      assert.ok(
        !secret.has(token.toUpperCase()),
        `Unfound answer exposed: ${token}`
      );
    }
  }

  assert.ok(
    !phone.settingsButton && !phone.settingsOpen,
    "Phone exposed host settings"
  );

  if (host.lobby) {
    assert.equal(
      host.startDisabled,
      host.players === 0 || pending,
      "Start game availability"
    );
  }

  if (phone.playing || phone.sendDisabled !== null) {
    assert.equal(
      phone.sendDisabled,
      phone.draft.length < 3 || !phone.online || !phone.playing,
      "Send availability"
    );
  }
};

const transition = (before: State, after: State) => {
  if (before.host.settingsOpen && !after.host.settingsOpen) {
    assert.ok(after.host.focusedSettings);
    assert.deepEqual(
      after.host.focused,
      { role: "button", name: "Settings" },
      "Settings did not return focus to its opener"
    );
  }

  if (before.phone.picker && !after.phone.picker) {
    assert.deepEqual(
      after.phone.focused,
      before.phone.draft === after.phone.draft
        ? { role: "button", name: "Mystery letter" }
        : { role: "textbox", name: "Your guess" },
      "Picker closed without returning focus to the rack or the edited guess"
    );
  }
};

class Unfulfilled extends Schema.TaggedError<
  Unfulfilled,
  { readonly brand: unique symbol }
>()("Unfulfilled", { message: Schema.String }) {}

export const monitor = (
  host: Page,
  phone: Page,
  code: string,
  errors: readonly string[]
) => {
  const secret = new Set<string>();
  let previous: State | undefined;

  const sample = (pending = false) =>
    observation(host, phone, code).pipe(
      Effect.tap((state) =>
        Effect.sync(() => {
          assert.deepEqual(errors, []);
          always(state, secret, pending);

          const before = previous;
          previous = state;

          if (before) {
            transition(before, state);
          }
        })
      )
    );

  const eventually = (label: string, holds: (state: State) => boolean) =>
    sample().pipe(
      Effect.repeat({
        until: (state) =>
          holds(state) &&
          state.host.theme !== null &&
          state.host.theme === state.phone.theme,
      }),
      Effect.timeoutOrElse({
        duration: "6 seconds",
        orElse: () =>
          Effect.fail(new Unfulfilled({ message: `eventually: ${label}` })),
      })
    );

  return { secret, sample, eventually };
};
