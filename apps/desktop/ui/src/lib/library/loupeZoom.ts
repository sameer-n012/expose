/**
 * Math of the 1:1 view of the loupe. No DOM use.
 *
 * In 1:1, one pixel of the develop result is one device pixel. Thus all sizes
 * and offsets here are in device pixels, except where a name says CSS.
 * A "center" is the point of the result (`0..=1` on each axis) that the view
 * puts in the middle of the stage. An axis is "pannable" if the result is
 * larger than the stage on it; on other axes the photo is centered.
 */
import type { RegionRequest } from '../develop/transport';

/** The margin of a requested region, on each side, as a part of the stage size. */
export const REGION_MARGIN = 0.25;
/** The largest side of a requested region in pixels. */
export const MAX_REGION_SIDE = 8000;
/** A pointer movement of more than this (CSS pixels) is a drag, not a click. */
export const DRAG_THRESHOLD = 4;

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Rect extends Point, Size {}

export const MIDDLE: Point = { x: 0.5, y: 0.5 };

/** A clicked point of the photo (`u`) that stays under the pointer (`pointer`). */
export interface Anchor {
  readonly u: Point;
  /** The pointer position in the stage, in device pixels. */
  readonly pointer: Point;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/** The stage size in device pixels. */
export function deviceSize(css: Size, dpr: number): Size {
  return { width: Math.round(css.width * dpr), height: Math.round(css.height * dpr) };
}

function clampAxis(center: number, stage: number, output: number): number {
  if (output <= stage) {
    return center;
  }
  const half = stage / 2 / output;
  return clamp(center, half, 1 - half);
}

/**
 * Limits the center so that no empty space shows on a pannable axis. The value
 * of an axis that is not pannable does not change (it is kept for the next
 * photo).
 */
export function clampCenter(center: Point, stage: Size, output: Size): Point {
  return {
    x: clampAxis(center.x, stage.width, output.width),
    y: clampAxis(center.y, stage.height, output.height),
  };
}

function offsetAxis(center: number, stage: number, output: number): number {
  if (output <= stage) {
    return Math.round((stage - output) / 2);
  }
  return clamp(Math.round(stage / 2 - center * output), stage - output, 0);
}

/** The position of the top left of the result in the stage, in whole device pixels. */
export function imageOffset(center: Point, stage: Size, output: Size): Point {
  return {
    x: offsetAxis(center.x, stage.width, output.width),
    y: offsetAxis(center.y, stage.height, output.height),
  };
}

/** The center after the image moves by `delta` device pixels. */
export function panCenter(center: Point, delta: Point, stage: Size, output: Size): Point {
  const start = clampCenter(center, stage, output);
  return clampCenter(
    {
      x: output.width > stage.width ? start.x - delta.x / output.width : start.x,
      y: output.height > stage.height ? start.y - delta.y / output.height : start.y,
    },
    stage,
    output,
  );
}

/** The center that puts the anchor point under its pointer position, as far as the edges allow. */
export function anchorCenter(anchor: Anchor, stage: Size, output: Size): Point {
  return clampCenter(
    {
      x: anchor.u.x + (stage.width / 2 - anchor.pointer.x) / output.width,
      y: anchor.u.y + (stage.height / 2 - anchor.pointer.y) / output.height,
    },
    stage,
    output,
  );
}

/** The size of a region request: the stage plus the margin on each side. */
export function requestSize(stage: Size): Size {
  const side = (length: number): number =>
    clamp(Math.ceil(length * (1 + 2 * REGION_MARGIN)), 1, MAX_REGION_SIDE);
  return { width: side(stage.width), height: side(stage.height) };
}

function axisCovered(start: number, length: number, offset: number, stage: number, output: number): boolean {
  const visibleStart = Math.max(0, -offset);
  const visibleEnd = Math.min(output, stage - offset);
  const spare = (stage * REGION_MARGIN) / 2;
  const before = start <= 0 || start <= visibleStart - spare;
  const after = start + length >= output || start + length >= visibleEnd + spare;
  return before && after;
}

/**
 * True if the region covers the visible part of the stage with at least half of
 * the margin left on each side, or reaches the edge of the result there.
 */
export function isCovered(region: Rect, offset: Point, stage: Size, output: Size): boolean {
  return (
    axisCovered(region.x, region.width, offset.x, stage.width, output.width) &&
    axisCovered(region.y, region.height, offset.y, stage.height, output.height)
  );
}

/** The request for the center. */
export function regionRequest(center: Point, stage: Size): RegionRequest {
  const size = requestSize(stage);
  return {
    centerX: clamp(center.x, 0, 1),
    centerY: clamp(center.y, 0, 1),
    width: size.width,
    height: size.height,
  };
}

/** The point of the result (`0..=1`) at a stage position, or null beside the photo. */
export function photoPointAt(position: Point, offset: Point, output: Size): Point | null {
  const x = (position.x - offset.x) / output.width;
  const y = (position.y - offset.y) / output.height;
  return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null;
}

/**
 * The CSS translation that puts the region on whole device pixels. `origin` is
 * the CSS position of the stage in the window, which can be between two device
 * pixels.
 */
export function regionPosition(region: Point, offset: Point, origin: Point, dpr: number): Point {
  const axis = (at: number, start: number): number => (Math.round(start * dpr + at) - start * dpr) / dpr;
  return { x: axis(offset.x + region.x, origin.x), y: axis(offset.y + region.y, origin.y) };
}

/**
 * The CSS transform (origin at the top left of the stage) that moves the fit
 * frame `fit` (CSS pixels) to the place of the full-resolution result.
 */
export function enlargeTransform(fit: Rect, offset: Point, output: Size, dpr: number): string {
  if (!(fit.width > 0 && fit.height > 0)) {
    return 'none';
  }
  const sx = output.width / dpr / fit.width;
  const sy = output.height / dpr / fit.height;
  const tx = offset.x / dpr - fit.x * sx;
  const ty = offset.y / dpr - fit.y * sy;
  return `matrix(${sx}, 0, 0, ${sy}, ${tx}, ${ty})`;
}
