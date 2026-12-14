import * as Three from "three";
import type { Group, Scene } from "three";

import type { ThemeFrame } from "../frame.ts";
import type { Geometry } from "./geometry.ts";
import { curve, group } from "./geometry.ts";

const { cos, sin } = Math;
const ink = 0x0c_09_13;
const plum = 0x2e_20_30;
const ivory = 0xff_f3_c4;
const gold = 0xe9_b8_77;
const amber = new Three.Color(0xff_b2_24);
const fire = new Three.Color(0xff_61_12);
const blood = new Three.Color(0xff_0b_2c);

const ramp = (value: number) => Math.max(0, Math.min(1, value));

const polygon = (...points: (readonly [number, number])[]) =>
  new Three.Shape(points.map(([x, y]) => new Three.Vector2(x, y))).closePath();

/** Thick cuts keep their ink silhouettes when the orthographic camera sees an edge. */
const cuts =
  ({ flat, relief }: Geometry) =>
  (
    parent: Group,
    color: number,
    outline: Parameters<Geometry["relief"]>[2],
    z: number,
    depth = 3
  ) => {
    const mesh = relief(parent, flat(color), outline, depth, 0);
    mesh.position.z = z;

    return mesh;
  };

type Cut = ReturnType<typeof cuts>;

const cranium = (head: Group, cut: Cut) => {
  cut(
    head,
    ink,
    new Three.Shape()
      .moveTo(-476, -46)
      .lineTo(-334, 63)
      .quadraticCurveTo(0, 265, 334, 63)
      .lineTo(476, -46)
      .lineTo(366, -179)
      .quadraticCurveTo(0, -317, -366, -179)
      .closePath(),
    -160,
    135
  );
  cut(head, gold, polygon([-37, 27], [37, 27], [0, 3]), 235, 9);
  cut(head, ivory, polygon([-37, 27], [37, 27], [-10, 19]), 245);
};

const ear = (side: Group, cut: Cut) => {
  const pivot = group(side, 268, 68, -136);
  cut(
    pivot,
    ink,
    new Three.Shape()
      .moveTo(-148, 21)
      .quadraticCurveTo(-14, 117, 107, 186)
      .lineTo(80, -45)
      .closePath(),
    0,
    82
  );
  cut(pivot, gold, polygon([-122, 30], [98, 175], [87, 142], [83, 158]), 83);
  cut(
    pivot,
    0x95_38_38,
    polygon([-68, 36], [77, 147], [57, 14], [44, 56], [33, 33], [26, 60]),
    88
  );
  cut(pivot, plum, polygon([-36, 34], [65, 127], [30, 45]), 92);

  return pivot;
};

const cheek = (side: Group, cut: Cut, geometry: Geometry) => {
  cut(
    side,
    ink,
    polygon(
      [189, 98],
      [416, 21],
      [372, 23],
      [526, -48],
      [460, -51],
      [572, -167],
      [310, -182],
      [222, -66]
    ),
    -22,
    24
  );
  cut(
    side,
    plum,
    polygon(
      [288, 82],
      [388, 32],
      [332, 43],
      [499, -39],
      [431, -32],
      [524, -129],
      [346, -30],
      [379, -22]
    ),
    4
  );
  cut(
    side,
    gold,
    polygon([292, 77], [378, 35], [343, 45], [467, -26], [316, 51], [339, 46]),
    8
  );
  cut(
    side,
    plum,
    polygon([201, 22], [303, 51], [264, 32], [302, 31], [183, 8]),
    12
  );
  const whiskers = group(side, 208, 16, 242);

  for (const j of [-1, 0, 1]) {
    geometry.tube(
      whiskers,
      geometry.flat(gold),
      curve([0, 5 * j, 0], [147, 8 + 32 * j, 13], [394, 14 + j * 86, 27]),
      3.3,
      0.45
    );
  }

  return whiskers;
};

