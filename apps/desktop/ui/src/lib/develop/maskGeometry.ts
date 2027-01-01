/**
 * The geometry of the mask overlay (pure helpers): the map between the screen
 * and the source frame, the handles, the draw gesture, and the weights.
 *
 * Coordinates:
 * - Screen: CSS pixels, y down, in the system of the `content` rect (the
 *   displayed image).
 * - Source: `0..1` per axis of the full source frame (the stored points).
 * - Long-edge units: source pixels divided by the source long edge. Both axes
 *   have the same scale there, as in the engine.
 *
 * The engine reference is `Geometry` in `crates/expose-develop/src/geometry.rs`
 * and `PlacedShape::weight` in `mask.rs`. The map has only flips, a rotation,
 * and a uniform scale. Thus right angles and ellipses keep their shape on the
 * screen.
 */
import type { CropSettings, FrameSize } from './crop';
import { cropMatrix, frameToScreen, screenToFrame, type ScreenRect } from './cropView';
import { clampTo, DEFAULT_MASK_FEATHER, MASK_SHAPE_RANGES, wrapAngle } from './masks';
import type { GradientKind, GradientShape, LinearShape, MaskPoint, RadialShape } from './masks';

export interface ScreenPoint {
  readonly x: number;
  readonly y: number;
}

/** A pointer drag shorter than this (CSS pixels) is a click. */
export const MIN_DRAW_DISTANCE = 4;
/** The distance of the rotation handle from the ellipse, in CSS pixels. */
export const ROTATE_HANDLE_GAP = 24;
/** The shortest linear gradient, in long-edge units. Equal points have no direction. */
const MIN_LINEAR_LENGTH = 1e-3;
/** The smallest ratio of the two radii of a drawn ellipse. A straight drag would else give a line. */
const MIN_DRAWN_RATIO = 0.1;

/** One axis of the crop in frame pixels, rounded as `span` in `geometry.rs`. */
function span(start: number, length: number, size: number): { origin: number; length: number } {
  const pixels = Math.min(size, Math.max(1, Math.round(length * size)));
  return { origin: Math.min(size - pixels, Math.max(0, Math.round(start * size))), length: pixels };
}

/** The size of the cropped photo in source pixels. */
export function croppedSize(crop: CropSettings, size: FrameSize): FrameSize {
  return {
    width: span(crop.rect.left, crop.rect.width, size.width).length,
    height: span(crop.rect.top, crop.rect.height, size.height).length,
  };
}

/** The map between the displayed (cropped) image and the source frame. */
export class MaskView {
  /** The screen pixels of one source long edge. */
  readonly unit: number;
  readonly #size: FrameSize;
  readonly #content: ScreenRect;
  readonly #x: { origin: number; length: number };
  readonly #y: { origin: number; length: number };
  /** Source offset to frame offset, about the center: flip, then rotation. */
  readonly #matrix: readonly [number, number, number, number];

