import { DirectionalLight, HemisphereLight, PointLight } from "three";
import type { Scene } from "three";

import type { ThemeFrame } from "../frame.ts";
import type { Geometry } from "./geometry.ts";
import { group, place } from "./geometry.ts";
import type { Model } from "./models.ts";
import { shade } from "./models.ts";
import { createProps } from "./props.ts";

const { sin, cos } = Math;

const view = (frame: ThemeFrame, width: number, height: number) => ({
  ...frame,
  width,
  height,
  small: width < 600,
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

  let selected = false;
  let began = Number.NEGATIVE_INFINITY;

  const move = (
    element: HTMLElement,
    { t, seconds, still, focus, x, y, hit, width, height }: View
  ) => {
    const rect = element.getBoundingClientRect();
    const chosen = element.matches(":disabled,[data-selected]");

    if (selected !== chosen) {
      selected = chosen;
      began = t;
    }

    const delta = still ? 1 : Math.min((t - began) / 235, 1);
    const amount = 1 - (1 - delta) ** 3;
    const k = chosen ? amount : 1 - amount;

    const pulse = still
      ? 0
      : Math.max(0, 1 - Math.abs(hit - index * 42 - 142) / 150);

    const progress = still
      ? 1
      : Math.min(1, Math.max(0, (t - entered - 38 * index) / 445));

    const lift = (1 - progress) ** 3;
    const hover = focus === index && !chosen ? 1 : 0;
    const w = Math.min(rect.width, rect.height);
    const ox = rect.x + rect.width / 2 - width / 2;
    const oy = height / 2 - rect.y - rect.height / 2;
    obj.position.set(
      ox,
      oy +
        (still
          ? 0
          : w *
            (0.028 * sin(seconds * 2 + index) +
              pulse * 0.08 +
              hover * 0.065 -
              0.1 * k +
              lift * 0.32)),
      0
    );
    obj.rotation.set(
      0.16 + 0.115 * y - 0.17 * k + 0.105 * pulse,
      0.05 -
        0.00049 * ox +
        0.31 * x +
        0.08 * sin(seconds + index) +
        lift * 1.85,
      (0.045 * sin(index + seconds * 1.5) + 0.14 * pulse) * (index % 2 ? -1 : 1)
    );

    if (model.id === 40) {
      obj.rotation.x = 0.29 + 0.13 * y;
    }

    obj.scale.setScalar(
      w *
        model.scale *
        (1 - 0.185 * k + 0.085 * hover + 0.065 * pulse - 0.25 * lift)
    );

    if (model.id === 37) {
      obj.scale.y *= 1 - 0.15 * k;
      obj.scale.x *= 1 + 0.095 * k;
    }

    animate(seconds, Math.max(k, pulse, hover * 0.55), chosen);
  };

  return { obj, letter, points, move };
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

        figure = makeTile(scene, model, geometry, tile, index, t);
        figures[index] = figure;
      }

      figure.move(tile, frame);
    }
  };
};

const confetti = (scene: Scene, model: Model, { round }: Geometry) => {
  const bits = Array.from({ length: 18 }, (_, i) => {
    const color = shade(model.palette, i);

    return round(scene, color, 0, 0, 0, 1, 0.46, 0.35, 0.1);
  });

  return ({ hit, width, height, small, t, still }: View) => {
    const fly = hit / 690;

    for (const [i, bit] of bits.entries()) {
      bit.visible = fly >= 0 && fly < 1 && !still;

      if (!bit.visible) {
        continue;
      }

      const sign = i % 2 ? 1 : -1;
      const phase = i * 0.88;
      const offset = (small ? 0.34 : 0.42) * width;
      bit.position.set(
        sign * (offset + sin(phase) * fly * width * 0.134),
        height * (small ? -0.29 : 0.07) +
          height * (fly * (0.69 + 0.25 * cos(phase)) - 0.64 * fly * fly),
        sin(i) * 80 * fly
      );
      bit.rotation.set(i + fly * 9, phase + fly * 7, t * 0.003 + i);
      bit.scale.setScalar((small ? 6 : 13) * (1 - fly ** 3));
    }
  };
};

const layout = (doc: Document, { small, width, height, tiles }: View) => {
  if (small) {
    const bottom =
      doc.querySelector(".personal")?.getBoundingClientRect().bottom ?? height;

    const size =
      tiles.length > 0 && bottom > 0
        ? Math.min(width * 0.2, height * 0.09, (height - bottom) * 0.32)
        : 0;

    return { size, left: 0, top: -Math.max(height * 0.36, bottom / 2) };
  }

  if (doc.querySelector(".home,.countdown")) {
    return { size: width * 0.108, left: width * 0.317, top: 0 };
  }

  const content = doc.querySelector(".board,.lobby,.controller,.ready");

  const gutter =
    (width - (content?.getBoundingClientRect().width ?? width)) / 2;

  const inLobby = content?.matches(".lobby");
  const size = Math.min(width * (inLobby ? 0.034 : 0.05), gutter * 0.36);

  const left = Math.max(
    width * (inLobby ? 0.448 : 0.429),
    (width - gutter) / 2
  );

  const top =
    tiles.length > 0 && !content?.matches(".done") ? height * 0.09 : 0;

  return { size, left, top };
};

const scenery = (
  doc: Document,
  scene: Scene,
  model: Model,
  geometry: Geometry
) => {
  let sides: ReturnType<typeof createProps> | undefined;

  return (state: View) => {
    const { x, y, seconds, small, blow, count, total } = state;
    const { size, left, top } = layout(doc, state);
    const filled = total > 0 ? Math.round((11 * count) / total) : 0;

    if (size < 15) {
      for (const { body } of sides ?? []) {
        body.visible = false;
      }

      return false;
    }

    sides ??= createProps(scene, model, geometry);

    for (const { body, sign, animate } of sides) {
      body.visible = !small || sign === -1;

      if (!body.visible) {
        continue;
      }

      const phase = sign === 1 ? 1 : 0;
      body.position.set(
        left * sign,
        top + sin(seconds * 1.55 + phase) * size * 0.064,
        0
      );
      body.scale.setScalar(
        size * (model.id === 40 ? 0.79 : 1) * (1 + blow * 0.15)
      );
      body.rotation.set(
        0.13 + y * 0.26,
        -sign * 0.32 + x * 0.44,
        0.13 * sin(seconds + phase) + sign * 0.08
      );
      animate(seconds, blow, filled);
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
  scene.add(
    new HemisphereLight(
      0xff_fa_ff,
      model.id === 37 ? 0xf3_84_9a : 0x87_82_bd,
      1.7
    )
  );
  place(scene, new DirectionalLight(0xff_f4_da, 2.35), -3, 6, 6);
  place(scene, new DirectionalLight(0x81_ea_ff, 2.4), 3, 2, -2);
  place(scene, new DirectionalLight(0xff_94_e8, 0.65), 1, -1, 2);

  const highlight = place(
    scene,
    new PointLight(0xff_ff_ee, 48_000),
    0,
    180,
    260
  );

  const rack = createRack(scene, model, geometry);
  const decorate = scenery(doc, scene, model, geometry);
  const celebrate = confetti(scene, model, geometry);

  return (frame: ThemeFrame, width: number, height: number) => {
    const state = view(frame, width, height);
    highlight.position.set(420 * state.x, 145 - 160 * state.y, 240);
    rack(state);

    if (!decorate(state) && frame.tiles.length === 0) {
      return false;
    }

    celebrate(state);

    return true;
  };
};
