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
  let x = 0;
  let y = 0;
  let hovered: HTMLElement | null = null;

  const move = (event: PointerEvent) => {
    x = (2 * event.clientX) / win.innerWidth - 1;
    y = (2 * event.clientY) / win.innerHeight - 1;
    hovered =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>(".tile")
        : null;
  };

  const clear = () => {
    x = 0;
    y = 0;
    hovered = null;
  };

  win.addEventListener("pointermove", move);
  win.addEventListener("pointerdown", move);
  win.addEventListener("blur", clear);

  return {
    read: (tiles: readonly HTMLElement[], still: boolean) => ({
      x: still ? 0 : x,
      y: still ? 0 : y,
      focus: still || !hovered ? -1 : tiles.indexOf(hovered),
    }),
    close: () => {
      win.removeEventListener("pointermove", move);
      win.removeEventListener("pointerdown", move);
      win.removeEventListener("blur", clear);
    },
  };
};

const animate = (win: Window, renderer?: Renderer) => {
  const doc = win.document;
  const root = doc.documentElement;
  const pointer = coordinates(win);
  const motion = win.matchMedia("(prefers-reduced-motion: reduce)");
  let lastCount = 0;
  let lastPicked = 0;
  let hit = -10_000;
  let press = -10_000;
  let token = 0;

  const draw = (t: number) => {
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
      hit = t;
    }

    if (picked > lastPicked) {
      press = t;
    }

    lastPicked = picked;
    lastCount = count;
    const still = motion.matches;
    const { x, y, focus } = pointer.read(tiles, still);
    set(root, "--mx", x.toFixed(3));
    set(root, "--my", y.toFixed(3));
    set(root, "--found", count);
    set(root, "--picked", picked);
    set(root, "--progress", total ? count / total : 0);
    set(root, "--letters", tiles.length);
    set(root, "--guess", guess);
    root.toggleAttribute("data-hit", !still && t - hit < 440);
    root.toggleAttribute("data-press", !still && t - press < 240);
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
    token = win.requestAnimationFrame(draw);
  };

  token = win.requestAnimationFrame(draw);

  return () => {
    win.cancelAnimationFrame(token);
    pointer.close();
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
