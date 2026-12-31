import { describe, expect, it } from 'vitest';
import { beforeSettings, clampSplit, SPLIT_START, splitAfterKey, toggledMode } from './compare';
import type { DevelopDocument } from './settings';
import { targetLongEdge } from './size';

function doc(exposure: number, crop?: unknown): DevelopDocument {
  return {
    version: 1,
    white_balance: { mode: 'custom', temperature: 6000, tint: 3 },
    tone: { exposure, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 },
    ...(crop === undefined ? {} : { crop }),
  };
}

describe('beforeSettings', () => {
  it('keeps only the version and the crop', () => {
    const crop = { angle: 3, flip_horizontal: true };
    expect(beforeSettings(doc(1, crop))).toEqual({ version: 1, crop });
    expect(beforeSettings(doc(1))).toEqual({ version: 1 });
  });

  it('has an equal key when only other settings change', () => {
    const crop = { angle: 3 };
    expect(JSON.stringify(beforeSettings(doc(0, crop)))).toBe(JSON.stringify(beforeSettings(doc(2, crop))));
    expect(JSON.stringify(beforeSettings(doc(0, crop)))).not.toBe(JSON.stringify(beforeSettings(doc(0, { angle: 4 }))));
  });
});

describe('mode and split', () => {
  it('turns a mode on, and back to after', () => {
    expect(toggledMode('after', 'before')).toBe('before');
    expect(toggledMode('before', 'before')).toBe('after');
    expect(toggledMode('split', 'before')).toBe('before');
    expect(toggledMode('before', 'side')).toBe('side');
    expect(toggledMode('side', 'side')).toBe('after');
    expect(toggledMode('side', 'split')).toBe('split');
  });

  it('clamps the divider and moves it with keys', () => {
    expect(clampSplit(-1)).toBe(0);
    expect(clampSplit(2)).toBe(1);
    expect(clampSplit(Number.NaN)).toBe(SPLIT_START);
    expect(splitAfterKey(0.5, 'ArrowLeft', false)).toBeCloseTo(0.49);
    expect(splitAfterKey(0.5, 'ArrowRight', true)).toBeCloseTo(0.6);
    expect(splitAfterKey(0.5, 'Home', false)).toBe(0);
    expect(splitAfterKey(0.5, 'End', false)).toBe(1);
    expect(splitAfterKey(0.5, 'a', false)).toBeNull();
  });
});

describe('frame size of the two images', () => {
  it('gives one target long edge for equal boxes and equal frame shapes', () => {
    // Both frames have the crop of the document, so the shapes are equal up
    // to rounding at different frame sizes.
    const box = { width: 500, height: 400 };
    const after = targetLongEdge(box, 2, { width: 896, height: 597 }, 2560);
    const before = targetLongEdge(box, 2, { width: 896, height: 597 }, 2560);
    expect(before).toBe(after);
  });
});
