import { MutableHashMap, Option, Predicate } from "effect";
import {
  CanvasTexture,
  CylinderGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  OctahedronGeometry,
  PlaneGeometry,
  SphereGeometry,
  SRGBColorSpace,
  TorusGeometry,
} from "three";
import type { BufferGeometry, Object3D } from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";

type Paint = MeshBasicMaterial | MeshStandardMaterial;

type Finish = number | Paint;

export const place = <A extends Object3D>(
  parent: Object3D,
  object: A,
  x = 0,
  y = 0,
  z = 0
) => {
  object.position.set(x, y, z);
  parent.add(object);

  return object;
};

export const group = (parent: Object3D, x = 0, y = 0, z = 0) =>
  place(parent, new Group(), x, y, z);

const cached = <A>(
  items: MutableHashMap.MutableHashMap<string, A>,
  key: string,
  build: () => A
) => {
  const found = MutableHashMap.get(items, key);

  if (Option.isSome(found)) {
    return found.value;
  }

  const value = build();
  MutableHashMap.set(items, key, value);

  return value;
};

const drawLabel = (
  doc: Document,
  letter: string,
  points: string,
  ink: string
) => {
  const pad = doc.createElement("canvas");
  pad.width = 384;
  pad.height = 384;
  const context = pad.getContext("2d");

  if (!context) {
    throw new Error("Cannot draw tile labels");
  }

  context.textBaseline = "middle";
  context.textAlign = "center";
  context.fillStyle = ink;
  context.font = "238px Rally, sans-serif";
  const fullWidth = points.length > 2;
  context.fillText(letter, 188, fullWidth ? 165 : 190, 290);
  context.font = "1000 78px Nunito, sans-serif";

  if (fullWidth) {
    context.fillStyle = "#ff91b9";
    context.fillRect(24, 254, 336, 104);
    context.fillStyle = "#211943";
    context.fillText(points, 192, 307, 316);
  } else {
    context.fillText(points, 304, 305, 116);
  }

  const map = new CanvasTexture(pad);
  map.colorSpace = SRGBColorSpace;
  map.anisotropy = 4;

  return new MeshBasicMaterial({
    map,
    transparent: true,
    depthWrite: false,
    alphaTest: 0.05,
  });
};

/** The canvas owns shared parts so a shuffle or reveal can reuse the same GPU buffers. */
export const createGeometry = (doc: Document) => {
  const materials = MutableHashMap.empty<string, Paint>();
  const geometries = MutableHashMap.empty<string, BufferGeometry>();

  const surface = (color: Finish, shine = 0): Paint =>
    Predicate.isNumber(color)
      ? cached(
          materials,
          `${color}:${shine}`,
          () =>
            new MeshStandardMaterial({
              color,
              roughness: 0.68 - shine * 0.54,
              metalness: shine * 0.26,
            })
        )
      : color;

  const mesh = (
    parent: Object3D,
    geometry: BufferGeometry,
    color: Finish,
    x: number,
    y: number,
    z: number,
    shine = 0
  ) => place(parent, new Mesh(geometry, surface(color, shine)), x, y, z);

  const round = (
    p: Object3D,
    c: Finish,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    r = 0.075,
    shine = 0.36
  ) =>
    mesh(
      p,
      cached(
        geometries,
        `box:${w}:${h}:${d}:${r}`,
        () => new RoundedBoxGeometry(w, h, d, 3, r)
      ),
      c,
      x,
      y,
      z,
      shine
    );

  const ball = (
    p: Object3D,
    c: Finish,
    x: number,
    y: number,
    z: number,
    w: number,
    h = w,
    d = w
  ) => {
    const sphere = mesh(
      p,
      cached(geometries, "sphere", () => new SphereGeometry(1, 24, 14)),
      c,
      x,
      y,
      z,
      0.38
    );

    sphere.scale.set(w, h, d);

    return sphere;
  };

  const cone = (
    p: Object3D,
    c: Finish,
    x: number,
    y: number,
    z: number,
    top: number,
    base: number,
    h: number,
    n = 32
  ) =>
    mesh(
      p,
      cached(
        geometries,
        `cone:${top}:${base}:${h}:${n}`,
        () => new CylinderGeometry(top, base, h, n)
      ),
      c,
      x,
      y,
      z,
      0.45
    );

  const ring = (
    p: Object3D,
    c: Finish,
    x: number,
    y: number,
    z: number,
    r: number,
    tube: number
  ) =>
    mesh(
      p,
      cached(
        geometries,
        `ring:${r}:${tube}`,
        () => new TorusGeometry(r, tube, 10, 48)
      ),
      c,
      x,
      y,
      z,
      0.8
    );

  const gem = (
    p: Object3D,
    c: Finish,
    x: number,
    y: number,
    z: number,
    size: number
  ) => {
    const crystal = mesh(
      p,
      cached(geometries, "gem", () => new OctahedronGeometry(0.5)),
      c,
      x,
      y,
      z,
      0.9
    );

    crystal.scale.set(size, size * 1.65, size);

    return crystal;
  };

  const badge = (
    parent: Object3D,
    letter: string,
    points: string,
    z: number,
    w: number,
    ink: string
  ) => {
    const label = cached(materials, `label:${letter}:${points}:${ink}`, () =>
      drawLabel(doc, letter, points, ink)
    );

    const plane = mesh(
      parent,
      cached(geometries, "plane", () => new PlaneGeometry(1, 1)),
      label,
      0,
      0,
      z
    );

    plane.scale.setScalar(w);

    return plane;
  };

  const dispose = () => {
    for (const paint of MutableHashMap.values(materials)) {
      paint.map?.dispose();
      paint.dispose();
    }

    for (const geometry of MutableHashMap.values(geometries)) {
      geometry.dispose();
    }

    MutableHashMap.clear(materials);
    MutableHashMap.clear(geometries);
  };

  return { badge, ball, cone, dispose, gem, ring, round };
};

export type Geometry = ReturnType<typeof createGeometry>;
