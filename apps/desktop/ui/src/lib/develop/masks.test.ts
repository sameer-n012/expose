import { describe, expect, it } from 'vitest';
import { beforeSettings } from './compare';
import {
  addMask,
  adjustmentsOf,
  deleteMask,
  editableShape,
  gradientsOf,
  invertMask,
  masksOf,
  MAX_MASK_NAME_CHARS,
  MAX_MASKS,
  nextMaskId,
  renameMask,
  resetMaskAdjustments,
  setMaskAdjustment,
  setMaskEnabled,
  setMaskFeather,
  setMaskShape,
  wrapAngle,
  type GradientShape,
  type LinearShape,
  type Mask,
  type RadialShape,
} from './masks';
import { isAtDefaults, resetEverything } from './resetAll';
import type { DevelopDocument } from './settings';

const LINEAR: LinearShape = { kind: 'linear', start: [0.5, 0], end: [0.5, 0.5], invert: false };
const RADIAL: RadialShape = {
  kind: 'radial',
  center: [0.5, 0.5],
  radius: [0.25, 0.25],
  angle: 0,
  feather: 50,
  invert: false,
};

function doc(extra: Partial<DevelopDocument> = {}): DevelopDocument {
  return {
    version: 1,
    white_balance: { mode: 'as_shot', temperature: 5500, tint: 0 },
    tone: { exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 },
    ...extra,
  };
}

/** A document with one mask for each shape (ids from 1). */
function withShapes(...shapes: GradientShape[]): DevelopDocument {
  return shapes.reduce((current, shape) => addMask(current, shape).doc, doc());
}

const maskAt = (document: DevelopDocument, index = 0): Mask => masksOf(document)[index] as Mask;

describe('mask list', () => {
  it('reads a document without the field as empty', () => {
    expect(masksOf(doc())).toEqual([]);
  });

  it('adds masks with a visible start value, the version 2, and the next id', () => {
    const first = addMask(doc(), LINEAR);
    expect(first.id).toBe(1);
    expect(first.doc.version).toBe(2);
    expect(maskAt(first.doc)).toEqual({
      id: 1,
      name: 'Mask 1',
      enabled: true,
      shapes: [LINEAR],
      adjustments: { exposure: -1, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0, temperature: 0, tint: 0 },
    });
    const second = addMask(first.doc, RADIAL);
    expect(maskAt(second.doc, 1)).toMatchObject({ id: 2, name: 'Mask 2', adjustments: { exposure: 1 } });
  });

  it('keeps a higher version, and keeps version 2 after the last delete', () => {
    expect(addMask(doc({ version: 7 }), LINEAR).doc.version).toBe(7);
    const empty = deleteMask(withShapes(LINEAR), 1);
    expect(empty).toMatchObject({ version: 2, masks: [] });
  });

  it('finds a free id after the largest possible id', () => {
    const base = maskAt(withShapes(LINEAR));
    expect(nextMaskId(doc({ masks: [{ ...base, id: 9 }, { ...base, id: 3 }] }))).toBe(10);
    expect(nextMaskId(doc({ masks: [{ ...base, id: 2 ** 32 - 1 }, { ...base, id: 1 }] }))).toBe(2);
  });

  it('refuses more than the maximum, and a shape that is not finite', () => {
    const full = withShapes(...Array.from({ length: MAX_MASKS }, () => LINEAR));
    expect(addMask(full, LINEAR)).toEqual({ doc: full, id: null });
    expect(addMask(doc(), { ...LINEAR, start: [Number.NaN, 0] }).id).toBeNull();
  });
});

