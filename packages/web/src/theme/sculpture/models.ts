import type { Group } from "three";

import type { Geometry } from "./geometry.ts";
import { group } from "./geometry.ts";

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
  { badge, ball, cone, round, tint },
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

  for (let j = 0; j < 9; j += 1) {
    ball(
      tail,
      j > 5 ? 0xff_f2_ef : c,
      0.123 * sin(j * 0.32),
      j * 0.06,
      0,
      0.079
    );
  }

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

const chest: TileBuilder = (
  { badge, gem, round, tint },
  p,
  palette,
  i,
  letter,
  value
) => {
  const [wood, brown, dark, teal, gold] = palette;
  round(p, brown, 0, -0.16, 0, 1, 0.58, 0.74, 0.065);

  for (let j = 0; j < 3; j += 1) {
    round(
      p,
      j % 2 ? wood : 0xba_63_27,
      0,
      -0.36 + j * 0.19,
      0,
      0.966,
      0.172,
      0.78,
      0.022
    );
  }

  for (const x of [-0.37, 0.37]) {
    round(p, gold, x, -0.16, 0, 0.088, 0.596, 0.825, 0.02, 0.38);
  }

  const lid = group(p, 0, 0.136, -0.352);
  round(lid, wood, 0, 0.164, 0.352, 1, 0.345, 0.785, 0.122, 0.12);

  for (const x of [-0.37, 0.37]) {
    round(lid, gold, x, 0.17, 0.352, 0.1, 0.366, 0.8, 0.04, 0.32);
  }

  const plate = tint(i, dark, 0x65_5a_64);
  round(p, plate.paint, 0, 0, 0.412, 0.636, 0.704, 0.105, 0.094);
  badge(p, letter, value, 0.47, 0.77, "#fff6a1", "#08605c");
  const loot = group(p);

  for (let j = 0; j < 5; j += 1) {
    gem(
      loot,
      j % 2 ? teal : gold,
      (j - 2) * 0.139,
      0.216 - 0.034 * Math.abs(j - 2),
      0.117,
      0.22
    );
  }

  return (t, energy, k) => {
    plate.fade(k);
    const idle = 0.12 + 0.024 * sin(t * 1.2 + i);
    const open = 0.68 * energy + 0.32 * k;
    lid.rotation.x = -(idle + (1.15 - idle) * open);
    loot.position.y = 0.24 * open;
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
        build: chest,
        scale: 0.827,
        palette: [
          0xe6_a4_48, 0x77_32_29, 0x41_15_2a, 0x30_ff_de, 0xf9_e4_64,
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
