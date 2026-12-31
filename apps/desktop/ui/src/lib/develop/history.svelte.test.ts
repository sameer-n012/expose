import { describe, expect, it } from 'vitest';
import {
  DevelopHistories,
  DevelopHistory,
  HISTORY_MERGE_MS,
  HISTORY_PHOTO_LIMIT,
  HISTORY_STEP_LIMIT,
  sameStoredDocument,
} from './history.svelte';
import { curveLabel, resetCurveLabel, sharpenLabel, sliderLabel, whiteBalanceLabel } from './historyLabels';
import type { DevelopDocument } from './settings';

function doc(exposure = 0, extra: Record<string, unknown> = {}): DevelopDocument {
  return {
    version: 1,
    white_balance: { mode: 'as_shot', temperature: 5500, tint: 0 },
    tone: { exposure, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 },
    ...extra,
  };
}

function setup() {
  const clock = { time: 0 };
  return { clock, history: new DevelopHistory(doc(), () => clock.time) };
}

const labels = (history: DevelopHistory) => history.steps.map((step) => step.label);
const exposures = (history: DevelopHistory) => history.steps.map((step) => step.document.tone.exposure);

describe('DevelopHistory', () => {
  it('merges edits with the same key inside the merge time, measured from the last edit', () => {
    const { clock, history } = setup();
    history.record(doc(1), 'a', 'k');
    clock.time += HISTORY_MERGE_MS - 1;
    history.record(doc(2), 'b', 'k');
    clock.time += HISTORY_MERGE_MS - 1;
    history.record(doc(3), 'c', 'k');
    expect(labels(history)).toEqual(['c']);
    clock.time += HISTORY_MERGE_MS;
    history.record(doc(4), 'd', 'k');
    expect(labels(history)).toEqual(['c', 'd']);
  });

  it('does not merge another key or a null key', () => {
    const { history } = setup();
    history.record(doc(1), 'a', 'k');
    history.record(doc(2), 'b', 'other');
    history.record(doc(3), 'c', null);
    history.record(doc(4), 'd', null);
    expect(labels(history)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('removes a step when a merge goes back to the document before it', () => {
    const { history } = setup();
    history.record(doc(1), 'a', 'k');
    history.record(doc(0), 'b', 'k');
    expect(history.steps).toHaveLength(0);
    expect(history.cursor).toBe(0);
    history.record(doc(2), 'c', 'k');
    expect(labels(history)).toEqual(['c']);
  });

  it('records no step for no change', () => {
    const { history } = setup();
    history.record(doc(0), 'a', null);
    expect(history.steps).toHaveLength(0);
  });

  it('undoes, redoes, and jumps, and each ends the merge', () => {
    const { history } = setup();
    history.record(doc(1), 'a', 'k');
    history.record(doc(2), 'b', null);
    expect(history.undo()?.tone.exposure).toBe(1);
    expect(history.redo()?.tone.exposure).toBe(2);
    expect(history.redo()).toBeNull();
    expect(history.jump(0)?.tone.exposure).toBe(0);
    expect(history.undo()).toBeNull();
    expect(history.jump(5)).toBeNull();
    expect(history.jump(-1)).toBeNull();
    history.jump(1);
    history.record(doc(3), 'c', 'k');
    expect(labels(history)).toEqual(['a', 'c']);
  });

  it('removes the redo steps with a new edit', () => {
    const { history } = setup();
    history.record(doc(1), 'a', null);
    history.record(doc(2), 'b', null);
    history.undo();
    expect(history.canRedo).toBe(true);
    history.record(doc(3), 'c', null);
    expect(exposures(history)).toEqual([1, 3]);
    expect(history.canRedo).toBe(false);
  });

  it('keeps the newest steps and makes the oldest one the start', () => {
    const { history } = setup();
    for (let i = 1; i <= HISTORY_STEP_LIMIT + 2; i++) {
      history.record(doc(i), `${i}`, null);
    }
    expect(history.steps).toHaveLength(HISTORY_STEP_LIMIT);
    expect(history.cursor).toBe(HISTORY_STEP_LIMIT);
    expect(history.jump(0)?.tone.exposure).toBe(2);
  });

  it('takes a cancelled crop out of the steps after the mark', () => {
    const { history } = setup();
    history.record(doc(1, { crop: 'old' }), 'before', null);
    const mark = history.mark();
    history.record(doc(1, { crop: 'new' }), 'only crop', null);
    history.record(doc(2, { crop: 'new' }), 'tone', null);
    history.replaceCrop(mark, { present: true, value: 'old' });
    expect(labels(history)).toEqual(['before', 'tone']);
    expect(history.cursor).toBe(2);
    expect(history.current['crop']).toBe('old');
  });
});

describe('sameStoredDocument', () => {
  it('ignores 32-bit rounding and key order', () => {
    const loaded = { tone: doc(Math.fround(0.35)).tone, white_balance: doc().white_balance, version: 1 };
    expect(sameStoredDocument(doc(0.35), loaded)).toBe(true);
    expect(sameStoredDocument(doc(0.36), loaded)).toBe(false);
  });
});

describe('DevelopHistories', () => {
  it('keeps the history for equal settings and starts a new one for other settings', () => {
    const histories = new DevelopHistories(() => 0);
    histories.open(1, doc()).record(doc(0.35), 'a', null);
    expect(histories.open(1, doc(Math.fround(0.35))).steps).toHaveLength(1);
    expect(histories.open(1, doc(2)).steps).toHaveLength(0);
  });

  it('removes the least recently used photo above the limit', () => {
    const histories = new DevelopHistories(() => 0);
    for (let id = 0; id < HISTORY_PHOTO_LIMIT; id++) {
      histories.open(id, doc()).record(doc(1), 'a', null);
    }
    histories.open(0, doc(1)); // photo 0 is now the newest
    histories.open(HISTORY_PHOTO_LIMIT, doc());
    expect(histories.open(0, doc(1)).steps).toHaveLength(1);
    expect(histories.open(1, doc(1)).steps).toHaveLength(0);
  });
});

describe('history labels', () => {
  it('formats slider values', () => {
    expect(sliderLabel('exposure', 0.35)).toBe('Exposure +0.35');
    expect(sliderLabel('exposure', -1)).toBe('Exposure -1.00');
    expect(sliderLabel('exposure', -0.001)).toBe('Exposure 0.00');
    expect(sliderLabel('tint', 10)).toBe('Tint +10');
    expect(sliderLabel('contrast', 0)).toBe('Contrast 0');
    expect(sliderLabel('temperature', 5600)).toBe('Temperature 5600 K');
  });

  it('formats the other names', () => {
    expect(sharpenLabel('amount', 40)).toBe('Sharpening amount 40');
    expect(sharpenLabel('radius', 1.5)).toBe('Sharpening radius 1.5');
    expect(whiteBalanceLabel('as_shot')).toBe('White balance: As shot');
    expect(whiteBalanceLabel('daylight')).toBe('White balance: Daylight');
    expect(whiteBalanceLabel('custom')).toBe('White balance: Custom');
    expect(curveLabel('red')).toBe('Tone curve: Red');
    expect(resetCurveLabel('master')).toBe('Reset tone curve: Master');
  });
});
