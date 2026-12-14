import * as Three from "three";
import type { Group, Scene } from "three";

import type { Geometry } from "./geometry.ts";
import { curl, curve, group } from "./geometry.ts";
import type { Model } from "./models.ts";

const { sin, cos, PI } = Math;
const cream = 0xff_f3_d9;
const gold = 0xff_be_35;
const ink = 0x30_18_32;

const earOutline = new Three.Shape()
  .moveTo(-0.24, 0)
  .quadraticCurveTo(-0.1, 0.36, 0, 0.44)
  .quadraticCurveTo(0.1, 0.36, 0.24, 0)
  .closePath();

const heartOutline = new Three.Shape()
  .moveTo(0, -0.16)
  .bezierCurveTo(-0.36, 0.07, -0.12, 0.24, 0, 0.09)
  .bezierCurveTo(0.12, 0.24, 0.36, 0.07, 0, -0.16);

const kittenFace = (
  { ball, relief, tube }: Geometry,
  head: Group,
  coat: number,
  sign: number
) => {
  ball(head, cream, 0, 0, 0, 0.8, 0.64, 0.59);
  const nose = relief(head, 0xe9_52_72, earOutline, 0.12, 0.04);
  nose.position.set(0, -0.1, 0.655);
  nose.scale.setScalar(0.24);
  nose.rotation.z = PI;

  return [-1, 1].map((s) => {
    const patch = s === sign ? coat : 0xff_b0_64;
    const ear = group(head, s * 0.48, 0.33, -0.12);
    relief(ear, patch, earOutline, 0.23, 0.07);
    const inner = relief(ear, 0xff_80_99, earOutline, 0.04, 0.04);
    inner.scale.setScalar(0.7);
    inner.position.set(0, 0.065, 0.295);
    const tuft = ball(head, patch, s * 0.35, 0.4, 0.23, 0.32, 0.19, 0.23);
    tuft.rotation.z = s * -0.42;
    const eye = group(head, s * 0.295, 0.005, 0.548);
    ball(eye, ink, 0, 0, 0, 0.106, 0.145, 0.075);
    ball(eye, 0xff_ff_ff, -0.026, 0.054, 0.066, 0.038);
    ball(eye, 0xaf_83_ff, 0.03, -0.061, 0.064, 0.021);
    ball(head, 0xff_89_a3, s * 0.47, -0.147, 0.45, 0.119, 0.06, 0.04);
    ball(head, 0xff_f8_ea, s * 0.091, -0.17, 0.565, 0.139, 0.105, 0.085);
    tube(
      head,
      ink,
      curve(
        [0, -0.167, 0.65],
        [s * 0.068, -0.215, 0.65],
        [s * 0.14, -0.181, 0.647]
      ),
      0.015
    );

    for (const slope of [-1, 1]) {
      tube(
        head,
        0x79_44_55,
        curve(
          [s * 0.565, -0.13, 0.39],
          [s * 0.74, -0.13 + slope * 0.06, 0.32],
          [s * 0.94, -0.14 + slope * 0.11, 0.27]
        ),
        0.018,
        0.009
      );
    }

    return { s, ear, eye };
  });
};

