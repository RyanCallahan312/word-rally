import { Array as Arr, Effect } from "effect";

import type { createSculpture } from "./sculpture.ts";
import type { Numbered } from "./surface.ts";

type Renderer = ReturnType<typeof createSculpture>;

const set = (node: HTMLElement, name: string, value: string | number) => {
  const text = String(value);

  if (node.style.getPropertyValue(name) !== text) {
    node.style.setProperty(name, text);
  }
};

const enumerate = (doc: Document, selector: string) => {
  const nodes = Arr.fromIterable(doc.querySelectorAll<HTMLElement>(selector));

  for (const [index, node] of nodes.entries()) {
    set(node, "--index", index);
  }

  return nodes;
};

const coordinates = (win: Window) => {
  let targetX = 0;
  let targetY = 0;
  let previous = 0;
  let x = 0;
  let y = 0;
  let hovered: HTMLElement | null = null;

  const listen = (request: () => void) => {
    const move = (event: PointerEvent) => {
      targetX = (2 * event.clientX) / win.innerWidth - 1;
      targetY = (2 * event.clientY) / win.innerHeight - 1;
      hovered =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>(".tile")
          : null;
      request();
    };

    const clear = () => {
      targetX = 0;
      targetY = 0;
      hovered = null;
      request();
    };

    win.addEventListener("pointermove", move);
    win.addEventListener("pointerdown", move);
    win.addEventListener("blur", clear);

    return () => {
      win.removeEventListener("pointermove", move);
      win.removeEventListener("pointerdown", move);
      win.removeEventListener("blur", clear);
    };
  };

  return {
    listen,
    read: (tiles: readonly HTMLElement[], still: boolean, t: number) => {
      const dt = Math.min(t - previous, 32);
      previous = t;
      const blend = 1 - Math.exp(-dt / 75);
      x = still ? 0 : x + (targetX - x) * blend;
      y = still ? 0 : y + (targetY - y) * blend;

      const moving =
        !still &&
        Math.max(Math.abs(targetX - x), Math.abs(targetY - y)) > 0.0005;

      return {
        x: moving || still ? x : targetX,
        y: moving || still ? y : targetY,
        moving,
        focus: still || !hovered ? -1 : tiles.indexOf(hovered),
      };
    },
  };
};

const animate = (win: Window, renderer?: Renderer) => {
  const doc = win.document;
  const root = doc.documentElement;
  const motion = win.matchMedia("(prefers-reduced-motion: reduce)");
  let lastCount = 0;
  let lastPicked = 0;
  let hit = -10_000;
  let press = -10_000;
  let token: number | undefined;

  const pointer = coordinates(win);

  const draw = (t: number) => {
    token = undefined;
    const room = doc.querySelector<HTMLElement>(".room");
    const count = Number(room?.dataset["found"] ?? 0);
    const total = Number(room?.dataset["total"] ?? 0);
    const tiles = enumerate(doc, ".rack .tile");
    const slots = enumerate(doc, ".slots .slot");
    const picked = Arr.countBy(tiles, (tile) => tile.matches(":disabled"));

    const guess =
      doc.querySelector<HTMLInputElement>(".compose input")?.value.length ??
      picked;

    if (count > lastCount) {
      if (Object.hasOwn(root.dataset, "hit")) {
        // Why: Commit the inactive style before restarting the same CSS keyframes.
        delete root.dataset["hit"];
        root.getBoundingClientRect();
      }

      hit = t;
    }

    if (picked > lastPicked) {
      press = t;
    }

    lastPicked = picked;
    lastCount = count;
    const still = motion.matches;
    const { x, y, focus, moving } = pointer.read(tiles, still, t);
    set(root, "--mx", x.toFixed(3));
    set(root, "--my", y.toFixed(3));
    set(root, "--found", count);
    set(root, "--picked", picked);
    set(root, "--progress", total ? count / total : 0);
    set(root, "--letters", tiles.length);
    set(root, "--guess", guess);
    const hitting = root.toggleAttribute("data-hit", !still && t - hit < 460);

    const pressing = root.toggleAttribute(
      "data-press",
      !still && t - press < 240
    );

    renderer?.render({
      t,
      tiles,
      slots,
      count,
      total,
      x,
      y,
      focus,
      hit: t - hit,
      press: t - press,
      still,
    });

    if (renderer?.active || moving || hitting || pressing) {
      token = win.requestAnimationFrame(draw);
    }
  };

  const request = () => {
    token ??= win.requestAnimationFrame(draw);
  };

  const close = pointer.listen(request);

  // Why: CSS-only themes sleep between input, board changes and short animation bursts.
  const changes = new MutationObserver(request);
  changes.observe(doc.body, {
    subtree: true,
    childList: true,
    attributeFilter: ["data-found", "data-total", "disabled"],
  });
  doc.addEventListener("input", request);
  motion.addEventListener("change", request);
  request();

  return () => {
    changes.disconnect();
    doc.removeEventListener("input", request);
    motion.removeEventListener("change", request);

    if (token !== undefined) {
      win.cancelAnimationFrame(token);
    }

    close();
    renderer?.destroy();
    delete root.dataset["hit"];
    delete root.dataset["press"];

    for (const property of [
      "--mx",
      "--my",
      "--found",
      "--picked",
      "--progress",
      "--letters",
      "--guess",
    ]) {
      root.style.removeProperty(property);
    }

    for (const node of doc.querySelectorAll<HTMLElement>(
      ".rack .tile,.slots .slot"
    )) {
      node.style.removeProperty("--index");
    }
  };
};

// Why: this optional module ships separately so Classic and the CSS themes never download Three.js.
const fetchModule = (path: string): Promise<typeof import("./sculpture.ts")> =>
  import(path);

const load = Effect.tryPromise({
  try: () => fetchModule("/sculpture.js"),
  catch: () => "Renderer unavailable" as const,
});

export const browserScreen = (win: Window) => ({
  attach: (theme: Numbered) => {
    const sheet = win.document.createElement("link");
    sheet.rel = "stylesheet";
    sheet.href = `/theme-${theme}.css`;
    win.document.head.append(sheet);

    return () => sheet.remove();
  },
  animate: () => animate(win),
  load: load.pipe(
    Effect.map(
      ({ createSculpture }) =>
        (id: number) =>
          animate(win, createSculpture(id, win.document))
    ),
    Effect.orElseSucceed(() => null)
  ),
});
