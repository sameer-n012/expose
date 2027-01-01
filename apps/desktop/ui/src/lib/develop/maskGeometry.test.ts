import { describe, expect, it } from 'vitest';
import { CROP_DEFAULTS, type CropSettings, type FrameSize } from './crop';
import type { ScreenRect } from './cropView';
import {
  applyMaskKey,
  AREA_ALPHA,
  AREA_LONG_SIDE,
  areaSize,
  croppedSize,
  crossLine,
  dragHandle,
  drawnShape,
  handlePosition,
  maskWeight,
  MaskView,
  paintArea,
  ROTATE_HANDLE_GAP,
} from './maskGeometry';
import type { LinearShape, MaskPoint, RadialShape } from './masks';

const SIZE: FrameSize = { width: 600, height: 400 };
const CONTENT: ScreenRect = { x: 0, y: 0, width: 300, height: 200 };

const LINEAR: LinearShape = { kind: 'linear', start: [0.5, 0.25], end: [0.5, 0.75], invert: false };
const RADIAL: RadialShape = {
  kind: 'radial',
  center: [0.5, 0.5],
  radius: [0.25, 0.1],
  angle: 0,
  feather: 50,
  invert: false,
};

function crop(over: Partial<CropSettings> = {}): CropSettings {
  return { ...CROP_DEFAULTS, ...over };
}

/** The view of a crop, displayed at half of the source resolution. */
function viewOf(over: Partial<CropSettings> = {}, size = SIZE): { view: MaskView; content: ScreenRect } {
  const settings = crop(over);
  const out = croppedSize(settings, size);
  const content = { x: 20, y: 10, width: out.width / 2, height: out.height / 2 };
  return { view: new MaskView(settings, size, content), content };
}

/** The five steps of the module documentation of `geometry.rs`, for an output position in source pixels. */
function reference(settings: CropSettings, { width, height }: FrameSize, ox: number, oy: number): MaskPoint {
  const px = Math.round(settings.rect.left * width) + ox - width / 2;
  const py = Math.round(settings.rect.top * height) + oy - height / 2;
  const rad = (settings.angle * Math.PI) / 180;
  const x = Math.cos(rad) * px + Math.sin(rad) * py + width / 2;
  const y = -Math.sin(rad) * px + Math.cos(rad) * py + height / 2;
  return [
    (settings.flip_horizontal ? width - x : x) / width,
    (settings.flip_vertical ? height - y : y) / height,
  ];
}

function expectPoint(actual: MaskPoint, expected: MaskPoint): void {
  expect(actual[0]).toBeCloseTo(expected[0], 6);
  expect(actual[1]).toBeCloseTo(expected[1], 6);
}

describe('MaskView', () => {
  it('gives the hand values of the engine test', () => {
    // `source_position_matches_hand_value` in geometry.rs: 4 x 2, 30 degrees, pixel (0, 0).
    const size = { width: 4, height: 2 };
    const content = { x: 0, y: 0, width: 4, height: 2 };
    const plain = new MaskView(crop({ angle: 30 }), size, content).toSource({ x: 0.5, y: 0.5 });
    expectPoint(plain, [0.4509619 / 4, 1.3169873 / 2]);
    const flipped = new MaskView(crop({ angle: 30, flip_horizontal: true }), size, content);
    expectPoint(flipped.toSource({ x: 0.5, y: 0.5 }), [(4 - 0.4509619) / 4, 1.3169873 / 2]);
  });

  const rect = { left: 0.2, top: 0.3, width: 0.5, height: 0.4 };
  const cases: Record<string, Partial<CropSettings>> = {
    identity: {},
    'horizontal flip': { flip_horizontal: true },
    'vertical flip': { flip_vertical: true },
    crop: { rect },
    straighten: { angle: 12 },
    'all together': { rect, angle: -17, flip_horizontal: true, flip_vertical: true },
  };
  for (const size of [SIZE, { width: 400, height: 600 }]) {
    for (const [name, over] of Object.entries(cases)) {
      it(`maps ${size.width} x ${size.height} with ${name} like the engine, and back`, () => {
        const { view, content } = viewOf(over, size);
        for (const [x, y] of [
          [0, 0],
          [37, 12],
          [-15, 90],
        ] as const) {
          const screen = { x: content.x + x, y: content.y + y };
          const source = view.toSource(screen);
          expectPoint(source, reference(crop(over), size, x * 2, y * 2));
          const back = view.toScreen(source);
          expect(back.x).toBeCloseTo(screen.x, 6);
          expect(back.y).toBeCloseTo(screen.y, 6);
        }
        // Half resolution: one long edge is 300 pixels, with each crop.
        expect(view.unit).toBeCloseTo(300);
      });
    }
  }

  it('rounds the cropped size as the engine, with at least one pixel', () => {
    expect(croppedSize(crop({ rect: { left: 0, top: 0, width: 0.3341, height: 0 } }), SIZE)).toEqual({
      width: 200,
      height: 1,
    });
  });
});

