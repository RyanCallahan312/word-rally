import { Array as Arr, Effect, Schema } from "effect";
import { HtmlSubscription } from "effect/ui/html";

import type * as Sculpture from "#theme/sculpture";
import type * as Shader49 from "#theme/shader49";
import type { Numbered } from "#theme/surface";

type Renderer = ReturnType<typeof Sculpture.createSculpture>;

const reducedMotion = "(prefers-reduced-motion: reduce)";

// Why: HtmlSubscription supplies a continuous frame source. Keep one listener only
// while the screen asks for another frame, including requests made while drawing.
export const motionSource = Effect.gen(function* motionSource() {
  const frames = yield* HtmlSubscription.AnimationFrames;
  const media = yield* HtmlSubscription.MediaQueries;
  const events = yield* HtmlSubscription.GlobalEvents;

  return (
    event: "blur" | "resize",
    onEvent: () => void,
    onMotion: () => void,
    draw: (time: number) => void
  ) => {
    let reduced = media.matches(reducedMotion) ?? false;
    let stop: (() => void) | undefined;
    let requested = false;
    let closed = false;

    const cancel = () => {
      stop?.();
      stop = undefined;
      requested = false;
    };

    const tick = (time: number) => {
      requested = false;
      draw(time);

      if (!requested) {
        cancel();
      }
    };

    const offWindow = events.listen(
      "window",
      event,
      { capture: false },
      onEvent
    );

    const offMedia = media.listen(reducedMotion, (matches) => {
      reduced = matches;
      onMotion();
    });

    return {
      reduced: () => reduced,
      request: () => {
        if (!closed) {
          requested = true;
          stop ??= frames.listen(tick);
        }
      },
      cancel,
      close: () => {
        closed = true;
        offWindow();
        offMedia();
        cancel();
      },
    };
  };
}).pipe(Effect.withSpan("Theme.motionSource"));

