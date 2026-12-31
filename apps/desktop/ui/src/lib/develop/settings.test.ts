import { describe, expect, it } from 'vitest';
import {
  effectiveWhiteBalance,
  presetName,
  resetSharpenKey,
  resetSharpening,
  resetSlider,
  sharpeningOf,
  withAutoTone,
  withCustomValues,
  withSharpening,
  withSlider,
  withWhiteBalanceMode,
  type DevelopDocument,
} from './settings';

const OLD: DevelopDocument = {
  version: 1,
  white_balance: { mode: 'as_shot', temperature: 5500, tint: 0 },
  tone: { exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 },
  crop: { keep: 'me' },
};

describe('white balance', () => {
  const AS_SHOT = { temperature: 5210, tint: 7 };
  const withMode = (mode: DevelopDocument['white_balance']['mode']): DevelopDocument => ({
    ...OLD,
    white_balance: { mode, temperature: 4000, tint: -3 },
  });

  it('gives the effective values of each mode', () => {
    expect(effectiveWhiteBalance(withMode('as_shot'), AS_SHOT)).toEqual(AS_SHOT);
    expect(effectiveWhiteBalance(withMode('as_shot'), null)).toEqual({ temperature: 4000, tint: -3 });
    expect(effectiveWhiteBalance(withMode('custom'), AS_SHOT)).toEqual({ temperature: 4000, tint: -3 });
    expect(effectiveWhiteBalance(withMode({ preset: 'tungsten' }), AS_SHOT)).toEqual({ temperature: 2850, tint: 0 });
    expect(effectiveWhiteBalance(withMode({ preset: 'future' }), AS_SHOT)).toEqual({ temperature: 4000, tint: -3 });
  });

  it('copies both effective values when a slider moves outside custom', () => {
    expect(withSlider(withMode('as_shot'), 'tint', 20, AS_SHOT).white_balance).toEqual({ mode: 'custom', temperature: 5210, tint: 20 });
    expect(withSlider(withMode({ preset: 'shade' }), 'temperature', 7000, AS_SHOT).white_balance).toEqual({ mode: 'custom', temperature: 7000, tint: 0 });
    expect(withSlider(withMode('custom'), 'tint', 5, AS_SHOT).white_balance).toEqual({ mode: 'custom', temperature: 4000, tint: 5 });
  });

  it('copies the effective values when custom is selected, and only the mode for a preset', () => {
    expect(withWhiteBalanceMode(withMode('as_shot'), 'custom', AS_SHOT).white_balance).toEqual({ mode: 'custom', ...AS_SHOT });
    expect(withWhiteBalanceMode(withMode('custom'), 'flash', AS_SHOT).white_balance).toEqual({ mode: { preset: 'flash' }, temperature: 4000, tint: -3 });
  });

  it('keeps an unknown preset when other values change', () => {
    const doc = withMode({ preset: 'future' });
    expect(presetName(doc)).toBeNull();
    expect(withSlider(doc, 'exposure', 1, AS_SHOT).white_balance).toBe(doc.white_balance);
  });

  it('resets a white balance slider to the as-shot value', () => {
    expect(resetSlider(withMode('custom'), 'temperature', AS_SHOT).white_balance).toEqual({ mode: 'custom', temperature: 5210, tint: -3 });
    expect(resetSlider(withMode({ preset: 'fluorescent' }), 'tint', AS_SHOT).white_balance).toEqual({ mode: 'custom', temperature: 3800, tint: 7 });
    const asShot = withMode('as_shot');
    expect(resetSlider(asShot, 'tint', AS_SHOT)).toBe(asShot);
    const custom = withMode('custom');
    expect(resetSlider(custom, 'tint', null)).toBe(custom);
  });

  it('clamps sampled values and replaces only the tone values', () => {
    expect(withCustomValues(OLD, { temperature: 1000, tint: 500 }).white_balance).toEqual({ mode: 'custom', temperature: 2000, tint: 150 });
    const doc: DevelopDocument = { ...OLD, tone: { ...OLD.tone, vibrance: 3 } };
    const auto = { exposure: 1, contrast: 2, highlights: 3, shadows: 4, whites: 5, blacks: 6 };
    const next = withAutoTone(doc, auto);
    expect(next.tone).toEqual({ ...auto, vibrance: 3 });
    expect(next.white_balance).toBe(doc.white_balance);
    expect(next['crop']).toBe(doc['crop']);
  });
});

describe('sharpening settings', () => {
  it('reads the defaults when the field is missing', () => {
    expect(sharpeningOf(OLD)).toEqual({ amount: 0, radius: 1, detail: 25, masking: 0 });
  });

  it('fills missing values and keeps other fields', () => {
    const next = withSharpening({ ...OLD, sharpening: { amount: 10 } }, 'masking', 30);
    expect(next.sharpening).toEqual({ amount: 10, radius: 1, detail: 25, masking: 30 });
    expect(next.crop).toEqual({ keep: 'me' });
  });

  it('resets one value or all values', () => {
    const edited = withSharpening(withSharpening(OLD, 'amount', 90), 'radius', 2);
    expect(resetSharpenKey(edited, 'amount').sharpening).toEqual({ amount: 0, radius: 2, detail: 25, masking: 0 });
    expect(resetSharpening(edited).sharpening).toEqual({ amount: 0, radius: 1, detail: 25, masking: 0 });
  });

  it('returns the same document when there is nothing to reset', () => {
    expect(resetSharpening(OLD)).toBe(OLD);
    expect(resetSharpenKey(OLD, 'detail')).toBe(OLD);
  });
});