describe('handles', () => {
  it('places the handles of both kinds', () => {
    const { view } = viewOf();
    expect(handlePosition(view, LINEAR, 'move')).toEqual({ x: 170, y: 110 });
    const at = (handle: 'move' | 'radiusX' | 'radiusY' | 'rotate') => {
      const { x, y } = handlePosition(view, RADIAL, handle);
      return [Math.round(x), Math.round(y)];
    };
    expect(at('move')).toEqual([170, 110]);
    expect(at('radiusX')).toEqual([170 + 75, 110]);
    expect(at('radiusY')).toEqual([170, 110 + 30]);
    expect(at('rotate')).toEqual([170, 110 - 30 - ROTATE_HANDLE_GAP]);
  });

  for (const over of [{}, { flip_horizontal: true }, { angle: 20, flip_vertical: true }]) {
    it(`keeps each handle under the pointer with ${JSON.stringify(over)}`, () => {
      const { view } = viewOf(over);
      const turned: RadialShape = { ...RADIAL, angle: 35 };
      for (const [shape, handle] of [
        [LINEAR, 'start'],
        [LINEAR, 'end'],
        [LINEAR, 'move'],
        [turned, 'move'],
        [turned, 'radiusX'],
        [turned, 'radiusY'],
      ] as const) {
        const from = handlePosition(view, shape, handle);
        // Radius handles move along their axis only, so drag along it.
        const center = handlePosition(view, shape, 'move');
        const along = handle === 'radiusX' || handle === 'radiusY';
        const to = along
          ? { x: from.x + (from.x - center.x) * 0.5, y: from.y + (from.y - center.y) * 0.5 }
          : { x: from.x + 11, y: from.y - 7 };
        const next = dragHandle(view, shape, handle, from, to);
        expect(next).not.toBeNull();
        const after = handlePosition(view, next ?? shape, handle);
        expect(after.x).toBeCloseTo(to.x, 6);
        expect(after.y).toBeCloseTo(to.y, 6);
      }
    });

    it(`turns the rotation handle with the pointer with ${JSON.stringify(over)}`, () => {
      const { view } = viewOf(over);
      const center = handlePosition(view, RADIAL, 'move');
      const from = handlePosition(view, RADIAL, 'rotate');
      // A quarter turn clockwise on the screen.
      const to = { x: center.x - (from.y - center.y), y: center.y + (from.x - center.x) };
      const next = dragHandle(view, RADIAL, 'rotate', from, to) as RadialShape;
      const after = handlePosition(view, next, 'rotate');
      expect(after.x).toBeCloseTo(to.x, 6);
      expect(after.y).toBeCloseTo(to.y, 6);
      // The right arrow key also turns clockwise on the screen.
      const keyed = applyMaskKey(view, RADIAL, 'rotate', { key: 'ArrowRight', shiftKey: true }) as RadialShape;
      const moved = handlePosition(view, keyed, 'rotate');
      const cross = (from.x - center.x) * (moved.y - center.y) - (from.y - center.y) * (moved.x - center.x);
      expect(cross).toBeGreaterThan(0);
      expect(Math.abs(keyed.angle)).toBeCloseTo(10);
    });
  }

  it('does not change the direction of a gradient at the position limits', () => {
    const { view } = viewOf();
    const next = dragHandle(view, LINEAR, 'move', { x: 0, y: 0 }, { x: 5000, y: 5000 }) as LinearShape;
    expectPoint(next.start, [2, 1.5]);
    expectPoint(next.end, [2, 2]);
  });

  it('gives no shape when the two points come together', () => {
    const { view } = viewOf();
    const from = handlePosition(view, LINEAR, 'start');
    expect(dragHandle(view, LINEAR, 'start', from, handlePosition(view, LINEAR, 'end'))).toBeNull();
  });

  it('moves points with the arrow keys in the screen direction', () => {
    const { view } = viewOf({ flip_horizontal: true });
    const small = applyMaskKey(view, LINEAR, 'start', { key: 'ArrowRight', shiftKey: false }) as LinearShape;
    expect(view.toScreen(small.start).x).toBeCloseTo(view.toScreen(LINEAR.start).x + 3);
    const large = applyMaskKey(view, LINEAR, 'start', { key: 'ArrowUp', shiftKey: true }) as LinearShape;
    expect(view.toScreen(large.start).y).toBeCloseTo(view.toScreen(LINEAR.start).y - 30);
    expect(large.end).toEqual(LINEAR.end);
    const wide = applyMaskKey(view, RADIAL, 'radiusX', { key: 'ArrowUp', shiftKey: false }) as RadialShape;
    expect(wide.radius[0]).toBeCloseTo(0.26);
    expect(applyMaskKey(view, LINEAR, 'start', { key: 'Enter', shiftKey: false })).toBeNull();
  });
});