const eye = (side: Group, cut: Cut, geometry: Geometry) => {
  const socket = group(side, 144, 57, 109);
  const lens = group(socket);

  const outline = new Three.Shape()
    .moveTo(-103, 0)
    .quadraticCurveTo(-29, 51, 112, 26)
    .quadraticCurveTo(18, -71, -103, 0);

  const iris = cut(lens, 0xff_a4_20, outline, 0, 26);
  const light = geometry.glow(lens, 0xff_29_15, 350, 154);
  light.position.z = -12;
  const halo = cut(lens, 0x87_12_23, outline, -4);
  halo.scale.set(1.09, 1.32, 1);
  cut(
    lens,
    0xff_dd_79,
    new Three.Shape()
      .moveTo(-94, 0)
      .quadraticCurveTo(-1, -34, 97, 19)
      .quadraticCurveTo(12, -62, -94, 0),
    28
  );
  const pupil = group(lens, 0, 0, 35);
  cut(pupil, ink, polygon([0, 36], [15, 1], [0, -31], [-15, 1]), 0, 8);
  geometry.ball(pupil, geometry.flat(ivory), -6, 6, 12, 4.5);
  const lid = group(socket, 0, 0, 58);
  cut(lid, ink, polygon([-112, 0], [127, 20], [102, 44], [-37, 39]), 0, 9);

  const ridge = cut(
    lid,
    0xdf_95_56,
    polygon([-109, 0], [-64, 21], [-76, 12], [141, 46], [95, 23], [-72, 2]),
    11,
    9
  );

  cut(lid, ivory, polygon([-68, 5], [109, 34], [60, 21]), 21);

  const lash = cut(
    socket,
    gold,
    new Three.Shape()
      .moveTo(-97, 1)
      .quadraticCurveTo(0, -34, 110, 12)
      .quadraticCurveTo(8, -51, -97, 1),
    90
  );

  return (open: number, glare: number, fury: number, look: number) => {
    socket.rotation.z = 0.175 * glare;
    lens.scale.y = 0.02 + open * (1.15 - 0.19 * glare);
    lens.visible = open > 0.01;
    lash.visible = !lens.visible;
    lid.position.y = open * (11 - 8 * glare);
    lid.rotation.x = -0.48 * open;
    lid.visible = lens.visible;
    pupil.position.x = look;
    pupil.scale.x = 0.66 + 0.58 * fury;
    iris.material.color
      .lerpColors(amber, fire, glare)
      .lerp(blood, ramp(glare * 2 - 1));
    ridge.material.color.lerpColors(goldColor, blood, glare);
    halo.material.color.lerpColors(shadow, blood, fury);
    light.material.opacity = 0.44 + 0.47 * fury;
    light.material.color.copy(iris.material.color);
  };
};

const goldColor = new Three.Color(gold);
const shadow = new Three.Color(0x58_15_23);

const grin = (head: Group, cut: Cut, geometry: Geometry) => {
  const mouth = group(head, 0, 0, 12);
  const jaw = group(mouth);
  const glow = geometry.glow(jaw, 0xff_02_1c, 998, 290);
  glow.position.set(0, -125, -8);

  // Why: The jaw opens from the line between the two corners, behind the fixed upper lip.
  const crescent = new Three.Shape()
    .moveTo(-422, 0)
    .quadraticCurveTo(0, -56, 422, 0)
    .bezierCurveTo(279, -235, -279, -235, -422, 0);

  cut(jaw, 0xff_29_38, crescent, 0, 8);
  const lining = cut(jaw, 0x9a_08_24, crescent, 9);
  lining.scale.set(0.98, 0.95, 1);
  const throat = cut(jaw, 0x24_03_10, crescent, 14);
  throat.scale.set(0.945, 0.86, 1);
  cut(
    jaw,
    0xf1_12_32,
    new Three.Shape()
      .moveTo(-228, -128)
      .quadraticCurveTo(-104, -94, 0, -117)
      .quadraticCurveTo(104, -94, 228, -128)
      .quadraticCurveTo(0, -198, -228, -128),
    19
  );
  cut(
    jaw,
    0xff_81_64,
    new Three.Shape()
      .moveTo(-173, -147)
      .quadraticCurveTo(0, -170, 173, -147)
      .quadraticCurveTo(0, -180, -173, -147),
    23
  );
  const teeth = group(mouth, 0, 0, 193);

  for (const sign of [-1, 1]) {
    const upper = group(teeth);
    upper.scale.x = sign;

    // Why: Each crown starts behind the curved lip, so the smirk reveals the tips first.
    for (let tooth = 0; tooth < 5; tooth += 1) {
      const x = 3 + tooth * 51;
      const y = -42 + 42 * (x / 422) ** 2;
      cut(
        upper,
        ivory,
        polygon(
          [x, y + 10],
          [x + 48, y + 14],
          [x + 40, y - 27],
          [x + 20, y - 39],
          [x + 5, y - 31]
        ),
        0,
        7
      );
      cut(upper, gold, polygon([x, y + 10], [x + 12, y], [x + 5, y - 31]), 8);
    }

    cut(
      upper,
      ivory,
      new Three.Shape()
        .moveTo(260, -12)
        .lineTo(339, -5)
        .quadraticCurveTo(321, -76, 248, -127)
        .quadraticCurveTo(269, -66, 260, -12),
      0,
      9
    );
    cut(
      upper,
      gold,
      polygon([260, -12], [283, -22], [248, -127], [263, -65]),
      10
    );
    cut(upper, ivory, polygon([345, -5], [389, 0], [338, -53]), 0, 7);
    const lower = group(jaw, 0, 0, 27);
    lower.scale.x = sign;
    cut(lower, ivory, polygon([280, -116], [304, -80], [312, -100]), 0, 6);
    cut(lower, gold, polygon([242, -131], [269, -110], [268, -121]), 0, 6);
  }

  // Invariant: The upper lip masks the folded jaw and remains its only edge as it opens.
  cut(
    mouth,
    ink,
    new Three.Shape()
      .moveTo(-422, 0)
      .quadraticCurveTo(0, -84, 422, 0)
      .lineTo(318, 25)
      .quadraticCurveTo(0, 6, -318, 25)
      .closePath(),
    207
  );

  const lip = cut(
    mouth,
    0xf7_c4_81,
    new Three.Shape()
      .moveTo(-422, 0)
      .quadraticCurveTo(0, -84, 422, 0)
      .quadraticCurveTo(0, -94, -422, 0),
    212
  );

  return (open: number, smirk: number) => {
    mouth.scale.x = 0.48 + 0.52 * ramp(open * 2.3 + smirk * 0.12);
    mouth.rotation.z = 0.087 * smirk;
    jaw.scale.y = 0.18 + 0.82 * open;
    jaw.visible = open > 0.03;
    glow.material.opacity = open * 0.87;
    teeth.scale.y = 0.45 + 0.55 * ramp(open * 1.5);
    teeth.visible = open > 0.18;
    lip.material.color.lerpColors(goldColor, blood, ramp(open * 1.75));
  };
};

