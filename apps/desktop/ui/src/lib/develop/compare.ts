/**
 * The before and after view of the Develop module: the modes, the divider
 * position, and the "before" state.
 *
 * The before state is the default settings with the crop field of the
 * document (crop, straighten, flip), so that both images show the same
 * frame.
 */
import { cropFieldOf } from './history.svelte';
import type { DevelopDocument } from './settings';
import type { DevelopSettingsJson } from './transport';

/** `after`: the edited photo. `split` and `side` show before and after. */
export type CompareMode = 'after' | 'before' | 'split' | 'side';

/** The start position of the split divider, `0..1` of the image width. */
export const SPLIT_START = 0.5;

/** The divider steps of the arrow keys (with `Shift` or Page keys: large). */
export const SPLIT_STEP = 0.01;
export const SPLIT_LARGE_STEP = 0.1;

/** A key of a mode: it turns the mode on, or back to `after`. */
export function toggledMode(current: CompareMode, target: Exclude<CompareMode, 'after'>): CompareMode {
  return current === target ? 'after' : target;
}

/** The divider position in `0..1`. A value that is not finite gives the start position. */
export function clampSplit(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : SPLIT_START;
}

/**
 * The divider position after a key, or null when the key does not move the
 * divider.
 */
export function splitAfterKey(split: number, key: string, large: boolean): number | null {
  const step = large ? SPLIT_LARGE_STEP : SPLIT_STEP;
  switch (key) {
    case 'ArrowLeft':
    case 'ArrowDown':
      return clampSplit(split - step);
    case 'ArrowRight':
    case 'ArrowUp':
      return clampSplit(split + step);
    case 'PageDown':
      return clampSplit(split - SPLIT_LARGE_STEP);
    case 'PageUp':
      return clampSplit(split + SPLIT_LARGE_STEP);
    case 'Home':
      return 0;
    case 'End':
      return 1;
    default:
      return null;
  }
}

/**
 * The settings of the before image. Missing sections are defaults in the
 * shell. Only the crop field comes from `doc`, so the JSON of the result
 * changes only when the crop changes.
 */
export function beforeSettings(doc: DevelopDocument): DevelopSettingsJson {
  const crop = cropFieldOf(doc);
  return crop.present ? { version: doc.version, crop: crop.value } : { version: doc.version };
}
