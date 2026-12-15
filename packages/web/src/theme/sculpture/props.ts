import * as Three from "three";
import type { Group, Scene } from "three";

import type { ThemeFrame } from "#theme/frame";
import type { Geometry } from "#theme/sculpture/geometry";
import { curl, curve, group } from "#theme/sculpture/geometry";
import type { Model } from "#theme/sculpture/models";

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

type Motion = Pick<
  ThemeFrame,
  "x" | "y" | "focus" | "hit" | "still" | "tiles"
> & {
  readonly seconds: number;
  readonly blend: number;
  readonly blow: number;
  readonly filled: number;
  readonly picked: number;
  readonly done: boolean;
  readonly small: boolean;
};

const star = new Three.Shape()
  .moveTo(0, 0.17)
  .lineTo(0.055, 0.055)
  .lineTo(0.17, 0.035)
  .lineTo(0.085, -0.05)
  .lineTo(0.105, -0.16)
  .lineTo(0, -0.105)
  .lineTo(-0.105, -0.16)
  .lineTo(-0.085, -0.05)
  .lineTo(-0.17, 0.035)
  .lineTo(-0.055, 0.055)
  .closePath();

const dress = (
  { ball, relief, ring, tube }: Geometry,
  head: Group,
  base: Group,
  sign: number,
  ribbon: number
) => {
  const toy = group(base, -sign * 0.745, -0.81, 0.49);

  if (sign < 0) {
    const bow = group(head, -0.48, 0.45, 0.43);
    bow.rotation.z = 0.34;

    for (const s of [-1, 1]) {
      ball(bow, 0xf3_47_72, s * 0.15, 0, 0, 0.14, 0.156, 0.085);
      ball(bow, 0xff_ab_bc, s * 0.123, 0, 0.065, 0.09, 0.049, 0.031);
    }

    ball(bow, gold, 0, 0, 0.074, 0.09);
    ball(toy, 0xb8_77_f6, 0, 0, 0, 0.201);

    for (const angle of [-0.52, -0.13, 0.28, 1.96, 2.35]) {
      ring(toy, 0xff_c8_ed, 0, 0, 0, 0.2, 0.012).rotation.set(
        0,
        1.24,
        angle,
        "ZXY"
      );
    }

    tube(
      base,
      0xc0_7b_fa,
      curve(
        [0.76, -0.91, 0.58],
        [0.59, -0.98, 0.65],
        [0.35, -0.97, 0.77],
        [0.26, -1.09, 0.75]
      ),
      0.021
    );
  } else {
    const hat = group(head, 0.16, 0.58, 0.12);
    hat.rotation.z = -0.27;
    ball(hat, 0x10_61_79, 0, 0, 0, 0.38, 0.091, 0.365);
    ball(hat, ribbon, 0.035, 0.083, 0, 0.454, 0.154, 0.4);
    ball(hat, gold, 0.05, 0.245, 0, 0.065);
    const pin = relief(hat, gold, star, 0.05, 0.018);
    pin.scale.setScalar(0.69);
    pin.position.set(0.115, 0.049, 0.376);
    ball(toy, gold, 0.036, 0, 0, 0.206, 0.137, 0.095);

    for (const s of [-1, 1]) {
      ball(
        toy,
        0xff_8d_29,
        -0.185,
        0.053 * s,
        0,
        0.116,
        0.06,
        0.05
      ).rotation.z = -s * 0.6;
    }

    ball(toy, ink, 0.141, 0.027, 0.083, 0.028);
    ball(toy, cream, -0.017, -0.01, 0.096, 0.06, 0.036, 0.024);
  }

  return toy;
};

