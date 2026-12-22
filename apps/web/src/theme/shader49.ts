import type { ThemeFrame } from "#theme/frame";

// Why: A single oversized triangle covers the panel without a diagonal seam or vertex buffers.
const vertex = `#version 300 es
void main() {
  vec2 corner = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

const fragment = `#version 300 es
precision highp float;
uniform vec2 uCenter;
uniform float uScale;
uniform vec2 uPointer;
uniform float uTime;
uniform float uSheen;
out vec4 color;

const vec3 paper = vec3(246., 246., 239.) / 255.;
const vec3 ink = vec3(17., 18., 16.) / 255.;
const vec3 lime = vec3(211., 255., 38.) / 255.;

void main() {
  vec2 p = (gl_FragCoord.xy - uCenter) / uScale;
  float radius = length(p);
  float depth = log2(max(radius, 0.01));

  // Bend the walls rather than rotating a flat plate. Parallax goes to zero at the dial.
  float angle = 0.67 * depth + 0.28 * sin(2.3 * depth - uTime * 0.47);
  p -= uPointer * radius * radius * 0.065;
  vec2 q = mat2(cos(angle), sin(angle), -sin(angle), cos(angle)) * p;

  // A sixth-power superellipse gives rounded corners with no angular branch cut.
  vec2 square = q * q;
  vec2 sixth = square * square * square;
  float wall = log2(max(sixth.x + sixth.y, 1e-12)) / 6.0;

  float phase = 7.0 * wall - uTime * 0.46;
  float aa = max(0.5 * fwidth(phase), 0.0001);
  float edge = abs(fract(phase) - 0.5) - 0.25;
  float band = smoothstep(-aa, aa, edge);
  band = mix(band, 0.5, smoothstep(0.14, 0.35, aa));

  // Tint only the paper side of the existing facets.
  float bevel = band * (1.0 - smoothstep(0.025, 0.095, edge));
  vec3 base = mix(ink, paper, band);
  color = vec4(mix(base, lime, uSheen * bevel), 1.0);
}`;

const link = (gl: WebGL2RenderingContext) => {
  const program = gl.createProgram();
  const vs = gl.createShader(gl.VERTEX_SHADER);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);

  if (!vs || !fs) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    gl.deleteProgram(program);

    return null;
  }

  gl.shaderSource(vs, vertex);
  gl.shaderSource(fs, fragment);
  gl.compileShader(vs);
  gl.compileShader(fs);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.detachShader(program, vs);
  gl.detachShader(program, fs);
  gl.deleteShader(vs);
  gl.deleteShader(fs);

  if (gl.getProgramParameter(program, gl.LINK_STATUS) !== true) {
    gl.deleteProgram(program);

    return null;
  }

  return program;
};

export const createShader49 = (win: Window, request: () => void) => {
  const doc = win.document;
  const canvas = doc.createElement("canvas");

  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
  });

  if (!gl) {
    return null;
  }

  const program = link(gl);

  if (!program) {
    gl.getExtension("WEBGL_lose_context")?.loseContext();

    return null;
  }

  gl.useProgram(program);
  const center = gl.getUniformLocation(program, "uCenter");
  const scale = gl.getUniformLocation(program, "uScale");
  const pointer = gl.getUniformLocation(program, "uPointer");
  const time = gl.getUniformLocation(program, "uTime");
  const sheen = gl.getUniformLocation(program, "uSheen");
  const resize = new ResizeObserver(request);
  let previous = 0;
  let elapsed = 0;
  let disposed = false;
  let active = false;

  const visibility = () => {
    previous = 0;
    request();
  };

  const destroy = () => {
    if (disposed) {
      return;
    }

    disposed = true;
    active = false;
    resize.disconnect();
    doc.removeEventListener("visibilitychange", visibility);
    canvas.removeEventListener("webglcontextlost", destroy);
    delete canvas.parentElement?.dataset["shader"];
    canvas.remove();

    if (!gl.isContextLost()) {
      gl.useProgram(null);
      gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
  };

  doc.addEventListener("visibilitychange", visibility);
  canvas.addEventListener("webglcontextlost", destroy);
  resize.observe(canvas);

  const render = ({ t, still, x, y, hit: age }: ThemeFrame) => {
    const art = doc.querySelector(".story-art");

    if (disposed || doc.hidden || !art) {
      active = false;

      return;
    }

    active = !still;

    if (canvas.parentElement !== art) {
      delete canvas.parentElement?.dataset["shader"];
      art.append(canvas);
    }

    const ratio = Math.min(win.devicePixelRatio || 1, 2);
    const bounds = art.getBoundingClientRect();
    const width = Math.round(bounds.width * ratio);
    const height = Math.round(bounds.height * ratio);

    if (!width || !height) {
      return;
    }

    if (width !== canvas.width || height !== canvas.height) {
      canvas.width = width;
      canvas.height = height;
      gl.viewport(0, 0, width, height);
    }

    // Why: Integrate speed so that another hit never rewinds the tunnel.
    const surge = still ? 0 : (1 - Math.exp(-age / 40)) * Math.exp(-age / 150);

    if (previous && !still) {
      elapsed += (Math.min(t - previous, 64) / 1000) * (1 + 2.4 * surge);
    }

    previous = still ? 0 : t;

    // Why: Sample the dial's eased position directly so a second clock can't drift.
    // WebGL measures from the bottom left of the drawing buffer.
    const dial = doc
      .querySelector(".countdown strong, .board .timer")
      ?.getBoundingClientRect();

    const cx = dial
      ? (dial.left + dial.width / 2 - bounds.left) / bounds.width
      : 0.5;

    const cy = dial
      ? (bounds.bottom - dial.top - dial.height / 2) / bounds.height
      : 0.5;

    gl.uniform2f(center, cx * width, cy * height);
    gl.uniform1f(scale, Math.hypot(width, height) / 2);
    gl.uniform1f(time, elapsed);
    gl.uniform1f(sheen, surge * 1.5);
    gl.uniform2f(pointer, x, -y);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    art.toggleAttribute("data-shader", true);
  };

  return {
    render,
    destroy,
    get active() {
      return active;
    },
  };
};