  /** `content` is the rect of the displayed, cropped image. */
  constructor(crop: CropSettings, size: FrameSize, content: ScreenRect) {
    this.#size = size;
    this.#content = content;
    this.#x = span(crop.rect.left, crop.rect.width, size.width);
    this.#y = span(crop.rect.top, crop.rect.height, size.height);
    this.#matrix = cropMatrix(crop);
    this.unit = (content.width / this.#x.length) * Math.max(size.width, size.height);
  }

  toScreen(point: MaskPoint): ScreenPoint {
    const { width, height } = this.#size;
    const [a, b, c, d] = this.#matrix;
    const dx = (point[0] - 0.5) * width;
    const dy = (point[1] - 0.5) * height;
    const frameX = a * dx + c * dy + width / 2;
    const frameY = b * dx + d * dy + height / 2;
    return frameToScreen(
      this.#content,
      (frameX - this.#x.origin) / this.#x.length,
      (frameY - this.#y.origin) / this.#y.length,
    );
  }

  toSource(point: ScreenPoint): MaskPoint {
    const { width, height } = this.#size;
    const frame = screenToFrame(this.#content, point.x, point.y);
    const dx = frame.x * this.#x.length + this.#x.origin - width / 2;
    const dy = frame.y * this.#y.length + this.#y.origin - height / 2;
    // The matrix is orthogonal: its inverse is the transposed matrix.
    const [a, b, c, d] = this.#matrix;
    return [(a * dx + b * dy) / width + 0.5, (c * dx + d * dy) / height + 0.5];
  }

  /** A source point in long-edge units. */
  toLongEdge(point: MaskPoint): MaskPoint {
    const long = Math.max(this.#size.width, this.#size.height);
    return [(point[0] * this.#size.width) / long, (point[1] * this.#size.height) / long];
  }

  /** A screen move as a source move in long-edge units. */
  #offset(from: ScreenPoint, to: ScreenPoint): MaskPoint {
    const p = this.toLongEdge(this.toSource(from));
    const q = this.toLongEdge(this.toSource(to));
    return [q[0] - p[0], q[1] - p[1]];
  }

  /** The part of a screen move along a source direction (degrees), in long-edge units. */
  along(from: ScreenPoint, to: ScreenPoint, angle: number): number {
    const [dx, dy] = this.#offset(from, to);
    const rad = (angle * Math.PI) / 180;
    return dx * Math.cos(rad) + dy * Math.sin(rad);
  }

  /** The source direction from one screen point to another, in degrees (clockwise). */
  direction(from: ScreenPoint, to: ScreenPoint): number {
    const [dx, dy] = this.#offset(from, to);
    return (Math.atan2(dy, dx) * 180) / Math.PI;
  }

  /** The screen offset of `length` long edges in a source direction (degrees). */
  #vector(angle: number, length: number): ScreenPoint {
    const rad = (angle * Math.PI) / 180;
    const dx = Math.cos(rad) * length * this.unit;
    const dy = Math.sin(rad) * length * this.unit;
    const [a, b, c, d] = this.#matrix;
    return { x: a * dx + c * dy, y: b * dx + d * dy };
  }

  /** `origin` moved by `length` long edges, and then by `extra` pixels, in a source direction. */
  offsetPoint(origin: ScreenPoint, angle: number, length: number, extra = 0): ScreenPoint {
    const v = this.#vector(angle, length + extra / this.unit);
    return { x: origin.x + v.x, y: origin.y + v.y };
  }

  /** True when one flip mirrors the image, so that source angles turn the other way on the screen. */
  get mirrored(): boolean {
    const [a, b, c, d] = this.#matrix;
    return a * d - b * c < 0;
  }
}

/** The handles of a mask shape. `move` moves the whole shape. */
export type MaskHandle = 'start' | 'end' | 'move' | 'radiusX' | 'radiusY' | 'rotate';

export const MASK_HANDLES: Readonly<Record<GradientKind, readonly MaskHandle[]>> = {
  linear: ['start', 'move', 'end'],
  radial: ['move', 'radiusX', 'radiusY', 'rotate'],
};

function midpoint(a: ScreenPoint, b: ScreenPoint): ScreenPoint {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/** The screen position of a handle. The handle must be one of `MASK_HANDLES` of the kind. */
export function handlePosition(view: MaskView, shape: GradientShape, handle: MaskHandle): ScreenPoint {
  if (shape.kind === 'linear') {
    const start = view.toScreen(shape.start);
    const end = view.toScreen(shape.end);
    return handle === 'start' ? start : handle === 'end' ? end : midpoint(start, end);
  }
  const center = view.toScreen(shape.center);
  switch (handle) {
    case 'radiusX':
      return view.offsetPoint(center, shape.angle, shape.radius[0]);
    case 'radiusY':
      return view.offsetPoint(center, shape.angle + 90, shape.radius[1]);
    case 'rotate':
      return view.offsetPoint(center, shape.angle - 90, shape.radius[1], ROTATE_HANDLE_GAP);
    default:
      return center;
  }
}

/** Moves all points by one offset. The offset is limited, so the shape does not change at the range limits. */
function movePoints(points: readonly MaskPoint[], dx: number, dy: number): MaskPoint[] {
  const { min, max } = MASK_SHAPE_RANGES.position;
  const limit = (delta: number, axis: 0 | 1): number => {
    const values = points.map((point) => point[axis]);
    return clampTo({ min: min - Math.min(...values), max: max - Math.max(...values) }, delta);
  };
  const [mx, my] = [limit(dx, 0), limit(dy, 1)];
  return points.map((point) => [point[0] + mx, point[1] + my]);
}

function moveLinear(view: MaskView, shape: LinearShape, handle: MaskHandle, dx: number, dy: number): LinearShape | null {
  let { start, end } = shape;
  if (handle === 'start') {
    start = movePoints([start], dx, dy)[0] ?? start;
  } else if (handle === 'end') {
    end = movePoints([end], dx, dy)[0] ?? end;
  } else {
    const [s = start, e = end] = movePoints([start, end], dx, dy);
    return { ...shape, start: s, end: e };
  }
  const p = view.toLongEdge(start);
  const q = view.toLongEdge(end);
  return Math.hypot(q[0] - p[0], q[1] - p[1]) < MIN_LINEAR_LENGTH ? null : { ...shape, start, end };
}

function withRadius(shape: RadialShape, axis: 0 | 1, value: number): RadialShape {
  const radius = clampTo(MASK_SHAPE_RANGES.radius, value);
  return { ...shape, radius: axis === 0 ? [radius, shape.radius[1]] : [shape.radius[0], radius] };
}

/**
 * The shape after a drag of a handle from `from` to `to`. `shape` is the state
 * at pointer down. Null when the result has no direction (keep the last one).
 */
export function dragHandle(
  view: MaskView,
  shape: GradientShape,
  handle: MaskHandle,
  from: ScreenPoint,
  to: ScreenPoint,
): GradientShape | null {
  const p = view.toSource(from);
  const q = view.toSource(to);
  const [dx, dy] = [q[0] - p[0], q[1] - p[1]];
  if (shape.kind === 'linear') {
    return moveLinear(view, shape, handle, dx, dy);
  }
  switch (handle) {
    case 'radiusX':
      return withRadius(shape, 0, shape.radius[0] + view.along(from, to, shape.angle));
    case 'radiusY':
      return withRadius(shape, 1, shape.radius[1] + view.along(from, to, shape.angle + 90));
    case 'rotate': {
      const center = view.toScreen(shape.center);
      const turn = view.direction(center, to) - view.direction(center, from);
      return { ...shape, angle: wrapAngle(shape.angle + turn) };
    }
    default:
      return { ...shape, center: movePoints([shape.center], dx, dy)[0] ?? shape.center };
  }
}

/** The step of an arrow key: a part of the long edge, or (times 100) degrees. With Shift: large. */
export const MASK_KEY_STEP = 0.01;
export const MASK_KEY_STEP_LARGE = 0.1;

const DIRECTIONS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/**
 * The shape after an arrow key on a handle, or null when the key does nothing.
 * Points move in the direction of the key. For a radius and for the rotation,
 * right and up give more (the rotation goes clockwise on the screen).
 */
export function applyMaskKey(
  view: MaskView,
  shape: GradientShape,
  handle: MaskHandle,
  key: { readonly key: string; readonly shiftKey: boolean },
): GradientShape | null {
  const direction = DIRECTIONS[key.key];
  if (direction === undefined) {
    return null;
  }
  const step = key.shiftKey ? MASK_KEY_STEP_LARGE : MASK_KEY_STEP;
  const more = direction[0] - direction[1];
  if (shape.kind === 'radial') {
    switch (handle) {
      case 'radiusX':
        return withRadius(shape, 0, shape.radius[0] + more * step);
      case 'radiusY':
        return withRadius(shape, 1, shape.radius[1] + more * step);
      case 'rotate':
        return { ...shape, angle: wrapAngle(shape.angle + more * step * 100 * (view.mirrored ? -1 : 1)) };
      default:
        break;
    }
  }
  const from = handlePosition(view, shape, handle);
  const pixels = step * view.unit;
  return dragHandle(view, shape, handle, from, {
    x: from.x + direction[0] * pixels,
    y: from.y + direction[1] * pixels,
  });
}

/**
 * The shape of a draw gesture, or null when the drag is too short. Radial: the
 * ellipse is upright on the screen, also with a straightened photo. `circle`
 * (Shift) puts the edge of a circle at the pointer.
 */
export function drawnShape(
  view: MaskView,
  kind: GradientKind,
  from: ScreenPoint,
  to: ScreenPoint,
  circle: boolean,
): GradientShape | null {
  const dx = Math.abs(to.x - from.x);
  const dy = Math.abs(to.y - from.y);
  const distance = Math.hypot(dx, dy);
  if (!(distance >= MIN_DRAW_DISTANCE) || !(view.unit > 0)) {
    return null;
  }
  if (kind === 'linear') {
    return { kind, start: view.toSource(from), end: view.toSource(to), invert: false };
  }
  const least = Math.max(dx, dy) * MIN_DRAWN_RATIO;
  const radius: MaskPoint = circle
    ? [distance / view.unit, distance / view.unit]
    : [Math.max(dx, least) / view.unit, Math.max(dy, least) / view.unit];
  // An ellipse is equal after a half turn, so the angle can stay in -90..=90.
  const turn = view.direction(from, { x: from.x + 1, y: from.y });
  // `+ 0` removes a negative zero.
  const angle = turn - 180 * Math.round(turn / 180) + 0;
  return { kind, center: view.toSource(from), radius, angle, feather: DEFAULT_MASK_FEATHER, invert: false };
}

/** The line through `at`, perpendicular to `start -> end`, with `reach` pixels to each side. */
export function crossLine(
  start: ScreenPoint,
  end: ScreenPoint,
  at: ScreenPoint,
  reach: number,
): { x1: number; y1: number; x2: number; y2: number } {
  const length = Math.hypot(end.x - start.x, end.y - start.y);
  const scale = length > 0 ? reach / length : 0;
  const nx = -(end.y - start.y) * scale;
  const ny = (end.x - start.x) * scale;
  return { x1: at.x - nx, y1: at.y - ny, x2: at.x + nx, y2: at.y + ny };
}

/** `1 - smoothstep(t)`, with `t` limited to `0..=1`. */
function falloff(t: number): number {
  const x = Math.min(1, Math.max(0, t));
  return 1 - x * x * (3 - 2 * x);
}

/** A weight function of a position in long-edge units. */
type Weight = (x: number, y: number) => number;

/**
 * The weight of one shape, as `PlacedShape::weight` in the engine. `pixel` is
 * the size of one pixel in long-edge units: a hard edge gets a ramp of that
 * width.
 */
function shapeWeight(shape: GradientShape, toLongEdge: (point: MaskPoint) => MaskPoint, pixel: number): Weight {
  let weight: Weight;
  if (shape.kind === 'linear') {
    const start = toLongEdge(shape.start);
    const end = toLongEdge(shape.end);
    const [dx, dy] = [end[0] - start[0], end[1] - start[1]];
    const square = dx * dx + dy * dy;
    if (square === 0) {
      // Equal points select nothing, also with `invert`.
      return () => 0;
    }
    weight = (x, y) => falloff(((x - start[0]) * dx + (y - start[1]) * dy) / square);
  } else {
    const center = toLongEdge(shape.center);
    const rad = (shape.angle * Math.PI) / 180;
    const [cos, sin] = [Math.cos(rad), Math.sin(rad)];
    const [ix, iy] = [1 / shape.radius[0], 1 / shape.radius[1]];
    const feather = shape.feather / 100;
    weight = (x, y) => {
      const [dx, dy] = [x - center[0], y - center[1]];
      const nx = (cos * dx + sin * dy) * ix;
      const ny = (-sin * dx + cos * dy) * iy;
      // `Math.sqrt` is much faster than `Math.hypot`, and this runs per pixel.
      const r = Math.sqrt(nx * nx + ny * ny);
      const [gx, gy] = [nx * ix, ny * iy];
      const slope = Math.sqrt(gx * gx + gy * gy) / Math.max(r, 1e-12);
      const ramp = Math.max(feather, slope * pixel, 1e-6);
      return falloff((r - 1 + ramp) / ramp);
    };
  }
  return shape.invert ? (x, y) => 1 - weight(x, y) : weight;
}

/** The weight of a mask at a source point: the maximum of its shapes. */
export function maskWeight(shapes: readonly GradientShape[], size: FrameSize, point: MaskPoint, pixel = 0): number {
  const long = Math.max(size.width, size.height);
  const scale = (p: MaskPoint): MaskPoint => [(p[0] * size.width) / long, (p[1] * size.height) / long];
  const [x, y] = scale(point);
  return Math.max(0, ...shapes.map((shape) => shapeWeight(shape, scale, pixel)(x, y)));
}

/** The long side of the mask area image. The browser scales it, so a handle drag stays fast. */
export const AREA_LONG_SIDE = 320;
/** The opacity of the red tint at weight 1, as an alpha byte. */
export const AREA_ALPHA = 128;

/** The size of the mask area image for a displayed image rect. */
export function areaSize(content: ScreenRect): FrameSize {
  const scale = AREA_LONG_SIDE / Math.max(content.width, content.height, 1);
  return {
    width: Math.max(1, Math.round(content.width * scale)),
    height: Math.max(1, Math.round(content.height * scale)),
  };
}

/**
 * Writes the mask area into RGBA `pixels` of `size`, which cover `content`:
 * red, with the weight as the opacity.
 */
export function paintArea(
  pixels: Uint8ClampedArray,
  size: FrameSize,
  view: MaskView,
  content: ScreenRect,
  shapes: readonly GradientShape[],
): void {
  const at = (px: number, py: number): MaskPoint =>
    view.toLongEdge(
      view.toSource({
        x: content.x + (px / size.width) * content.width,
        y: content.y + (py / size.height) * content.height,
      }),
    );
  // The map is affine, so two steps give every position.
  const origin = at(0.5, 0.5);
  const right = at(1.5, 0.5);
  const down = at(0.5, 1.5);
  const [ax, ay] = [right[0] - origin[0], right[1] - origin[1]];
  const [bx, by] = [down[0] - origin[0], down[1] - origin[1]];
  const weights = shapes.map((shape) => shapeWeight(shape, (p) => view.toLongEdge(p), Math.hypot(ax, ay)));
  let i = 0;
  for (let py = 0; py < size.height; py++) {
    for (let px = 0; px < size.width; px++) {
      const x = origin[0] + px * ax + py * bx;
      const y = origin[1] + px * ay + py * by;
      let weight = 0;
      for (const shape of weights) {
        weight = Math.max(weight, shape(x, y));
      }
      pixels[i] = 255;
      pixels[i + 1] = 0;
      pixels[i + 2] = 0;
      pixels[i + 3] = weight * AREA_ALPHA;
      i += 4;
    }
  }
}
