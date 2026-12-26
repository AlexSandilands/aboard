// Draws what a canvas would as SVG, for pages that run no script. It knows only what the drawing uses, and throws at the
// rest: a change to the drawing that the still can't follow fails the tests instead of drawing something else.
import type { Pen } from "./drawCore.ts";

type Matrix = readonly [number, number, number, number, number, number];
interface Gradient {
  /** Centre, outer and inner radius. */
  at: readonly [number, number, number, number];
  stops: Array<[number, string]>;
}
interface Shape {
  d: string;
  /** What it is filled or stroked with. */
  paint: string | Gradient;
  /** The line's width, or null when it is filled. */
  width: number | null;
  matrix: Matrix;
  clip: { d: string; matrix: Matrix } | null;
}

const UNMOVED: Matrix = [1, 0, 0, 1, 0, 0];
const times = ([a, b, c, d, e, f]: Matrix, [g, h, i, j, k, l]: Matrix): Matrix => [
  a * g + c * h,
  b * g + d * h,
  a * i + c * j,
  b * i + d * j,
  a * k + c * l + e,
  b * k + d * l + f,
];
const short = (v: number, places = 1) => String(Number(v.toFixed(places)));
const TAU = Math.PI * 2;

const cannot = (what: string): never => {
  throw new Error(`The still can't draw ${what}: teach SvgPen first`);
};

/** One recording of a drawing. */
class SvgPen implements Pen {
  readonly shapes: Shape[] = [];
  fillStyle: unknown = "rgba(0,0,0,1)";
  strokeStyle: unknown = "rgba(0,0,0,1)";
  lineWidth = 1;
  globalAlpha = 1;
  setLineDash(segments: number[]) {
    if (segments.length) cannot("a dashed line");
  }
  private d = "";
  /** The path ends in a line, which a canvas would join to an arc. */
  private inLine = false;
  private matrix = UNMOVED;
  private clipped: Shape["clip"] = null;
  private readonly saved: Array<() => void> = [];

  save() {
    const { matrix, clipped, fillStyle, strokeStyle, lineWidth, globalAlpha } = this;
    this.saved.push(() => {
      this.matrix = matrix;
      this.clipped = clipped;
      Object.assign(this, { fillStyle, strokeStyle, lineWidth, globalAlpha });
    });
  }
  restore() {
    this.saved.pop()?.();
  }
  translate(x: number, y: number) {
    this.matrix = times(this.matrix, [1, 0, 0, 1, x, y]);
  }
  rotate(angle: number) {
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
    this.matrix = times(this.matrix, [cos, sin, -sin, cos, 0, 0]);
  }
  scale(x: number, y: number) {
    this.matrix = times(this.matrix, [x, 0, 0, y, 0, 0]);
  }
  beginPath() {
    this.d = "";
    this.inLine = false;
  }
  moveTo(x: number, y: number) {
    this.d += `M${short(x)} ${short(y)}`;
    this.inLine = true;
  }
  lineTo(x: number, y: number) {
    this.d += `L${short(x)} ${short(y)}`;
    this.inLine = true;
  }
  rect(x: number, y: number, w: number, h: number) {
    this.d += `M${short(x)} ${short(y)}h${short(w)}v${short(h)}h${short(-w)}z`;
  }
  arc(x: number, y: number, r: number, from: number, to: number, back = false) {
    if (Math.abs(to - from) < TAU)
      return back ? cannot("part of a circle backwards") : this.ellipse(x, y, r, r, 0, from, to);
    if (this.inLine) cannot("a circle joined to a line");
    // SVG draws no arc that ends where it began: two halves make the circle.
    const [round, sweep] = [short(r), back ? 0 : 1];
    const half = (dx: number) => `a${round} ${round} 0 1 ${sweep} ${short(dx)} 0`;
    this.d += `M${short(x + r)} ${short(y)}${half(-2 * r)}${half(2 * r)}`;
  }
  ellipse(x: number, y: number, rx: number, ry: number, _turn: 0, from: number, to: number) {
    if (this.inLine) cannot("an arc joined to a line");
    if (to <= from || to - from >= TAU) cannot("an ellipse that isn't an arc of one, forwards");
    const at = (a: number) => `${short(x + Math.cos(a) * rx)} ${short(y + Math.sin(a) * ry)}`;
    this.d += `M${at(from)}A${short(rx)} ${short(ry)} 0 ${to - from > Math.PI ? 1 : 0} 1 ${at(to)}`;
  }
  clip() {
    if (this.clipped) cannot("a clip inside a clip");
    this.clipped = { d: this.d, matrix: this.matrix };
  }
  fill() {
    this.add(this.fillStyle, null);
  }
  stroke() {
    this.add(this.strokeStyle, this.lineWidth);
  }
  createRadialGradient(x0: number, y0: number, r0: number, x: number, y: number, r: number) {
    if (x0 !== x || y0 !== y) cannot("a gradient around two points");
    const gradient: Gradient = { at: [x, y, r, r0], stops: [] };
    return Object.assign(gradient, {
      addColorStop: (at: number, colour: string) => void gradient.stops.push([at, colour]),
    });
  }
  private add(paint: unknown, width: number | null) {
    if (this.globalAlpha !== 1) cannot("with globalAlpha");
    if (typeof paint === "string" ? !paint.startsWith("rgba(") : width !== null) {
      cannot("a colour that isn't rgba(), or a line in a gradient");
    }
    this.shapes.push({ d: this.d, paint: paint as Shape["paint"], width, matrix: this.matrix, clip: this.clipped });
  }
}

