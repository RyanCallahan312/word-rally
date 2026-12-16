import { DirectionalLight, HemisphereLight, PointLight } from "three";
import type { Scene } from "three";

import type { ThemeFrame } from "#theme/frame";
import type { Geometry } from "#theme/sculpture/geometry";
import { group, place } from "#theme/sculpture/geometry";
import type { Model } from "#theme/sculpture/models";
import { createProps } from "#theme/sculpture/props";

const { sin } = Math;

const view = (
  frame: ThemeFrame,
  width: number,
  height: number,
  dt: number,
  statsBottom: number
) => ({
  ...frame,
  width,
  height,
  small: width < 600,
  ceiling: height / 2 - statsBottom - 6,
  glide: frame.still ? 1 : 1 - Math.exp(-dt / 155),
  blend: frame.still ? 1 : 1 - Math.exp(-dt / 65),
  seconds: frame.still ? 0 : frame.t * 0.001,
  x: frame.still ? 0 : frame.x,
  y: frame.still ? 0 : frame.y,
  focus: frame.still ? -1 : frame.focus,
  blow: frame.still ? 0 : Math.max(0, 1 - frame.hit / 620) ** 2,
});

type View = ReturnType<typeof view>;

const title = (tile: HTMLElement) => tile.firstChild?.textContent?.trim() ?? "";

const value = (tile: HTMLElement) =>
  tile.querySelector("small")?.textContent ?? "";

const makeTile = (
  scene: Scene,
  model: Model,
  geometry: Geometry,
  tile: HTMLElement,
  index: number,
  entered: number
) => {
  const obj = group(scene);
  const letter = title(tile);
  const points = value(tile);

  const animate = model.build(
    geometry,
    obj,
    model.palette,
    index,
    letter,
    points
  );

  let k = 0;
  let hover = 0;

  const move = (
    element: HTMLElement,
    chosen: boolean,
    { t, seconds, still, focus, x, y, hit, width, height, blend, ceiling }: View
  ) => {
    const rect = element.getBoundingClientRect();

    k += (Number(chosen) - k) * blend;
    hover += (Number(focus === index && !chosen) - hover) * blend;

    const pulse = still
      ? 0
      : Math.max(0, 1 - Math.abs(hit - index * 42 - 142) / 150);

    const progress = still
      ? 1
      : Math.min(1, Math.max(0, (t - entered - 38 * index) / 445));

    const lift = (1 - progress) ** 3;
    const energy = Math.max(k, pulse, hover * 0.55);
    const w = Math.min(rect.width, rect.height);
    const ox = rect.x + rect.width / 2 - width / 2;
    const oy = height / 2 - rect.y - rect.height / 2;

    if (model.id === 40) {
      const tide = still ? 0 : sin(seconds * 1.15 + index * 0.42);
      const size = w * model.scale * (1 - 0.054 * k + 0.022 * pulse);
      obj.position.set(
        ox,
        oy + w * (0.007 * tide - 0.037 * k + 0.014 * pulse),
        0
      );
      obj.rotation.set(
        0.135 + 0.018 * y - 0.052 * k,
        -0.0002 * ox + 0.028 * x,
        0.01 * tide
      );
      obj.scale.setScalar(size);
      animate(seconds, energy, k);

      return;
    }

    const pitch = 0.16 + 0.095 * y;

    const jump = still
      ? 0
      : w *
        (0.028 * sin(seconds * 2 + index) +
          pulse * 0.08 +
          hover * 0.065 -
          0.08 * k +
          lift * 0.28);

    const scale =
      w *
      model.scale *
      (1 - 0.13 * k + 0.065 * hover + 0.05 * pulse - 0.25 * lift);

    const crown = scale * 0.73;
    obj.position.set(ox, Math.min(oy + jump, ceiling - crown), 0);
    obj.rotation.set(
      pitch - 0.17 * k + 0.105 * pulse,
      0.05 -
        0.00028 * ox +
        0.15 * x +
        0.048 * sin(seconds + index) +
        lift * 1.85,
      (0.045 * sin(index + seconds * 1.5) + 0.14 * pulse) * (index % 2 ? -1 : 1)
    );

    obj.scale.setScalar(scale);
    animate(seconds, energy, k);
  };

  return { obj, letter, points, move, entered };
};

const createRack = (scene: Scene, model: Model, geometry: Geometry) => {
  let figures: ReturnType<typeof makeTile>[] = [];

  return (frame: View) => {
    const { tiles, t } = frame;

    if (figures.length !== tiles.length) {
      for (const figure of figures) {
        scene.remove(figure.obj);
      }

      figures = [];
    }

    let picked = 0;

    for (const [index, tile] of tiles.entries()) {
      let figure = figures[index];

      if (
        !figure ||
        figure.letter !== title(tile) ||
        figure.points !== value(tile)
      ) {
        if (figure) {
          scene.remove(figure.obj);
        }

        figure = makeTile(
          scene,
          model,
          geometry,
          tile,
          index,
          figure?.entered ?? t
        );
        figures[index] = figure;
      }

      const chosen = tile.matches(":disabled:not(.decoy),[data-selected]");
      picked += Number(chosen);
      figure.move(tile, chosen, frame);
    }

    return picked;
  };
};

