import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlServer } from "effect/ui/html";

import { Landing } from "../src/home/landing.ts";

// The build uses static HTML, not hydration. The Bun test host has no DOMParser for ssr().
const render = HtmlServer.renderToHtml(Landing, { code: "" }, { static: true });

it.effect("prerenders the host and help controls enhanced by app.ts", () =>
  Effect.gen(function* landing() {
    const { html } = yield* render;
    assert.ok(html.includes('<main class="home">'));
    assert.ok(html.includes('<h1 class="logo">'));
    assert.ok(html.includes('<section class="card entry">'));
    assert.match(
      html,
      /<div class="host-action">.*<button[^>]*class="primary"[^>]*>Host a game/su
    );
    assert.match(html, /<button[^>]*class="link"[^>]*>How to play/u);
  })
);

it.effect(
  "offers room code entry rather than nickname entry on first load",
  () =>
    Effect.gen(function* entry() {
      const { html } = yield* render;
      assert.ok(html.includes('<form class="join">'));
      assert.ok(html.includes('<label for="entry">Room code</label>'));
      assert.match(
        html,
        /<input(?=[^>]*id="entry")(?=[^>]*aria-label="Room code")[^>]*>/u
      );
      assert.match(html, /<button[^>]*class="secondary"[^>]*>Join by code/u);
      assert.ok(!html.includes("Nickname"));
    })
);