describe('drawnShape', () => {
  it('ignores a click', () => {
    const { view } = viewOf();
    expect(drawnShape(view, 'linear', { x: 50, y: 50 }, { x: 52, y: 52 }, false)).toBeNull();
  });

  it('makes a linear gradient from the start to the end of the drag', () => {
    const { view } = viewOf();
    const shape = drawnShape(view, 'linear', { x: 20, y: 10 }, { x: 320, y: 110 }, false) as LinearShape;
    expectPoint(shape.start, [0, 0]);
    expectPoint(shape.end, [1, 0.5]);
  });

  it('makes an ellipse that is upright on the screen, and a circle with Shift', () => {
    const { view } = viewOf({ angle: 20, flip_horizontal: true });
    const from = { x: 100, y: 80 };
    const shape = drawnShape(view, 'radial', from, { x: 160, y: 110 }, false) as RadialShape;
    expect(shape.radius[0]).toBeCloseTo(0.2);
    expect(shape.radius[1]).toBeCloseTo(0.1);
    const axis = handlePosition(view, shape, 'radiusX');
    expect(Math.abs(axis.x - from.x)).toBeCloseTo(60);
    expect(axis.y).toBeCloseTo(from.y);
    const circle = drawnShape(view, 'radial', from, { x: 130, y: 120 }, true) as RadialShape;
    expect(circle.radius[0]).toBeCloseTo(50 / 300);
    expect(circle.radius[1]).toBe(circle.radius[0]);
  });

  it('does not make a flat ellipse from a straight drag', () => {
    const { view } = viewOf();
    const shape = drawnShape(view, 'radial', { x: 100, y: 80 }, { x: 160, y: 80 }, false) as RadialShape;
    expect(shape.radius[1]).toBeCloseTo(0.02);
  });
});

describe('crossLine', () => {
  it('is perpendicular to the direction on the screen', () => {
    const start = { x: 10, y: 10 };
    const end = { x: 40, y: 50 };
    const { x1, y1, x2, y2 } = crossLine(start, end, start, 100);
    expect((x2 - x1) * (end.x - start.x) + (y2 - y1) * (end.y - start.y)).toBeCloseTo(0);
    expect(Math.hypot(x2 - x1, y2 - y1)).toBeCloseTo(200);
    expect((x1 + x2) / 2).toBeCloseTo(start.x);
  });
});