const mochi = (geometry: Geometry, base: Group, sign: number) => {
  const { ball, ring, tube, relief } = geometry;
  const coat = sign < 0 ? 0xff_8c_ae : 0x70_d5_b9;
  const ribbon = sign < 0 ? 0xbe_2f_61 : 0x12_89_94;
  ball(base, ribbon, 0, -1.02, 0, 0.99, 0.19, 0.77);
  ball(base, coat, 0, -0.965, 0, 1.01, 0.205, 0.8);
  const seam = ring(base, cream, 0, -0.995, 0, 0.998, 0.024);
  seam.rotation.x = PI / 2;
  seam.scale.y = 0.8;
  const cat = group(base, 0, -0.83);
  const tail = group(cat, 0.43 * sign, 0.19, -0.18);
  tail.scale.x = sign;
  tube(
    tail,
    coat,
    curve(
      [0, 0, 0],
      [0.45, 0.1, 0],
      [0.62, 0.48, 0.05],
      [0.55, 0.73, 0.12],
      [0.39, 0.7, 0.15]
    ),
    0.145,
    0.101
  );
  ball(tail, cream, 0.39, 0.7, 0.15, 0.113);

  ball(cat, coat, 0, 0.42, 0, 0.58, 0.61, 0.45);
  ball(cat, cream, 0, 0.375, 0.15, 0.46, 0.47, 0.37);
  ball(cat, ribbon, 0, 0.68, 0, 0.55, 0.121, 0.52);
  ball(cat, gold, 0, 0.563, 0.569, 0.137);
  ring(cat, gold, 0, 0.56, 0.57, 0.133, 0.018).rotation.x = PI / 2;
  ball(cat, ink, 0, 0.52, 0.7, 0.024);
  ball(cat, cream, -0.04, 0.61, 0.695, 0.032);
  const head = group(cat, 0, 1.25, 0.07);
  const face = kittenFace(geometry, head, coat, sign);

  const paws = [-1, 1].map((s) => {
    ball(cat, cream, 0.32 * s, 0.058, 0.32, 0.224, 0.164, 0.238);
    const arm = group(cat, 0.392 * s, 0.44, 0.18);
    ball(arm, coat, 0.126 * s, 0, 0.146, 0.265, 0.142, 0.145);
    const paw = group(arm, 0.31 * s, 0, 0.267);
    ball(paw, cream, 0, 0, 0, 0.182, 0.192, 0.14);
    ball(paw, 0xff_83_9a, 0, -0.036, 0.13, 0.086, 0.062, 0.028);

    for (const toe of [-1, 0, 1]) {
      ball(
        paw,
        0xff_83_9a,
        toe * 0.079,
        0.085 - Math.abs(toe) * 0.026,
        0.119,
        0.032
      );
    }

    return { s, arm };
  });

  const hearts = [0xff_45_79, gold, 0xff_75_ba].map((color) =>
    relief(base, color, heartOutline, 0.07, 0.023)
  );

  let joy = 0;

  return (t: number, impact: number, filled: number, blend: number) => {
    joy += (filled - joy) * blend;
    const wave = t * 2.4 + sign;
    const blink = Math.max(0, cos(t * 1.83 + sign)) ** 96;
    cat.scale.y = 0.89 + 0.116 * joy + 0.012 * sin(wave) + 0.055 * impact;
    head.rotation.z = 0.07 * sign + 0.053 * sin(wave);
    tail.rotation.z = sign * (0.08 + 0.135 * sin(wave) + 0.32 * impact);

    for (const { s, eye, ear } of face) {
      eye.scale.y = 1 - 0.93 * blink;
      ear.rotation.z =
        -s * (0.45 - 0.22 * joy + 0.1 * sin(t * 6 + s) * joy + 0.27 * impact);
    }

    for (const { s, arm } of paws) {
      arm.rotation.z =
        s * (-0.89 + joy * (1.31 + 0.35 * sin(2 * wave + s)) + impact * 1.37);
    }

    for (const [i, heart] of hearts.entries()) {
      const amount = Math.min(1, Math.max(0, joy * 3 - i) + impact);
      heart.visible = amount > 0;
      heart.scale.setScalar(amount * (i === 1 ? 0.7 : 0.88));
      heart.position.set(
        (i - 1) * 0.9,
        1.12 - 0.25 * Math.abs(i - 1) + 0.08 * sin(wave + i) + 0.14 * impact,
        0.31
      );
      heart.rotation.set(0, 0.35 * sin(wave + i), (1 - i) * 0.3);
    }
  };
};

const brim = new Three.Shape()
  .moveTo(-0.78, 0.19)
  .bezierCurveTo(-0.39, 0.1, -0.33, 0.52, 0, 0.52)
  .bezierCurveTo(0.33, 0.52, 0.39, 0.1, 0.78, 0.19)
  .quadraticCurveTo(0.68, -0.08, 0.49, -0.09)
  .quadraticCurveTo(0, 0.035, -0.49, -0.09)
  .quadraticCurveTo(-0.68, -0.08, -0.78, 0.19);