describe('mask edits', () => {
  it('give the same document for an unknown id', () => {
    const document = withShapes(LINEAR);
    expect(deleteMask(document, 5)).toBe(document);
    expect(setMaskEnabled(document, 5, false)).toBe(document);
    expect(setMaskShape(document, 5, RADIAL)).toBe(document);
  });

  it('rename: trims, cuts by characters, and ignores an empty name', () => {
    const document = withShapes(LINEAR);
    expect(maskAt(renameMask(document, 1, '  Sky ')).name).toBe('Sky');
    expect(renameMask(document, 1, '   ')).toBe(document);
    const long = maskAt(renameMask(document, 1, '🌄'.repeat(MAX_MASK_NAME_CHARS + 5))).name;
    expect([...long]).toHaveLength(MAX_MASK_NAME_CHARS);
  });

  it('limit the values to their ranges', () => {
    const document = withShapes(LINEAR, RADIAL);
    expect(maskAt(setMaskShape(document, 1, { ...LINEAR, start: [-9, 9] })).shapes[0]).toMatchObject({ start: [-1, 2] });
    const radial = setMaskShape(document, 2, { ...RADIAL, radius: [0, 9], angle: 190, feather: 200 });
    expect(maskAt(radial, 1).shapes[0]).toMatchObject({ radius: [0.001, 2], angle: -170, feather: 100 });
    expect(adjustmentsOf(maskAt(setMaskAdjustment(document, 1, 'exposure', 9))).exposure).toBe(5);
    expect(adjustmentsOf(maskAt(setMaskAdjustment(document, 1, 'tint', -900))).tint).toBe(-100);
    expect(setMaskAdjustment(document, 1, 'tint', Number.NaN)).toBe(document);
  });

  it('wrap angles into -180..180', () => {
    for (const [angle, wrapped] of [
      [0, 0],
      [200, -160],
      [-200, 160],
      [720, 0],
    ] as const) {
      expect(wrapAngle(angle)).toBeCloseTo(wrapped);
    }
  });

  it('invert, feather, and reset change only their values', () => {
    const document = withShapes(LINEAR, RADIAL);
    expect(maskAt(invertMask(document, 1)).shapes[0]).toEqual({ ...LINEAR, invert: true });
    expect(maskAt(setMaskFeather(document, 2, 80), 1).shapes[0]).toEqual({ ...RADIAL, feather: 80 });
    expect(setMaskFeather(document, 1, 80)).toBe(document);
    const reset = maskAt(resetMaskAdjustments(document, 1));
    expect(Object.values(adjustmentsOf(reset)).every((value) => value === 0)).toBe(true);
    expect(reset.shapes).toEqual([LINEAR]);
  });
});

describe('data of a later version', () => {
  const brush = { kind: 'brush', strokes: [{ points: [[0.1, 0.2]], size: 3 }] };
  const base = maskAt(withShapes(LINEAR));

  it('keeps an unknown shape, other shapes, and unknown fields', () => {
    const masks: Mask[] = [
      { ...base, id: 1, shapes: [brush], note: 'x' },
      { ...base, id: 2, shapes: [LINEAR, brush] },
    ];
    let document = doc({ version: 3, masks });
    document = setMaskAdjustment(document, 1, 'contrast', 20);
    document = renameMask(document, 1, 'Face');
    document = invertMask(document, 2);
    expect(document.version).toBe(3);
    expect(maskAt(document)).toMatchObject({ name: 'Face', note: 'x', shapes: [brush], adjustments: { contrast: 20 } });
    expect(maskAt(document, 1).shapes).toEqual([{ ...LINEAR, invert: true }, brush]);
  });

  it('has no editable shape and no area for an unknown kind', () => {
    const unknown: Mask = { ...base, shapes: [brush] };
    const document = doc({ masks: [unknown] });
    expect(editableShape(unknown)).toBeNull();
    expect(setMaskShape(document, 1, LINEAR)).toBe(document);
    expect(invertMask(document, 1)).toBe(document);
    expect(gradientsOf(unknown)).toBeNull();
    expect(gradientsOf({ ...base, shapes: [LINEAR, brush] })).toBeNull();
    expect(gradientsOf({ ...base, shapes: [LINEAR, RADIAL] })).toHaveLength(2);
    expect(gradientsOf({ ...base, shapes: [] })).toBeNull();
  });
});

describe('the whole document', () => {
  it('"Reset all" removes the masks', () => {
    const document = withShapes(LINEAR);
    expect(isAtDefaults(document)).toBe(false);
    const reset = resetEverything(document);
    expect(reset.masks).toEqual([]);
    expect(isAtDefaults(reset)).toBe(true);
    expect(isAtDefaults(doc({ version: 2, masks: [] }))).toBe(true);
    // An old document without the field does not get it.
    expect('masks' in resetEverything(doc({ sharpening: { amount: 3 } }))).toBe(false);
  });

  it('the before state has no masks', () => {
    expect(beforeSettings(withShapes(LINEAR))).toEqual({ version: 2 });
  });
});
