import { describe, expect, it } from 'vitest';
import {
  anchorCenter,
  clampCenter,
  deviceSize,
  enlargeTransform,
  imageOffset,
  isCovered,
  MAX_REGION_SIDE,
  panCenter,
  photoPointAt,
  regionPosition,
  regionRequest,
  requestSize,
  type Size,
} from './loupeZoom';

const large: Size = { width: 6000, height: 4000 };
const small: Size = { width: 300, height: 200 };
/** Wider than the stage, lower than it. */
const mixed: Size = { width: 6000, height: 200 };
const css: Size = { width: 800, height: 600 };

describe.each([1, 2, 1.5])('at pixel ratio %s', (dpr) => {
  const stage = deviceSize(css, dpr);

  it('has a stage in device pixels', () => {
    expect(stage).toEqual({ width: 800 * dpr, height: 600 * dpr });
  });

  it('keeps the clicked point under the pointer', () => {
    const anchor = { u: { x: 0.4, y: 0.6 }, pointer: { x: 100 * dpr, y: 500 * dpr } };
    const offset = imageOffset(anchorCenter(anchor, stage, large), stage, large);
    expect(Math.abs(offset.x + 0.4 * large.width - anchor.pointer.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(offset.y + 0.6 * large.height - anchor.pointer.y)).toBeLessThanOrEqual(1);
  });

  it('shows no empty space at the edges of a large photo', () => {
    expect(imageOffset({ x: 0, y: 0 }, stage, large)).toEqual({ x: 0, y: 0 });
    expect(imageOffset({ x: 1, y: 1 }, stage, large)).toEqual({
      x: stage.width - large.width,
      y: stage.height - large.height,
    });
  });

  it('centers a small photo and does not pan it', () => {
    const offset = { x: (stage.width - 300) / 2, y: (stage.height - 200) / 2 };
    expect(imageOffset({ x: 0, y: 1 }, stage, small)).toEqual(offset);
    const center = { x: 0.2, y: 0.8 };
    expect(panCenter(center, { x: 500, y: -500 }, stage, small)).toEqual(center);
  });

  it('pans a mixed photo on the large axis only', () => {
    const next = panCenter({ x: 0.5, y: 0.5 }, { x: -600, y: -600 }, stage, mixed);
    expect(next.x).toBeCloseTo(0.6);
    expect(next.y).toBe(0.5);
    expect(imageOffset(next, stage, mixed).y).toBe((stage.height - 200) / 2);
  });
});

describe('clamping', () => {
  const stage = { width: 800, height: 600 };

  it('limits the center to half a stage from the edges', () => {
    expect(clampCenter({ x: 0, y: 1 }, stage, large)).toEqual({ x: 400 / 6000, y: 1 - 300 / 4000 });
  });

  it('pans from the limited center, without a dead zone', () => {
    const next = panCenter({ x: 0, y: 0.5 }, { x: -60, y: 0 }, stage, large);
    expect(next.x).toBeCloseTo(400 / 6000 + 0.01);
  });
});

describe('region requests', () => {
  const stage = { width: 800, height: 600 };

  it('adds the margin on each side and limits the size', () => {
    expect(requestSize(stage)).toEqual({ width: 1200, height: 900 });
    expect(requestSize({ width: 9000, height: 1 })).toEqual({ width: MAX_REGION_SIDE, height: 2 });
    expect(regionRequest({ x: -1, y: 2 }, stage)).toEqual({ centerX: 0, centerY: 1, width: 1200, height: 900 });
  });

  it('accepts a region while half of the margin is left', () => {
    const region = { x: 1000, y: 1000, width: 1200, height: 900 };
    // Visible part starts at 1200, 1150: the margins are 200 and 150.
    expect(isCovered(region, { x: -1200, y: -1150 }, stage, large)).toBe(true);
    expect(isCovered(region, { x: -1100, y: -1150 }, stage, large)).toBe(true);
    expect(isCovered(region, { x: -1099, y: -1150 }, stage, large)).toBe(false);
    expect(isCovered(region, { x: -1301, y: -1150 }, stage, large)).toBe(false);
    expect(isCovered(region, { x: -1200, y: -1226 }, stage, large)).toBe(false);
  });

  it('accepts a region that reaches the edges of the result', () => {
    expect(isCovered({ x: 0, y: 0, width: 1000, height: 750 }, { x: 0, y: 0 }, stage, large)).toBe(true);
    expect(isCovered({ x: 0, y: 0, width: 300, height: 200 }, { x: 250, y: 200 }, stage, small)).toBe(true);
    expect(isCovered({ x: 5000, y: 3250, width: 1000, height: 750 }, { x: -5200, y: -3400 }, stage, large)).toBe(true);
  });
});

describe('placement', () => {
  it('gives no point beside the photo', () => {
    expect(photoPointAt({ x: 250, y: 200 }, { x: 250, y: 200 }, small)).toEqual({ x: 0, y: 0 });
    expect(photoPointAt({ x: 249, y: 200 }, { x: 250, y: 200 }, small)).toBeNull();
  });

  it.each([1, 1.5, 2])('puts the region on whole device pixels at pixel ratio %s', (dpr) => {
    const origin = { x: 10.3, y: 7 };
    const at = regionPosition({ x: 1001, y: 3 }, { x: -1100, y: -2 }, origin, dpr);
    const device = (origin.x + at.x) * dpr;
    expect(device).toBeCloseTo(Math.round(device), 6);
    expect(Math.abs(at.x * dpr - -99)).toBeLessThanOrEqual(0.5);
  });

  it('moves the fit frame to the place of the result', () => {
    const fit = { x: 0, y: 33.5, width: 800, height: 533 };
    expect(enlargeTransform(fit, { x: -100, y: -200 }, { width: 6400, height: 4264 }, 2)).toBe(
      'matrix(4, 0, 0, 4, -50, -234)',
    );
  });
});
