import type { Group } from "three";

import type { Geometry } from "#theme/sculpture/geometry";
import { curve, group } from "#theme/sculpture/geometry";

const { sin } = Math;

type Palette = readonly [number, number, number, number, number, number];

export const shade = (palette: Palette, i: number) =>
  palette[i % palette.length] ?? palette[0];

type TileBuilder = (
  geometry: Geometry,
  p: Group,
  palette: Palette,
  i: number,
  letter: string,
  value: string
) => (time: number, energy: number, selection: number) => void;

const kitten: TileBuilder = (
  { badge, ball, cone, round, tint, tube },
  root,
  palette,
  i,
  letter,
  value
) => {
  const p = group(root);
  const { paint: c, fade } = tint(i, shade(palette, i), 0xb1_96_ad);
  const pink = 0xff_66_7f;
  const dark = 0x46_22_4c;

  round(p, c, 0, 0, 0, 0.96, 0.97, 0.67, 0.24);

  const sides = [-1, 1].map((s) => {
    const ear = group(p, s * 0.31, 0.425, 0.015);
    cone(ear, c, 0, 0.06, 0, 0.035, 0.163, 0.31, 16).rotation.z = -s * 0.3;
    cone(ear, pink, 0, 0.09, 0.062, 0.012, 0.094, 0.182, 16).rotation.z =
      -s * 0.3;
    const eye = ball(p, dark, 0.194 * s, 0.306, 0.334, 0.039, 0.054, 0.043);
    ball(p, 0xff_72_91, 0.286 * s, 0.239, 0.3, 0.068, 0.031, 0.031);
    const paw = ball(p, c, 0.43 * s, -0.19, 0.23, 0.115, 0.144, 0.111);
    ball(p, 0xff_f4_ef, 0.207 * s, -0.462, 0.077, 0.122, 0.101, 0.143);

    return { ear, eye, paw, s };
  });

  ball(p, dark, 0, 0.239, 0.341, 0.037, 0.025, 0.019);
  const tail = group(p, 0.29, -0.26, -0.24);

  tube(
    tail,
    c,
    curve([0, 0, 0], [0.117, 0.22, 0], [0.105, 0.38, 0], [0.062, 0.48, 0]),
    0.079
  );
  ball(tail, 0xff_f2_ef, 0.062, 0.48, 0, 0.082);

  const label = badge(root, letter, value, 0.35, 0.77, "#542342", "#ff91b9");
  const period = 3.1 + 1.15 * sin(i * 2.4);

  return (t, energy, k) => {
    const phase = (t + i * 1.37 + 0.6) % period;
    const blink = sin(Math.PI * Math.min(1, phase / 0.18)) ** 2;
    fade(k);
    p.scale.set(1 + 0.08 * k, 1 - 0.13 * k, 1);
    label.position.y = -0.072 + 0.016 * k;

    for (const { ear, eye, paw, s } of sides) {
      ear.rotation.z = -s * (0.14 * sin(t * 2 + i) + 0.65 * energy);
      eye.scale.y = 0.009 + 0.045 * (1 - blink) * (1 - k);
      paw.position.y = -0.19 + 0.36 * energy;
    }

    tail.rotation.z = -0.12 + 0.15 * sin(t * 3 + i);
  };
};

const plank: TileBuilder = (
  { badge, ball, round, tint },
  root,
  palette,
  i,
  letter,
  value
) => {
  const [oak, grain, mahogany, , gold] = palette;
  const brass = tint(i, 0xd4_87_38, 0xff_d7_60);
  round(root, grain, 0, 0, 0, 1, 0.98, 0.39, 0.084);

  for (const row of [-1, 0, 1]) {
    round(
      root,
      row === 0 ? 0x86_42_29 : oak,
      0,
      row * 0.311,
      0.107,
      0.986,
      0.301,
      0.261,
      0.038
    );

    for (const side of [-1, 1]) {
      round(
        root,
        grain,
        0.403 * side,
        row * 0.311 + 0.055 * side,
        0.238,
        0.107,
        0.009,
        0.005,
        0.002
      );
    }
  }

  round(root, grain, 0, 0, 0.235, 0.767, 0.834, 0.074, 0.034);
  round(root, brass.paint, 0, 0, 0.257, 0.72, 0.796, 0.058, 0.027);
  round(root, mahogany, 0, 0, 0.281, 0.674, 0.747, 0.046, 0.021);

  for (const x of [-0.418, 0.418]) {
    for (const y of [-0.382, 0.382]) {
      round(root, brass.paint, x, y, 0.047, 0.121, 0.213, 0.45, 0.025);
      ball(root, gold, x, y, 0.271, 0.035, 0.035, 0.022);
    }
  }

  badge(root, letter, value, 0.308, 0.881, "#ffed9e", "#7d2830");

  return (_t, energy) => {
    brass.fade(energy);
  };
};

export const modelFor = (id: number) => {
  switch (id) {
    case 37: {
      return {
        id,
        build: kitten,
        scale: 0.817,
        palette: [
          0xff_ce_71, 0xff_a7_d1, 0x9a_e1_ff, 0xac_ed_a9, 0xf7_b4_96,
          0xe7_b7_ff,
        ],
      } as const;
    }

    case 40: {
      return {
        id,
        build: plank,
        scale: 0.9,
        palette: [
          0x9b_51_2e, 0x4c_22_1c, 0x3b_13_19, 0x30_ff_de, 0xff_cf_68,
          0xcb_57_31,
        ],
      } as const;
    }

    default: {
      return null;
    }
  }
};

export type Model = NonNullable<ReturnType<typeof modelFor>>;