type Motion = Effect.Success<typeof motionSource>;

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

  const isElement = Schema.is(Schema.instanceOf(Element));

  const listen = (request: () => void) => {
    const move = (event: PointerEvent) => {
      targetX = (2 * event.clientX) / win.innerWidth - 1;
      targetY = (2 * event.clientY) / win.innerHeight - 1;
      hovered = isElement(event.target)
        ? event.target.closest<HTMLElement>(".tile")
        : null;
      request();
    };

    win.addEventListener("pointermove", move);
    win.addEventListener("pointerdown", move);

    return () => {
      win.removeEventListener("pointermove", move);
      win.removeEventListener("pointerdown", move);
    };
  };

  return {
    listen,
    clear: () => {
      targetX = 0;
      targetY = 0;
      hovered = null;
    },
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

const layout = ".stats, .rack, .tile, .clue, .slots, .slot";
const easing = "cubic-bezier(0.22, 1, 0.36, 1)";
const finish = { duration: 460, easing };

const countdownFrame = (win: Window, room: HTMLElement, node: HTMLElement) => {
  const art = room.querySelector(":scope > .story-art");
  const style = art && win.getComputedStyle(art);

  return {
    room,
    theme: room.dataset["theme"],
    node,
    rect: node.getBoundingClientRect(),
    scene:
      style && Number(style.opacity) < 1
        ? { opacity: style.opacity, filter: style.filter, inset: style.inset }
        : undefined,
  };
};

const playStart = (
  win: Window,
  board: Element,
  { room, theme, node, rect, scene }: ReturnType<typeof countdownFrame>
) => {
  const animations: Animation[] = [];
  const overlay = win.document.createElement("div");
  let exit: Animation | undefined;

  if (theme !== "49") {
    overlay.className = "round-handoff";
    overlay.inert = true;
    overlay.setAttribute("aria-hidden", "true");
    room.append(overlay);

    // Why: a room with perspective is itself the containing block for fixed layers.
    const bounds = overlay.getBoundingClientRect();
    const clone = win.document.importNode(node, true);
    Object.assign(clone.style, {
      left: `${rect.left - bounds.left}px`,
      top: `${rect.top - bounds.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    });
    overlay.append(clone);

    exit = clone.animate(
      { opacity: [1, 0], scale: [1, 1.16] },
      { duration: 240, easing }
    );

    animations.push(exit);

    const art = room.querySelector<HTMLElement>(":scope > .story-art");

    if (art && scene) {
      // Why: the blurred backdrop becomes a much smaller panel on the board grid.
      const backdrop = win.document.importNode(art, true);
      Object.assign(backdrop.style, {
        filter: scene.filter,
        inset: scene.inset,
        opacity: "0",
        position: "absolute",
        width: "auto",
        maxWidth: "none",
        aspectRatio: "auto",
        margin: "0",
        zIndex: "-1",
      });
      overlay.prepend(backdrop);

      animations.push(
        backdrop.animate(
          { opacity: [scene.opacity, "0"] },
          { duration: 240, easing }
        ),
        art.animate([{ opacity: 0, filter: scene.filter, offset: 0 }], {
          duration: 340,
          easing,
        })
      );
    }
  }

  // Why: an opaque panel would cut in behind the digit.
  animations.push(
    board.animate([{ opacity: 0, offset: 0 }], { duration: 200, easing })
  );

  const enter = (
    selector: string,
    y: number,
    duration: number,
    delay: number
  ) => {
    for (const group of board.querySelectorAll(selector)) {
      // Why: some themes place the stats directly on the board grid with display: contents.
      const targets = group.getClientRects().length ? [group] : group.children;

      for (const target of targets) {
        animations.push(
          target.animate(
            [
              { opacity: 0, offset: 0 },
              { translate: `0 ${y}px`, composite: "add", offset: 0 },
            ],
            {
              duration,
              delay,
              easing,
              fill: "backwards",
            }
          )
        );
      }
    }
  };

  enter(".stats", -8, 260, 0);
  enter(".rack, .clue", 10, 300, 40);
  enter(".slots", 14, 340, 70);

  const cancel = () => {
    overlay.remove();

    for (const animation of animations) {
      animation.cancel();
    }
  };

  // Why: the recorder seeks paused animations past their end without firing finish.
  const running = () => {
    if (exit && exit.effect?.getComputedTiming().progress === null) {
      overlay.remove();
      exit = undefined;
    }

    return animations.some(
      (a) => a.effect?.getComputedTiming().progress !== null
    );
  };

  return { board, theme, cancel, running };
};

const tileScale = (first: DOMRect, last: DOMRect) => {
  const x = first.width / last.width;
  const y = first.height / last.height;

  return Math.abs(x / y - 1) > 0.05 ? 1 : Math.max(0.5, Math.min(2, x));
};

const invert = (first: DOMRect, last: DOMRect) => ({
  x: first.left - last.left + (first.width - last.width) / 2,
  y: first.top - last.top + (first.height - last.height) / 2,
});

const capture = (board: Element) => {
  const nodes = [board, ...board.querySelectorAll(layout)];
  const art = board.parentElement?.querySelector(":scope > .story-art");

  if (art) {
    nodes.push(art);
  }

  return nodes.map((node) => ({
    node,
    rect: node.getBoundingClientRect(),
  }));
};

const playFinish = (board: Element, first: ReturnType<typeof capture>) => {
  // Why: all final boxes must be read before animating any parent.
  const boxes = first
    .map(({ node, rect }) => ({
      node,
      start: rect,
      end: node.getBoundingClientRect(),
    }))
    .filter(
      ({ start, end }) => start.width && start.height && end.width && end.height
    );

  const results = board.querySelector(".results");
  const slots = board.querySelector(".slots");
  const animations: Animation[] = [];

  for (const { node, start, end } of boxes) {
    const parent = boxes.find((box) => box.node === node.parentElement);
    // Why: ancestors only translate. Subtract their full movement once, in screen pixels.
    const group = parent ? invert(parent.start, parent.end) : { x: 0, y: 0 };
    const delta = invert(start, end);
    const x = delta.x - group.x;
    const y = delta.y - group.y;
    const scale = node.matches(".tile") ? tileScale(start, end) : 1;

    // Why: keep the incoming roster below the moving last row, even on tall boards.
    if (node === slots && results) {
      const offset = y + (start.height - end.height) / 2;

      if (offset > 0) {
        animations.push(
          results.animate(
            [{ translate: `0 ${offset}px` }, { translate: "none" }],
            { ...finish, composite: "add" }
          )
        );
      }
    }

    if (Math.max(Math.abs(x), Math.abs(y), Math.abs(scale - 1)) > 0.001) {
      const translate = [`${x}px ${y}px`, "none"];

      const frames =
        scale === 1
          ? { translate }
          : { translate, scale: [String(scale), "none"] };

      animations.push(node.animate(frames, { ...finish, composite: "add" }));
    }
  }

  return animations;
};

// Why: Classic never attaches a sheet. Observe handoffs for the screen's lifetime,
// but only sample finish geometry while a numbered sheet owns the FLIP layout.
const watchBoard = (win: Window, motion: Motion) => {
  const doc = win.document;
  let countdown: ReturnType<typeof countdownFrame> | undefined;
  let start: ReturnType<typeof playStart> | undefined;
  let boxes: ReturnType<typeof capture> | undefined;
  let animations: Animation[] = [];

  const cancel = () => {
    frame.cancel();

    start?.cancel();
    start = undefined;
    countdown = undefined;

    for (const animation of animations) {
      animation.cancel();
    }

    animations = [];
    boxes = undefined;
  };

  const sample = () => {
    if (start && !start.running()) {
      start = undefined;
    }

    if (boxes) {
      for (const box of boxes) {
        box.rect = box.node.getBoundingClientRect();
      }
    }

    // Why: Poll each frame only during the countdown handoff; steady play refreshes on mutations/resize.
    if (start) {
      frame.request();
    }
  };

  const enter = (room: HTMLElement, board: Element) => {
    const previous = countdown;
    cancel();

    // Why: 49 already glides the host's countdown dial into the board timer.
    const host = board.matches(".board");

    if (
      previous?.room === room &&
      previous.theme === room.dataset["theme"] &&
      !(host && previous.theme === "49")
    ) {
      start = playStart(win, board, previous);
    }

    if (host && Object.hasOwn(doc.documentElement.dataset, "flip")) {
      boxes = capture(board);
    }

    if (boxes || start) {
      frame.request();
    }
  };

  const update = () => {
    const room = doc.querySelector<HTMLElement>(".room");

    if (frame.reduced() || !room) {
      cancel();

      return;
    }

    const board = room.querySelector(
      ":scope > .board, :scope > .controller:has(> .phone)"
    );

    if (!board) {
      cancel();

      const node = room.querySelector<HTMLElement>(":scope > .countdown");

      if (node) {
        countdown = countdownFrame(win, room, node);
      }

      return;
    }

    if (
      start &&
      (start.board !== board || start.theme !== room.dataset["theme"])
    ) {
      cancel();
    }

    if (board.classList.contains("done")) {
      start?.cancel();
      start = undefined;
      countdown = undefined;

      if (boxes) {
        animations = playFinish(board, boxes);
        boxes = undefined;
      }

      return;
    }

    if (!start && boxes?.[0]?.node !== board) {
      enter(room, board);
    } else if (boxes) {
      frame.request();
    }
  };

  const frame = motion("resize", update, update, sample);
  const changes = new MutationObserver(update);
  changes.observe(doc.body, {
    subtree: true,
    childList: true,
    attributeFilter: ["class", "data-theme"],
  });
  update();

  const attach = (sheet: HTMLLinkElement) => {
    doc.documentElement.toggleAttribute("data-flip", true);
    sheet.addEventListener("load", update);
    update();

    return () => {
      sheet.removeEventListener("load", update);
      delete doc.documentElement.dataset["flip"];
      cancel();
    };
  };

  return {
    attach,
    close: () => {
      changes.disconnect();
      frame.close();
      cancel();
    },
  };
};

const animate = (
  win: Window,
  motion: Motion,
  create?: (request: () => void) => Renderer | undefined
) => {
  const doc = win.document;
  const root = doc.documentElement;
  let lastCount = 0;
  let lastPicked = 0;
  let hit = -10_000;
  let press = -10_000;
  let dirty = true;
  let count = 0;
  let total = 0;
  let picked = 0;
  let guess = 0;
  let tiles: readonly HTMLElement[] = [];
  let slots: readonly HTMLElement[] = [];

  const pointer = coordinates(win);

  const syncDom = () => {
    dirty = false;
    const room = doc.querySelector<HTMLElement>(".room");
    count = Number(room?.dataset["found"] ?? 0);
    total = Number(room?.dataset["total"] ?? 0);
    tiles = enumerate(doc, ".rack .tile");
    slots = enumerate(doc, ".slots .slot");
    picked = Arr.countBy(tiles, (tile) =>
      tile.matches(":disabled:not(.decoy)")
    );
    guess =
      doc.querySelector<HTMLInputElement>(".compose input")?.value.length ??
      picked;
  };

  const draw = (t: number) => {
    if (dirty) {
      syncDom();
      set(root, "--found", count);
      set(root, "--picked", picked);
      set(root, "--progress", total ? count / total : 0);
      set(root, "--letters", tiles.length);
      set(root, "--guess", guess);
    }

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
    const still = frame.reduced();
    const { x, y, focus, moving } = pointer.read(tiles, still, t);
    set(root, "--mx", x.toFixed(3));
    set(root, "--my", y.toFixed(3));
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
      frame.request();
    }
  };

  const blur = () => {
    pointer.clear();
    frame.request();
  };

  const frame = motion("blur", blur, () => frame.request(), draw);
  const { request } = frame;

  const invalidate = () => {
    dirty = true;
    request();
  };

  const renderer = create?.(request);
  const close = pointer.listen(request);

  // Why: CSS-only themes sleep between input, board changes and short animation bursts.
  const changes = new MutationObserver(invalidate);
  changes.observe(doc.body, {
    subtree: true,
    childList: true,
    attributeFilter: ["class", "data-found", "data-total", "disabled"],
  });
  doc.addEventListener("input", invalidate);
  invalidate();

  return () => {
    changes.disconnect();
    doc.removeEventListener("input", invalidate);
    frame.close();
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
const fetchModule = (path: string): Promise<typeof Sculpture> => import(path);

const load = Effect.tryPromise({
  try: () => fetchModule("/sculpture.js"),
  catch: () => "Renderer unavailable" as const,
});

let shader49Module: Promise<typeof Shader49> | undefined;

const loadShader49 = async (): Promise<typeof Shader49> => {
  try {
    shader49Module ??= import("#theme/shader49");

    return await shader49Module;
  } catch (error) {
    shader49Module = undefined;
    throw error;
  }
};

export const preloadShader49 = async () => {
  try {
    await loadShader49();
  } catch {
    // Why: Preload is speculative; activation retries on demand.
  }
};

const createAsyncShader49 = (win: Window, request: () => void): Renderer => {
  let inner: Renderer | undefined;
  let disposed = false;

  const mount = async () => {
    try {
      const { createShader49 } = await loadShader49();

      if (disposed) {
        return;
      }

      inner = createShader49(win, request);
      request();
    } catch {
      // Why: Optional WebGL backdrop degrades to CSS when unavailable.
    }
  };

  void mount();

  return {
    get active() {
      return inner?.active ?? false;
    },
    render: (frame) => {
      inner?.render(frame);
    },
    destroy: () => {
      disposed = true;
      inner?.destroy();
      inner = undefined;
    },
  };
};

export const browserScreen = (
  win: Window,
  motion: Motion,
  watch: ReturnType<typeof watchBoard>["attach"]
) => {
  let current: Numbered | undefined;
  let retiring: HTMLLinkElement | undefined;

  const dropRetiring = () => {
    retiring?.remove();
    retiring = undefined;
  };

  return {
    attach: (theme: Numbered) => {
      current = theme;
      const sheet = win.document.createElement("link");
      sheet.rel = "stylesheet";
      sheet.href = `/theme-${theme}.css`;

      const settle = () => {
        sheet.removeEventListener("load", settle);
        sheet.removeEventListener("error", settle);
        dropRetiring();
      };

      sheet.addEventListener("load", settle);
      sheet.addEventListener("error", settle);
      win.document.head.append(sheet);

      const stop = watch(sheet);

      return () => {
        stop();
        sheet.removeEventListener("load", settle);
        sheet.removeEventListener("error", settle);
        dropRetiring();
        current = undefined;
        // Why: Hold the outgoing sheet until the incoming theme loads to prevent a Classic FOUC flash.
        retiring = sheet;
        queueMicrotask(() => {
          if (current === undefined && retiring === sheet) {
            dropRetiring();
          }
        });
      };
    },
    animate: () =>
      animate(
        win,
        motion,
        current === "49"
          ? (request) => createAsyncShader49(win, request)
          : undefined
      ),
    load: load.pipe(
      Effect.map(
        ({ createSculpture }) =>
          (id: number) =>
            animate(win, motion, () => createSculpture(id, win.document))
      ),
      Effect.orElseSucceed(() => null)
    ),
  };
};

export const observeScreen = Effect.fn("Theme.observeScreen")(
  function* observeScreen(win: Window) {
    const motion = yield* motionSource;

    const board = yield* Effect.acquireRelease(
      Effect.sync(() => watchBoard(win, motion)),
      (watch) => Effect.sync(watch.close)
    );

    return browserScreen(win, motion, board.attach);
  }
);