/** All of a shape but its colours. */
const form = ({ paint, ...shape }: Shape) =>
  JSON.stringify([shape, typeof paint === "string" ? null : [paint.at, paint.stops.map(([at]) => at)]]);

/** A colour for the light scheme and one for the dark, as one. */
const either = (light: string, dark: string) => (light === dark ? light : `light-dark(${light},${dark})`);

/** An `rgba()` in the few steps `#rgba` has, so that lines nearly alike become one path. */
function rough(rgba: string): string {
  const [r, g, b, a] = rgba
    .slice(rgba.indexOf("(") + 1, -1)
    .split(",")
    .map(Number);
  return `#${[r! / 255, g! / 255, b! / 255, a!].map((v) => Math.round(v * 15).toString(16)).join("")}`;
}

const moved = (matrix: Matrix) =>
  matrix === UNMOVED ? "" : ` transform="matrix(${matrix.map((v) => short(v, 4)).join(" ")})"`;

/**
 * What `draw` draws, as the inside of an `<svg>` without fill of its own. It draws once in the light scheme's colours and
 * once in the dark's, and each shape carries both; it throws when the shapes aren't the same both times. `id` begins the ids it needs, which are
 * the whole page's.
 */
export function drawnAsSvg(id: string, draw: (pen: Pen, dark: boolean) => void): string {
  const [light, dark] = [new SvgPen(), new SvgPen()];
  draw(light, false);
  draw(dark, true);
  const other = dark.shapes.map(form);
  if (light.shapes.length !== other.length || light.shapes.some((shape, i) => form(shape) !== other[i])) {
    throw new Error("The drawing has other shapes in dark than in light: one still can't show both");
  }
  let defs = "";
  let body = "";
  let ids = 0;
  let alike = new Map<string, string>();
  let clip: Shape["clip"] = null;
  const flush = () => {
    for (const [attributes, d] of alike) body += `<path d="${d}"${attributes}/>`;
    alike = new Map();
  };
  const clipTo = (next: Shape["clip"]) => {
    if (next === clip) return;
    flush();
    if (clip) body += "</g>";
    if (next) {
      const name = `${id}${ids++}`;
      defs += `<clipPath id="${name}"><path d="${next.d}"${moved(next.matrix)}/></clipPath>`;
      body += `<g clip-path="url(#${name})">`;
    }
    clip = next;
  };
  light.shapes.forEach((shape, i) => {
    const inDark = dark.shapes[i]!.paint;
    clipTo(shape.clip);
    if (typeof shape.paint === "string") {
      const colour = either(rough(shape.paint), rough(inDark as string));
      const how =
        shape.width === null
          ? ` style="fill:${colour}"`
          : ` style="stroke:${colour}" stroke-width="${short(shape.width)}"`;
      const attributes = `${how}${moved(shape.matrix)}`;
      alike.set(attributes, (alike.get(attributes) ?? "") + shape.d);
      return;
    }
    flush();
    const name = `${id}${ids++}`;
    const [x, y, r, inner] = shape.paint.at;
    const stops = shape.paint.stops.map(
      ([at, colour], n) =>
        `<stop offset="${short(at, 3)}" style="stop-color:${either(colour, (inDark as Gradient).stops[n]![1])}"/>`,
    );
    defs += `<radialGradient id="${name}" gradientUnits="userSpaceOnUse" cx="${short(x)}" cy="${short(y)}" r="${short(r)}"${inner ? ` fr="${short(inner)}"` : ""}>${stops.join("")}</radialGradient>`;
    body += `<path d="${shape.d}" fill="url(#${name})"${moved(shape.matrix)}/>`;
  });
  clipTo(null);
  flush();
  return `<defs>${defs}</defs>${body}`;
}