const layout = (
  doc: Document,
  { small, width, height, tiles }: View,
  kittens: boolean
) => {
  const personal = doc.querySelector(".small .personal");

  if (small || personal) {
    const bottom = personal?.getBoundingClientRect().bottom ?? height;
    const space = height - bottom - 16;
    const done = !!personal && tiles.length === 0;

    if (kittens && bottom > 0) {
      const size = Math.min(width * 0.18, height * 0.11, space / 3.45);

      return {
        done,
        size,
        left: Math.min(width * 0.24, size * 1.68),
        top: -bottom / 2 - size * 0.31,
      };
    }

    const size =
      bottom > 0 ? Math.min(width * 0.22, height * 0.105, space / 3.35) : 0;

    return { done, size, left: 0, top: -bottom / 2 };
  }

  if (doc.querySelector(".home,.countdown")) {
    return {
      done: false,
      size: Math.min(width * 0.09, height * 0.22),
      left: width * 0.305,
      top: 0,
    };
  }

  const content = doc.querySelector(".board,.lobby,.controller,.ready");

  const bounds = content?.getBoundingClientRect();
  const gutter = bounds ? Math.min(bounds.left, width - bounds.right) : 0;
  const size = Math.min(width * 0.092, height * 0.19, (gutter - 10) * 0.369);
  const left = (width - gutter) / 2;
  const done = content?.matches(".board.done") ?? false;
  const top = tiles.length > 0 && (!kittens || !done) ? height * 0.09 : 0;

  return { done, size, left, top };
};

const scenery = (
  doc: Document,
  scene: Scene,
  model: Model,
  geometry: Geometry
) => {
  let sides: ReturnType<typeof createProps> | undefined;
  let elevation = 0;

  return (state: View, picked: number) => {
    const { x, y, seconds, blow, count, total } = state;
    const { done, size, left, top } = layout(doc, state, model.id === 37);
    const filled = total > 0 ? Math.min(1, count / total) : 0;

    if (size < 15) {
      for (const { body } of sides ?? []) {
        body.visible = false;
      }

      return false;
    }

    elevation =
      top < 0 || !sides || state.still
        ? top
        : elevation + (top - elevation) * state.glide;
    sides ??= createProps(scene, model, geometry);

    const motion = { ...state, filled, picked, done };

    for (const { body, sign, animate } of sides) {
      body.visible = left > 0 || sign === -1;

      if (!body.visible) {
        continue;
      }

      const phase = sign === 1 ? 1 : 0;
      body.position.set(
        left * sign,
        elevation + sin(seconds * 1.55 + phase) * size * 0.035,
        0
      );
      body.scale.setScalar(
        size * (model.id === 40 ? 0.845 : 1) * (1 + blow * 0.024)
      );
      body.rotation.set(
        0.084 + y * 0.085,
        left === 0 ? x * 0.13 : -sign * 0.185 + x * 0.12,
        0.032 * sin(seconds + phase) + sign * 0.017
      );
      animate(motion);
    }

    return true;
  };
};

export const createStage = (
  doc: Document,
  scene: Scene,
  model: Model,
  geometry: Geometry
) => {
  const cove = model.id === 40;

  if (cove) {
    scene.add(new HemisphereLight(0x99_e6_f4, 0x0c_52_61, 1.42));
    place(scene, new DirectionalLight(0xff_cd_89, 2.74), -3, 5, 5);
    place(scene, new DirectionalLight(0x4c_ff_e7, 3.6), 4, 2, -3);
    place(scene, new DirectionalLight(0xff_b1_58, 0.72), 2, -1, 3);
  } else {
    scene.add(new HemisphereLight(0xff_fa_ff, 0xf3_84_9a, 1.7));
    place(scene, new DirectionalLight(0xff_f4_da, 2.35), -3, 6, 6);
    place(scene, new DirectionalLight(0x81_ea_ff, 2.4), 3, 2, -2);
    place(scene, new DirectionalLight(0xff_94_e8, 0.65), 1, -1, 2);
  }

  const highlight = place(
    scene,
    new PointLight(cove ? 0xff_bd_55 : 0xff_ff_ee, cove ? 18_000 : 48_000),
    0,
    180,
    260
  );

  const rack = createRack(scene, model, geometry);
  const decorate = scenery(doc, scene, model, geometry);
  let previous = 0;

  return (frame: ThemeFrame, width: number, height: number) => {
    const dt = Math.min(50, frame.t - previous);
    previous = frame.t;

    const statsBottom =
      doc.querySelector(".stats")?.getBoundingClientRect().bottom ?? 0;

    const state = view(frame, width, height, dt, statsBottom);
    highlight.position.set(420 * state.x, 145 - 160 * state.y, 240);
    const picked = rack(state);

    return decorate(state, picked) || frame.tiles.length > 0;
  };
};
