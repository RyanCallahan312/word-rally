import type { Group, Scene } from "three";

import type { Geometry } from "./geometry.ts";
import { group } from "./geometry.ts";
import type { Model } from "./models.ts";
import { shade } from "./models.ts";

const { sin, cos } = Math;

type Prop = (
  geometry: Geometry,
  container: Group,
  palette: Model["palette"]
) => (seconds: number, impact: number, filled: number, blend: number) => void;

const mochi: Prop = ({ ball, ring, cone }, g, palette) => {
  const dish = group(g);
  cone(dish, 0xe6_93_bb, 0, -0.35, 0, 0.82, 0.48, 0.36);
  ring(dish, 0xff_f6_e9, 0, -0.18, 0, 0.82, 0.06).rotation.x = Math.PI / 2;

  const sweets = Array.from({ length: 11 }, (_, j) => {
    const a = j * 2.4;
    const radius = j < 7 ? 0.51 : 0.23;
    const upper = j < 10 ? 0.24 : 0.51;

    return ball(
      dish,
      shade(palette, j),
      radius * cos(a),
      j < 7 ? -0.05 : upper,
      radius * sin(a),
      0
    );
  });

  return (t, impact, filled, blend) => {
    dish.rotation.set(0.28 + 0.13 * sin(t), t * 0.3, 0);

    for (const [i, sweet] of sweets.entries()) {
      const target = i < filled ? 0.223 + impact * 0.025 : 0;
      const radius = sweet.scale.x + (target - sweet.scale.x) * blend;
      sweet.visible = radius > 0.001;
      sweet.scale.setScalar(sweet.visible ? radius : 0);
    }
  };
};

const creature: Prop = ({ ball, ring }, kraken) => {
  ball(kraken, 0xee_4a_58, 0, 0.18, 0, 0.64, 0.64, 0.53);

  for (const s of [-1, 1]) {
    ball(kraken, 0xff_f4_b4, s * 0.233, 0.17, 0.493, 0.157);
    ball(kraken, 0x26_1c_40, s * 0.232, 0.159, 0.61, 0.093);
    ball(kraken, 0xff_ff_ff, s * 0.232 - 0.041, 0.205, 0.692, 0.028);
  }

  const mouth = ring(kraken, 0x96_16_3d, 0, -0.08, 0.5, 0.078, 0.041);
  const legs: Group[] = [];
  let cheer = 0;

  for (const s of [-1, 1]) {
    for (let j = 0; j < 3; j += 1) {
      const leg = group(kraken, s * (0.2 + j * 0.089), -0.19, -0.12);
      legs.push(leg);

      for (let k = 0; k < 10; k += 1) {
        ball(
          leg,
          k % 3 === 2 ? 0xff_99_57 : 0xec_43_64,
          s * 0.054 * k,
          -0.097 * k + 0.004 * k * k,
          0,
          0.146 - 0.008 * k
        );
      }
    }
  }

  return (t, impact, filled, blend) => {
    cheer += (filled / 11 - cheer) * blend;
    mouth.scale.setScalar(1 + 0.3 * cheer + impact);

    for (const [i, leg] of legs.entries()) {
      const wave = sin(t * 2 + i);
      leg.rotation.z =
        Math.sign(leg.position.x) *
        ((i % 3) * 0.53 - 0.22 + cheer * (0.38 + 0.16 * wave));
      leg.rotation.x = (0.22 + 0.21 * cheer) * wave + impact * 0.72;

      for (const [j, joint] of leg.children.entries()) {
        joint.position.z = (0.12 + cheer * 0.08) * sin(3 * t + i + j * 0.29);
      }
    }
  };
};

const props = { 37: mochi, 40: creature };

export const createProps = (scene: Scene, model: Model, geometry: Geometry) =>
  [-1, 1].map((sign) => {
    const body = group(scene);
    const animate = props[model.id](geometry, body, model.palette);

    return { body, sign, animate };
  });
