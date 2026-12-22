import { MutableHashMap, Option, Predicate, Schema } from "effect";
import {
  CanvasTexture,
  CatmullRomCurve3,
  Color,
  CylinderGeometry,
  DoubleSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  ExtrudeGeometry,
  PlaneGeometry,
  SphereGeometry,
  SRGBColorSpace,
  Texture,
  TorusGeometry,
  TubeGeometry,
  Vector3,
} from "three";
import type { BufferGeometry, IUniform, Object3D } from "three";
import { ParametricGeometry } from "three/addons/geometries/ParametricGeometry.js";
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

export const curve = (...points: (readonly [number, number, number])[]) =>
  new CatmullRomCurve3(points.map(([x, y, z]) => new Vector3(x, y, z)));

// Invariant: The suckers and the tube rings use the same deformation along the arm.
export const curl = (u: number) => 0.115 * u * Math.sin(7.5 * u);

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
  ink: string,
  banner: string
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
  context.font = "238px Rally, Nunito, sans-serif";
  const decoy = points.length > 2;

  const { actualBoundingBoxAscent: ascent, actualBoundingBoxDescent: descent } =
    context.measureText(letter);

  // Why: Rally's Q extends into the points row at the normal cap height.
  const scale = points ? Math.min(1, 172 / (ascent + descent)) : 1;
  context.save();
  context.translate(192, points ? 146 : 192);
  context.scale(scale, scale);
  context.fillText(letter, 0, (ascent - descent) / 2, 264);
  context.restore();

  if (decoy) {
    context.fillStyle = banner;
    context.beginPath();
    context.roundRect(66, 248, 252, 86, 43);
    context.fill();
    context.font = "1000 72px Nunito, sans-serif";
    context.fillStyle = ink;
    context.fillText(points, 192, 292, 214);
  } else {
    context.font = "1000 96px Nunito, sans-serif";
    context.fillText(points, points.length === 2 ? 256 : 280, 294, 116);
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
  let lighting: IUniform<unknown> | undefined;

  const standard = (color: number, roughness: number, metalness = 0) => {
    const paint = new MeshStandardMaterial({ color, roughness, metalness });

    // Why: Three r183 binds one shared lookup after compilation, outside material.map.
    paint.onBeforeCompile = ({ uniforms }) => {
      lighting ??= uniforms["dfgLUT"];
    };

    return paint;
  };

  const surface = (color: Finish, shine = 0): Paint =>
    Predicate.isNumber(color)
      ? cached(materials, `${color}:${shine}`, () =>
          standard(color, 0.68 - shine * 0.54, shine * 0.26)
        )
      : color;

  // Invariant: Each rack position owns its tint, even when two letters share a texture or coat.
  const tint = (index: number, color: number, spent: number) => {
    const paint = cached(materials, `tile:${index}`, () =>
      standard(color, 0.61)
    );

    const from = new Color(color);
    const to = new Color(spent);

    return {
      paint,
      fade: (k: number) => paint.color.lerpColors(from, to, k),
    };
  };

  const mesh = (
    parent: Object3D,
    geometry: BufferGeometry,
    color: Finish,
    x: number,
    y: number,
    z: number,
    shine = 0
  ) => place(parent, new Mesh(geometry, surface(color, shine)), x, y, z);

  const flat = (color: number) =>
    cached(materials, `ink:${color}`, () => new MeshBasicMaterial({ color }));

  const glow = (parent: Object3D, color: number, w: number, h: number) => {
    const paint = cached(materials, `glow:${color}`, () => {
      const pad = doc.createElement("canvas");
      pad.width = 128;
      pad.height = 128;
      const context = pad.getContext("2d");

      if (context) {
        const bloom = context.createRadialGradient(64, 64, 0, 64, 64, 64);
        bloom.addColorStop(0, "#fff");
        bloom.addColorStop(0.55, "#ffffff70");
        bloom.addColorStop(1, "#ffffff00");
        context.fillStyle = bloom;
        context.fillRect(0, 0, 128, 128);
      }

      return new MeshBasicMaterial({
        color,
        map: new CanvasTexture(pad),
        transparent: true,
        depthWrite: false,
      });
    });

    const halo = mesh(
      parent,
      cached(geometries, "plane", () => new PlaneGeometry(1, 1)),
      paint,
      0,
      0,
      0
    );

    halo.scale.set(w, h, 1);

    return halo;
  };

  const fold = (
    parent: Object3D,
    color: number,
    profile: ConstructorParameters<typeof ParametricGeometry>[0]
  ) => {
    const cloth = cached(materials, "tricorn", () => {
      const paint = standard(color, 0.76);
      paint.side = DoubleSide;

      return paint;
    });

    const brim = cached(
      geometries,
      "tricorn",
      () => new ParametricGeometry(profile, 96, 12)
    );

    return mesh(parent, brim, cloth, 0, 0, 0);
  };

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

  // Why: Taper each ring about its own centre so bends retain a circular cross-section.
  const tube = (
    parent: Object3D,
    color: Finish,
    path: CatmullRomCurve3,
    radius: number,
    tip = radius,
    flexible = false
  ) => {
    const key = `tube:${path.points.map((point) => point.toArray().join(",")).join(";")}:${radius}:${tip}:${flexible}`;

    const buffer = cached(geometries, key, () => {
      const segments = path.points.length * 6;
      const sides = 12;
      const tubeBuffer = new TubeGeometry(path, segments, radius, sides);

      if (tip !== radius || flexible) {
        const positions = tubeBuffer.getAttribute("position");
        const vertex = new Vector3();

        // Why: Both extremes bound the curl and avoid a one-iteration morph loop on D3D.
        const bends = flexible
          ? { positive: positions.clone(), negative: positions.clone() }
          : undefined;

        for (let i = 0; i <= segments; i += 1) {
          const u = i / segments;
          const center = path.getPointAt(u);
          const offset = curl(u);

          for (let j = 0; j <= sides; j += 1) {
            const index = i * (sides + 1) + j;
            vertex
              .fromBufferAttribute(positions, index)
              .lerp(center, u * (1 - tip / radius));
            positions.setXYZ(index, vertex.x, vertex.y, vertex.z);
            bends?.positive.setXYZ(
              index,
              vertex.x,
              vertex.y + offset,
              vertex.z
            );
            bends?.negative.setXYZ(
              index,
              vertex.x,
              vertex.y - offset,
              vertex.z
            );
          }
        }

        tubeBuffer.computeVertexNormals();

        if (bends) {
          tubeBuffer.morphAttributes.position = [
            bends.positive,
            bends.negative,
          ];
        }
      }

      return tubeBuffer;
    });

    return mesh(parent, buffer, color, 0, 0, 0);
  };

  const relief = (
    parent: Object3D,
    color: Finish,
    outline: Exclude<
      NonNullable<ConstructorParameters<typeof ExtrudeGeometry>[0]>,
      readonly unknown[]
    >,
    depth: number,
    bevel: number
  ) =>
    mesh(
      parent,
      cached(
        geometries,
        `relief:${outline.uuid}:${depth}:${bevel}`,
        () =>
          new ExtrudeGeometry(outline, {
            depth,
            bevelEnabled: bevel > 0,
            bevelSize: bevel,
            bevelThickness: bevel,
            bevelSegments: 3,
          })
      ),
      color,
      0,
      0,
      0,
      0.32
    );

  const badge = (
    parent: Object3D,
    letter: string,
    points: string,
    z: number,
    w: number,
    ink: string,
    banner: string
  ) => {
    const label = cached(
      materials,
      `label:${letter}:${points}:${ink}:${banner}`,
      () => drawLabel(doc, letter, points, ink, banner)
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

  const isTexture = Schema.is(Schema.instanceOf(Texture));

  const dispose = () => {
    if (isTexture(lighting?.value)) {
      lighting.value.dispose();
    }

    lighting = undefined;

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

  return {
    badge,
    ball,
    cone,
    dispose,
    flat,
    fold,
    glow,
    relief,
    ring,
    round,
    tint,
    tube,
  };
};

export type Geometry = ReturnType<typeof createGeometry>;
