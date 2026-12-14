import { Function, Result } from "effect";
import { OrthographicCamera, Scene, WebGLRenderer } from "three";

import type { ThemeFrame } from "./frame.ts";
import { createCat } from "./sculpture/cat60.ts";
import { createGeometry } from "./sculpture/geometry.ts";
import { modelFor } from "./sculpture/models.ts";
import { createStage } from "./sculpture/stage.ts";

const plainTiles = {
  active: false,
  render: Function.constVoid,
  destroy: Function.constVoid,
};

const configureCamera = (
  camera: OrthographicCamera,
  renderer: WebGLRenderer,
  width: number,
  height: number,
  pixelRatio: number
) => {
  // Why: Screen-space units stay aligned with the rack and the outermost props at every depth.
  camera.left = -width / 2;
  camera.right = width / 2;
  camera.top = height / 2;
  camera.bottom = -height / 2;
  camera.position.z = 1430;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(pixelRatio);
  renderer.setSize(width, height, false);
};

/** The mounted theme owns this canvas. Gameplay and input always stay in the DOM. */
export const createSculpture = (id: number, doc: Document) => {
  const model = modelFor(id);
  const win = doc.defaultView;

  if ((!model && id !== 60) || !win) {
    return plainTiles;
  }

  const root = doc.documentElement;
  const canvas = doc.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText =
    "position:fixed;inset:0;pointer-events:none;z-index:1;width:100%;height:100%";
  const options = { alpha: true, antialias: true };

  const context = Result.getOrNull(
    Result.try(() => canvas.getContext("webgl2", options))
  );

  if (!context || !("getExtension" in context)) {
    return plainTiles;
  }

  const setup = Result.try(
    () => new WebGLRenderer({ canvas, context, ...options })
  );

  if (Result.isFailure(setup)) {
    context.getExtension("WEBGL_lose_context")?.loseContext();

    return plainTiles;
  }

  const renderer = setup.success;
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 1, 5000);
  const geometry = createGeometry(doc);
  let active = true;

  const destroy = () => {
    if (!active) {
      return;
    }

    active = false;
    canvas.removeEventListener("webglcontextlost", destroy);
    canvas.remove();
    root.toggleAttribute("data-gl", false);
    scene.clear();
    geometry.dispose();
    renderer.dispose();

    if (!context.isContextLost()) {
      context.getExtension("WEBGL_lose_context")?.loseContext();
    }
  };

  const stage = Result.try(() =>
    model
      ? createStage(doc, scene, model, geometry)
      : createCat(scene, geometry)
  );

  if (Result.isFailure(stage)) {
    destroy();

    return plainTiles;
  }

  renderer.setClearColor(0, 0);
  canvas.addEventListener("webglcontextlost", destroy);

  if (!model) {
    canvas.style.position = "absolute";
  }

  let width = 0;
  let height = 0;

  const ready = () =>
    !doc.querySelector(".picker") &&
    (!model ||
      (doc.fonts.check("32px Rally") && doc.fonts.check("800 16px Nunito")));

  const viewport = () => {
    if (model) {
      return {
        mount: root,
        w: root.clientWidth || win.innerWidth,
        h: win.innerHeight,
        beat: 0,
      };
    }

    // Why: The poster is cropped on phones and may be remounted between rounds.
    const mount = doc.querySelector<HTMLElement>(".story-art");

    return {
      mount,
      w: mount?.clientWidth,
      h: mount?.clientHeight,
      beat: Number(mount?.parentElement?.dataset["scene"] ?? 0),
    };
  };

  const draw = (frame: ThemeFrame) => {
    const { mount, w, h, beat } = viewport();

    if (!mount || !w || !h || !ready() || !stage.success(frame, w, h, beat)) {
      canvas.toggleAttribute("hidden", true);
      root.toggleAttribute("data-gl", false);

      return;
    }

    const ratio = Math.min(win.devicePixelRatio || 1, 2);

    if (width !== w || height !== h || renderer.getPixelRatio() !== ratio) {
      width = w;
      height = h;
      configureCamera(camera, renderer, w, h, ratio);
    }

    if (canvas.parentNode !== mount) {
      mount.append(canvas);
    }

    renderer.render(scene, camera);
    canvas.toggleAttribute("hidden", false);
    root.toggleAttribute("data-gl", true);
  };

  const render = (frame: ThemeFrame) => {
    if (
      active &&
      (context.isContextLost() ||
        Result.isFailure(Result.try(() => draw(frame))))
    ) {
      destroy();
    }
  };

  return {
    render,
    destroy,
    get active() {
      return active;
    },
  };
};
