/** The names of the history steps (and the control names that they share with the panels). */
import type { CurveChannel } from './curve';
import type { MaskHandle } from './maskGeometry';
import type { GradientKind, MaskAdjustmentKey } from './masks';
import type { PresetName, SharpenKey, SliderKey } from './settings';
import { RANGES, SHARPEN_RANGES } from './settings';

export const SLIDER_LABELS: Readonly<Record<SliderKey, string>> = {
  temperature: 'Temperature',
  tint: 'Tint',
  exposure: 'Exposure',
  contrast: 'Contrast',
  highlights: 'Highlights',
  shadows: 'Shadows',
  whites: 'Whites',
  blacks: 'Blacks',
};

export const PRESET_LABELS: Readonly<Record<PresetName, string>> = {
  daylight: 'Daylight',
  cloudy: 'Cloudy',
  shade: 'Shade',
  tungsten: 'Tungsten',
  fluorescent: 'Fluorescent',
  flash: 'Flash',
};

const CHANNEL_LABELS: Readonly<Record<CurveChannel, string>> = {
  master: 'Master',
  red: 'Red',
  green: 'Green',
  blue: 'Blue',
};

/** The number of decimals of a slider step (0.01 gives 2). */
function decimalsOf(step: number): number {
  return String(step).split('.')[1]?.length ?? 0;
}

export function sliderLabel(key: SliderKey, value: number): string {
  const range = key === 'temperature' || key === 'tint' || key === 'exposure' ? RANGES[key] : RANGES.tone;
  const text = value.toFixed(decimalsOf(range.step));
  // A value that shows as zero has no sign.
  const shown = Number(text) === 0 ? text.replace('-', '') : text;
  const sign = range.min < 0 && Number(shown) > 0 ? '+' : '';
  const unit = key === 'temperature' ? ' K' : '';
  return `${SLIDER_LABELS[key]} ${sign}${shown}${unit}`;
}

export function sharpenLabel(key: SharpenKey, value: number): string {
  return `Sharpening ${key} ${value.toFixed(decimalsOf(SHARPEN_RANGES[key].step))}`;
}

export function whiteBalanceLabel(mode: 'as_shot' | 'custom' | PresetName): string {
  const name = mode === 'as_shot' ? 'As shot' : mode === 'custom' ? 'Custom' : PRESET_LABELS[mode];
  return `White balance: ${name}`;
}

export function curveLabel(channel: CurveChannel): string {
  return `Tone curve: ${CHANNEL_LABELS[channel]}`;
}

/** The step that adds a mask (and the name of its button and draw mode). */
export const GRADIENT_LABELS: Readonly<Record<GradientKind, string>> = {
  linear: 'Linear gradient',
  radial: 'Radial gradient',
};

/** The step of a drag or of the arrow keys on a mask handle. */
export const MASK_HANDLE_LABELS: Readonly<Record<MaskHandle, string>> = {
  start: 'Move mask',
  end: 'Move mask',
  move: 'Move mask',
  radiusX: 'Resize mask',
  radiusY: 'Resize mask',
  rotate: 'Rotate mask',
};

export function maskAdjustmentLabel(key: MaskAdjustmentKey): string {
  return `Mask ${key}`;
}

export function resetCurveLabel(channel: CurveChannel): string {
  return `Reset tone curve: ${CHANNEL_LABELS[channel]}`;
}