const tricorn = (
  { ball, relief, round }: Geometry,
  head: Group,
  sign: number
) => {
  const hat = group(head, 0, 0.48, 0);
  hat.rotation.z = -0.146 * sign;
  const navy = 0x14_1d_39;
  ball(hat, navy, 0, 0.132, 0, 0.546, 0.339, 0.51);
  ball(hat, navy, 0, 0, 0, 0.804, 0.116, 0.606);
  ball(hat, 0xb3_23_33, 0, 0.077, 0, 0.632, 0.092, 0.556);
  const trim = relief(hat, gold, brim, 0.098, 0.036);
  trim.position.z = 0.433;
  const front = relief(hat, navy, brim, 0.08, 0.019);
  front.position.set(0, 0.02, 0.501);
  front.scale.set(0.95, 0.88, 1);
  const skull = group(hat, 0, 0.231, 0.63);

  for (const s of [-1, 1]) {
    round(skull, gold, 0, -0.044, 0, 0.412, 0.038, 0.03, 0.014).rotation.z =
      s * 0.57;
  }

  ball(skull, cream, 0, 0, 0.028, 0.133, 0.117, 0.052);
  round(skull, cream, 0, -0.087, 0.034, 0.144, 0.094, 0.07, 0.013);

  for (const s of [-1, 1]) {
    ball(skull, navy, s * 0.05, 0, 0.074, 0.032, 0.039, 0.014);
  }
};

// Invariant: One fan per side: a high hook, a trailing arm and two foreshortened foreground curls.
const paths = [
  curve(
    [0, 0, 0],
    [0.43, -0.1, -0.16],
    [0.74, 0.12, -0.18],
    [0.83, 0.56, -0.16],
    [1.03, 0.76, -0.06],
    [1.2, 0.64, 0],
    [1.14, 0.47, 0.07],
    [1.04, 0.5, 0.09]
  ),
  curve(
    [0, 0, 0],
    [0.31, -0.26, -0.26],
    [0.64, -0.39, -0.29],
    [1.05, -0.28, -0.15],
    [1.2, -0.13, 0],
    [1.17, 0.04, 0.03],
    [1.06, 0.035, 0.08]
  ),
  curve(
    [0, 0, 0],
    [0.32, -0.23, 0.2],
    [0.58, -0.54, 0.26],
    [0.94, -0.62, 0.31],
    [1.06, -0.77, 0.36],
    [0.92, -0.9, 0.42],
    [0.79, -0.82, 0.45]
  ),
  curve(
    [0, 0, 0],
    [0.09, -0.26, 0.33],
    [0.036, -0.58, 0.48],
    [0.147, -0.91, 0.53],
    [0.4, -0.96, 0.54],
    [0.51, -0.8, 0.58],
    [0.39, -0.714, 0.62],
    [0.326, -0.8, 0.64]
  ),
];

const tentacles = ({ tube, ball }: Geometry, body: Group, skin: number) =>
  [-1, 1].flatMap((s) =>
    paths.map((path, i) => {
      const arm = group(body, s * 0.13, -0.14, -0.09 + i * 0.059);
      arm.scale.x = s;
      const color = i % 2 ? skin : 0xcb_36_51;
      const limb = tube(arm, color, path, 0.201, 0.022, true);
      const end = path.getPointAt(1);
      const tip = ball(arm, color, end.x, end.y, end.z, 0.022);
      const details = [{ part: tip, y: end.y, bend: curl(1) }];

      for (let j = 0; j < 8; j += 1) {
        const u = 0.28 + j * 0.086;
        const radius = 0.201 - 0.179 * u;
        const p = path.getPointAt(u);
        const tangent = path.getTangentAt(u);
        const offset = (i === 0 ? -0.57 : 0.57) * radius;

        const part = ball(
          arm,
          0xff_b4_85,
          p.x + tangent.y * offset,
          p.y - tangent.x * offset,
          p.z + radius * 0.76,
          radius * 0.353,
          radius * 0.353,
          radius * 0.225
        );

        details.push({ part, y: part.position.y, bend: curl(u) });
      }

      return { arm, s, i, details, limb };
    })
  );