export const createCat = (scene: Scene, geometry: Geometry) => {
  const cut = cuts(geometry);
  const poster = group(scene);
  const head = group(poster);
  cranium(head, cut);

  const sides = [-1, 1].map((sign) => {
    const side = group(head);
    side.scale.x = sign;

    return {
      sign,
      pivot: ear(side, cut),
      whiskers: cheek(side, cut, geometry),
      gaze: eye(side, cut, geometry),
    };
  });

  const smile = grin(head, cut, geometry);
  let beat = 0;
  let previous = 0;

  return (frame: ThemeFrame, width: number, height: number, target: number) => {
    const { still, t, hit, x } = frame;
    const time = still ? 0 : t / 1000;
    const blend = still || !previous ? 1 : 1 - Math.exp((previous - t) / 145);
    previous = t;
    beat += (target - beat) * blend;
    const awake = ramp(beat - 1);
    const glare = ramp((beat - 1) / 2);
    const fury = ramp(beat - 3);
    const snap = still ? 0 : Math.max(0, 1 - Math.abs(hit - 105) / 105);
    const laugh = still ? 0 : fury * sin(time * 12);

    const open =
      0.17 * ramp(beat) + 0.28 * awake + 0.39 * ramp(beat - 2) + 0.16 * fury;

    // Invariant: Match the fallback plate: the nose sits at 26%, the chin at 38%.
    const scale = (height * 0.44) / 900;
    poster.scale.set((width * 0.56) / 1440, scale, scale);
    poster.position.y = height * 0.24;
    head.rotation.set(0.031 * glare, x * 0.037, -0.024 * fury + laugh * 0.006);
    head.position.y = 2 * sin(time * 1.8) + 3 * laugh;
    smile(open * (1 + 0.07 * laugh - 0.49 * snap), ramp(beat) - awake);

    for (const { sign, pivot, whiskers, gaze } of sides) {
      const lift = sign < 0 ? ramp(beat) : awake;
      const twitch = still ? 0 : Math.max(0, cos(time * 2.6 + sign)) ** 27;
      pivot.rotation.z = -0.89 * (1 - lift) + 0.09 * twitch;
      pivot.rotation.y = 0.2 * sin(time * 1.5) + 0.17 * lift;
      whiskers.rotation.z = 0.06 * twitch + 0.04 * laugh + 0.12 * snap;
      gaze(
        lift * (0.39 + 0.61 * awake),
        glare,
        fury,
        sign * (x * 14 + sin(time * 1.4) * 6)
      );
    }

    return true;
  };
};