describe('maskWeight', () => {
  const at = (shape: LinearShape | RadialShape, x: number, y: number, pixel?: number) =>
    maskWeight([shape], SIZE, [x, y], pixel);

  it('falls from the start to the end of a linear gradient', () => {
    expect(at(LINEAR, 0.1, 0)).toBe(1);
    expect(at(LINEAR, 0.9, 0.25)).toBe(1);
    // t = 1/4: 1 - t^2 (3 - 2t) = 0.84375.
    expect(at(LINEAR, 0.5, 0.375)).toBeCloseTo(0.84375);
    expect(at(LINEAR, 0.5, 0.5)).toBeCloseTo(0.5);
    expect(at(LINEAR, 0.5, 0.75)).toBe(0);
    expect(at({ ...LINEAR, invert: true }, 0.5, 0.375)).toBeCloseTo(0.15625);
  });

  it('has equal weights on a line that is perpendicular in pixels', () => {
    const diagonal: LinearShape = { ...LINEAR, start: [0, 0], end: [1, 1] };
    // The direction is (600, 400), so (-400, 600) pixels is perpendicular to it.
    const k = 0.2;
    expect(at(diagonal, 0.5 - (400 * k) / 600, 0.5 + (600 * k) / 400)).toBeCloseTo(0.5);
    // A line that is perpendicular in the 0..1 space only.
    expect(at(diagonal, 0.5 - k, 0.5 + k)).not.toBeCloseTo(0.5, 2);
  });

  it('selects nothing with equal points, also inverted', () => {
    const point: LinearShape = { ...LINEAR, end: LINEAR.start };
    expect(at(point, 0, 0)).toBe(0);
    expect(at({ ...point, invert: true }, 0, 0)).toBe(0);
  });

  it('falls to 0 at the edge of the ellipse', () => {
    expect(at(RADIAL, 0.5, 0.5)).toBe(1);
    // r = 0.5 (the falloff starts), 0.75 (the middle), and 1 (the edge).
    expect(at(RADIAL, 0.625, 0.5)).toBe(1);
    expect(at(RADIAL, 0.6875, 0.5)).toBeCloseTo(0.5);
    expect(at(RADIAL, 0.75, 0.5)).toBeCloseTo(0);
    // Radii are parts of the long edge: 0.1 * 600 = 60 pixels = 0.15 of the height.
    expect(at(RADIAL, 0.5, 0.5 + 0.15 * 0.75)).toBeCloseTo(0.5);
    expect(at({ ...RADIAL, invert: true }, 0.6875, 0.5)).toBeCloseTo(0.5);
    expect(at({ ...RADIAL, invert: true }, 0, 0)).toBe(1);
  });

  it('turns the ellipse clockwise', () => {
    const turned: RadialShape = { ...RADIAL, angle: 45 };
    // 90 pixels to the bottom right is on the long axis, to the top right on the short one.
    const d = 90 / Math.SQRT2;
    expect(at(turned, 0.5 + d / 600, 0.5 + d / 400)).toBeGreaterThan(0.5);
    expect(at(turned, 0.5 + d / 600, 0.5 - d / 400)).toBe(0);
  });

  it('has a hard edge without feather, one pixel wide', () => {
    const hard: RadialShape = { ...RADIAL, feather: 0 };
    expect(at(hard, 0.749, 0.5)).toBe(1);
    expect(at(hard, 0.751, 0.5)).toBe(0);
    expect(at(hard, 0.75 - 0.5 / 600, 0.5, 1 / 600)).toBeCloseTo(0.5);
  });

  it('takes the maximum of the shapes', () => {
    expect(maskWeight([LINEAR, RADIAL], SIZE, [0.5, 0])).toBe(1);
    expect(maskWeight([LINEAR, RADIAL], SIZE, [0.5, 0.5])).toBe(1);
  });
});

describe('paintArea', () => {
  it('limits the image size', () => {
    expect(areaSize({ x: 0, y: 0, width: 1500, height: 1000 })).toEqual({
      width: AREA_LONG_SIDE,
      height: Math.round((AREA_LONG_SIDE * 2) / 3),
    });
  });

  it('paints red with the weight of each pixel center, through the crop geometry', () => {
    const { view, content } = viewOf({ angle: 10, flip_vertical: true, rect: { left: 0.2, top: 0.2, width: 0.6, height: 0.6 } });
    const size = { width: 30, height: 20 };
    const pixels = new Uint8ClampedArray(size.width * size.height * 4);
    paintArea(pixels, size, view, content, [LINEAR, RADIAL]);
    for (const [x, y] of [
      [0, 0],
      [29, 3],
      [14, 11],
      [7, 19],
    ] as const) {
      const source = view.toSource({
        x: content.x + ((x + 0.5) / size.width) * content.width,
        y: content.y + ((y + 0.5) / size.height) * content.height,
      });
      const index = (y * size.width + x) * 4;
      expect([...pixels.slice(index, index + 3)]).toEqual([255, 0, 0]);
      const expected = maskWeight([LINEAR, RADIAL], SIZE, source) * AREA_ALPHA;
      expect(Math.abs((pixels[index + 3] ?? -1) - expected)).toBeLessThanOrEqual(1);
    }
  });

  it('gives half of the opacity in the middle of a gradient', () => {
    const view = new MaskView(crop(), SIZE, CONTENT);
    const pixels = new Uint8ClampedArray(4);
    paintArea(pixels, { width: 1, height: 1 }, view, CONTENT, [LINEAR]);
    expect(pixels[3]).toBe(AREA_ALPHA / 2);
  });
});