const kraken = (geometry: Geometry, base: Group, sign: number) => {
  const { ball, tube, ring } = geometry;
  const skin = sign < 0 ? 0xef_50_44 : 0xee_46_69;
  const body = group(base);
  const arms = tentacles(geometry, body, skin);
  const head = group(body, 0, 0.187, 0);
  ball(head, skin, 0, 0.092, -0.01, 0.66, 0.65, 0.569);
  ball(head, skin, 0, -0.2, 0.06, 0.547, 0.387, 0.483);
  tricorn(geometry, head, sign);

  for (const s of [-1, 1]) {
    const eye = group(head, s * 0.27, -0.095, 0.494);
    eye.rotation.y = s * 0.25;
    ball(eye, 0x72_16_36, 0, 0, 0, 0.209, 0.227, 0.112);
    ball(eye, 0xff_a0_12, 0, 0, 0.052, 0.18, 0.19, 0.106);
    ball(eye, 0xff_e1_66, 0, -0.014, 0.094, 0.145, 0.161, 0.08);
    ball(eye, ink, -s * 0.018, -0.002, 0.155, 0.055, 0.143, 0.041);
    ball(eye, 0xff_ff_ff, -0.047, 0.055, 0.193, 0.036);
    tube(
      eye,
      0xb3_23_39,
      curve(
        [-s * 0.178, 0.079, 0.14],
        [s * 0.025, 0.193, 0.088],
        [s * 0.197, 0.159, 0.008]
      ),
      0.071,
      0.041
    );

    for (const j of [0, 1, 2]) {
      ball(
        head,
        0xff_87_60,
        s * (0.445 + j * 0.064),
        0.157 - j * 0.07,
        0.396 - j * 0.061,
        0.044 - j * 0.007
      );
    }
  }

  const beak = group(head, 0, -0.342, 0.537);
  ball(beak, 0x87_1a_38, 0, 0, 0, 0.131, 0.091, 0.051);
  ring(beak, 0xff_81_54, 0, 0, 0.041, 0.097, 0.032).scale.y = 0.787;
  const earring = ring(head, gold, sign * 0.558, -0.312, 0.16, 0.107, 0.028);
  let pride = 0;

  return (t: number, impact: number, filled: number, blend: number) => {
    pride += (filled - pride) * blend;
    body.position.y = -0.165 + 0.296 * pride + 0.056 * impact;
    head.rotation.z = 0.049 * sin(t * 1.8 + sign);
    beak.scale.setScalar(1 + 0.36 * impact);
    earring.rotation.y = 0.38 * sin(t * 2.4);

    for (const { arm, s, i, limb, details } of arms) {
      const wave = sin(t * 1.84 + s * 0.68 + i * 1.47);
      arm.rotation.z =
        s *
        ((0.067 + 0.046 * pride) * wave +
          (i < 2 ? 0.114 : 0.192) * pride +
          0.088 * impact);
      const swell = cos(t * 1.84 + s * 0.68 + i * 1.47);
      arm.rotation.x = 0.14 * swell;
      const bend = (0.32 + 0.5 * pride) * swell + impact * 0.18;

      if (limb.morphTargetInfluences) {
        limb.morphTargetInfluences[0] = Math.max(0, bend);
        limb.morphTargetInfluences[1] = Math.max(0, -bend);
      }

      for (const { part, y, bend: offset } of details) {
        part.position.y = y + offset * bend;
      }
    }
  };
};

export const createProps = (scene: Scene, model: Model, geometry: Geometry) =>
  [-1, 1].map((sign) => {
    const body = group(scene);
    const animate = (model.id === 37 ? mochi : kraken)(geometry, body, sign);

    return { body, sign, animate };
  });