const celebration = ({ relief }: Geometry, base: Group) => {
  const bits = [-1, 0, 1, -0.54, 0.54, -1.09, 1.09].map((lane, i) => {
    const heart = i < 3;
    const outline = heart ? heartOutline : star;
    const part = relief(base, heart ? 0xff_45_79 : gold, outline, 0.07, 0.023);

    return { part, lane, heart };
  });

  return (frame: Motion, joy: number) => {
    const { seconds: t, still, hit, done } = frame;

    for (const [i, { part, lane, heart }] of bits.entries()) {
      const age = done && hit > 900 ? (t * 0.84 + i * 0.087) % 1 : hit / 900;
      const fly = still ? 1 : Math.min(1, Math.max(0, age));
      const burst = sin(PI * fly);
      const rest = heart ? Math.min(1, Math.max(0, joy * 3 - i)) : 0;
      const amount = Math.max(rest, burst);
      part.visible = amount > 0.001;

      if (part.visible) {
        const lift = 1.23 - 0.26 * Math.abs(lane);
        part.scale.setScalar(amount * (heart ? 0.82 : 0.54));
        part.position.set(
          lane * (0.94 + 0.09 * burst),
          lift + 0.065 * sin(3 * t + i) + (fly - 0.26) * burst * 1.24,
          0.33
        );
        part.rotation.set(
          0,
          2 * PI * fly + lane * burst * 0.91,
          heart ? -lane * 0.34 : i + 4 * PI * fly
        );
      }
    }
  };
};

const attention = (sign: number) => {
  let previous = 0;
  let next = -1;
  let tapped = -1;
  let glance = -1;
  let yaw = 0;
  let pitch = 0;

  return ({
    picked,
    x,
    y,
    seconds: t,
    focus,
    tiles,
    small,
    blend,
    still,
  }: Motion) => {
    if (picked !== previous && tiles.length && !still) {
      glance = t;

      if (next === sign) {
        tapped = t;
      }

      next *= -1;
    }

    previous = picked;
    const tap = still ? 0 : Math.max(0, 1 - (t - tapped) / 0.58);
    const watch = focus >= 0 || (!still && t - glance < 0.45);
    const columns = small ? 3 : tiles.length;

    const target =
      focus < 0 ? 0 : (2 * (focus % columns)) / Math.max(1, columns - 1) - 1;

    const peek = Math.max(0, cos(t * 1.16 + sign * 1.7)) ** 9;

    const horizontal = watch
      ? target * 0.48 - sign * 0.72
      : x + sign * 0.38 * peek;

    const rackHeight = small ? -1 : -0.29;
    const vertical = watch ? rackHeight : y - 0.23 * peek;
    yaw += (horizontal - yaw) * blend;
    pitch += (vertical - pitch) * blend;

    return { yaw, pitch, tap, perk: sin(PI * tap) ** 0.6 };
  };
};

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

    const smile = group(head, s * 0.295, 0, 0.576);
    tube(
      smile,
      ink,
      curve([-0.105, -0.03, 0], [0, 0.069, 0.024], [0.105, -0.03, 0]),
      0.029
    );

    return { s, ear, eye, smile };
  });
};

const mochi = (geometry: Geometry, base: Group, sign: number) => {
  const { ball, ring, tube } = geometry;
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
  const bell = group(cat, 0, 0.71, 0.569);
  ball(bell, gold, 0, -0.147, 0, 0.137);
  ring(bell, gold, 0, -0.15, 0, 0.133, 0.018).rotation.x = PI / 2;
  ball(bell, ink, 0, -0.19, 0.131, 0.024);
  ball(bell, cream, -0.04, -0.1, 0.126, 0.032);
  const head = group(cat, 0, 1.25, 0.07);
  const face = kittenFace(geometry, head, coat, sign);
  const toy = dress(geometry, head, base, sign, ribbon);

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

  const celebrate = celebration(geometry, base);
  const look = attention(sign);
  let joy = 0;

  return (frame: Motion) => {
    const { seconds: t, filled, blend, done, still, hit } = frame;
    joy += (filled - joy) * blend;
    const { yaw, pitch, tap, perk } = look(frame);
    const wave = t * (2.35 + sign * 0.29) + sign;
    const blink = Math.max(0, cos(t * 1.83 + sign)) ** 96;
    const idle = Math.max(0, cos(t * 1.27 - sign * 1.9)) ** 12;
    const beat = done && !still ? (t * 1.55) % 1 : 1;
    const jump = still ? 1 : Math.min(1, hit / 660);
    const hop = Math.max(sin(PI * jump), 0.64 * sin(PI * beat));
    const cheer = Math.min(1, 2.5 * hop);

    const spring =
      hop * (0.105 * sin(2 * PI * (jump < 1 ? jump : beat)) - 0.023);

    cat.position.y = -0.83 + hop * 0.31;
    cat.scale.set(
      1 - spring * 0.58,
      0.92 + 0.08 * joy + 0.016 * sin(wave) + spring,
      1
    );
    head.rotation.set(
      0.21 * pitch - 0.093 * hop,
      yaw * 0.31,
      sign * (0.062 + perk * 0.24) +
        0.056 * sin(wave) +
        (done ? 0.16 * sin(9.74 * t) : 0)
    );
    tail.rotation.z =
      sign * (0.08 + 0.135 * sin(wave) + 0.27 * cheer * sin(24 * t));
    bell.rotation.z = 0.09 * sin(wave) + 0.72 * (perk + cheer) * sin(26 * t);
    toy.position.y = -0.8 + 0.1 * idle + 0.18 * perk + 0.24 * hop;
    toy.rotation.z = 0.13 * sin(wave) + sign * (0.53 * perk + 0.43 * hop);

    for (const { s, eye, ear, smile } of face) {
      smile.visible = cheer > 0.48;
      eye.visible = !smile.visible;
      eye.scale.y = 1 - 0.93 * blink;
      eye.position.set(
        s * 0.295 + 0.058 * yaw,
        0.005 - 0.056 * pitch,
        0.548 - s * 0.02 * yaw
      );
      const twitch = Math.max(0, cos(t * 2.46 + sign + s * 0.49)) ** 18;
      ear.rotation.y = 0.26 * yaw;
      ear.rotation.z =
        -s * (0.41 - 0.14 * joy - 0.34 * perk - 0.22 * cheer + 0.23 * twitch) +
        0.16 * yaw;
    }

    for (const { s, arm } of paws) {
      const bat =
        s === -sign ? perk * (1.25 + 0.31 * sin(12 * tap)) : idle * 1.1;

      const lift = Math.max(bat, cheer * (1.62 + 0.21 * sin(t * 22)));
      arm.rotation.z = s * (-0.77 + 0.26 * joy + 0.08 * sin(wave + s) + lift);
      arm.position.z = 0.18 + 0.17 * lift;
    }

    celebrate(frame, joy);
  };
};

/** Roll three folds inward between the projecting corners, highest above the eyes. */
const brim = (u: number, v: number, point: Three.Vector3) => {
  const angle = u * 2 * PI;
  const fold = (1 + cos(3 * angle)) / 2;
  const peak = 0.12 + fold * (0.34 + 0.12 * cos(angle));
  const radius = 0.537 + v * (0.432 - 0.382 * fold) + 0.098 * sin(PI * v);
  point.set(
    radius * sin(angle),
    0.302 + peak * v ** 1.65,
    radius * cos(angle) * 0.91
  );
};

const braid = (v: number) => {
  const points = Array.from({ length: 49 }, (_, index) => {
    const point = new Three.Vector3();
    brim(index / 48, v, point);

    return point;
  });

  return new Three.CatmullRomCurve3(points);
};

const edge = braid(1);
const piping = braid(0.34);

const tricorn = (
  { ball, cone, fold, round, tube }: Geometry,
  head: Group,
  sign: number
) => {
  // Why: Tilt about the centre of the skull so the band stays seated on the dome.
  const hat = group(head, 0, 0.092, -0.01);
  hat.rotation.set(-0.106, 0, -0.165 * sign);
  const navy = 0x14_1d_39;
  ball(hat, navy, 0, 0.42, 0, 0.59, 0.391, 0.518);
  cone(hat, 0xb3_17_31, 0, 0.26, 0, 0.592, 0.661, 0.143).scale.z = 0.882;
  fold(hat, navy, brim);
  tube(hat, gold, edge, 0.029);
  tube(hat, 0xe5_85_26, piping, 0.014);
  const skull = group(hat, 0, 0.605, 0.602);
  skull.rotation.x = -0.19;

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

    const brow = curve(
      [-s * 0.153, 0.068, 0.093],
      [-s * 0.056, 0.15, 0.12],
      [s * 0.054, 0.182, 0.085],
      [s * 0.146, 0.148, 0.025],
      [s * 0.196, 0.094, -0.064]
    );

    const bridge = brow.getPoint(0);
    ball(eye, 0xb3_23_39, bridge.x, bridge.y, bridge.z, 0.064);
    tube(eye, 0xb3_23_39, brow, 0.064, 0.019);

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

  return ({ seconds: t, blow: impact, filled, blend }: Motion) => {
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
