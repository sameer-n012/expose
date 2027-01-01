/** Tests of the local masks in the develop store: the draw gesture, the history, the selection, and the tool modes. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HISTORY_MERGE_MS, sameStoredDocument } from '../develop/history.svelte';
import { MAX_MASKS, type LinearShape, type RadialShape } from '../develop/masks';
import type { DevelopDocument } from '../develop/settings';
import { DevelopStore, type DevelopApi } from './develop.svelte';
import { ToastStore } from './toasts.svelte';

const START: DevelopDocument = {
  version: 1,
  white_balance: { mode: 'as_shot', temperature: 5500, tint: 0 },
  tone: { exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 },
  masks: [],
};

function linear(end: number): LinearShape {
  return { kind: 'linear', start: [0.1, 0.2], end: [0.1, end], invert: false };
}
const RADIAL: RadialShape = {
  kind: 'radial',
  center: [0.3, 0.3],
  radius: [0.2, 0.1],
  angle: 0,
  feather: 50,
  invert: false,
};

/** A store whose fake catalog keeps the settings as the shell does (32-bit numbers, version 2 with masks). */
async function setup() {
  const stored = new Map<number, string>();
  const api = {
    getSettings: vi.fn(async (id: number): Promise<DevelopDocument> => {
      const text = stored.get(id);
      return text === undefined ? START : (JSON.parse(text) as DevelopDocument);
    }),
    setSettings: vi.fn(async (id: number, settings: DevelopDocument) => {
      const version = (settings.masks ?? []).length > 0 ? Math.max(2, settings.version) : settings.version;
      const text = JSON.stringify({ ...settings, version }, (_key, v: unknown) =>
        typeof v === 'number' ? Math.fround(v) : v,
      );
      stored.set(id, text);
      return JSON.parse(text) as DevelopDocument;
    }),
    openPreview: vi.fn(async (id: number) => ({
      session: id,
      width: 400,
      height: 300,
      asShot: { temperature: 5200, tint: 4 },
    })),
    closePreview: vi.fn(async (_session: number) => undefined),
    sampleWhiteBalance: vi.fn(),
    autoTone: vi.fn(async () => ({ exposure: 1, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 })),
  } satisfies DevelopApi;
  const clock = { time: 0 };
  const toasts = new ToastStore();
  const store = new DevelopStore({
    library: { focusIndex: null, photoAt: () => undefined, selectedIds: [] },
    modules: { active: 'develop' },
    toasts,
    api,
    now: () => clock.time,
  });
  await store.activate(1);
  const pause = (): void => {
    clock.time += HISTORY_MERGE_MS;
  };
  return { store, toasts, pause };
}

/** Draws a mask with one drag. */
function draw(store: DevelopStore, shape: LinearShape | RadialShape = linear(0.6)): void {
  store.startMaskTool(shape.kind);
  store.beginMaskDraw();
  store.drawMask(shape);
  store.finishMaskDraw();
}

const steps = (store: DevelopStore): readonly string[] => store.history?.steps ?? [];

describe('DevelopStore masks', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('draws a mask in one step, also when the pointer rests', async () => {
    const { store, pause } = await setup();
    expect(store.startMaskTool('linear')).toBe(true);
    store.beginMaskDraw();
    store.drawMask(linear(0.3));
    pause();
    store.drawMask(linear(0.5));
    pause();
    store.drawMask(linear(0.7));
    store.finishMaskDraw();
    expect(steps(store)).toEqual(['Linear gradient']);
    expect(store.maskTool).toBeNull();
    expect(store.selectedMask?.shapes).toEqual([linear(0.7)]);
    store.undo();
    expect(store.masks).toEqual([]);
    expect(store.settings?.version).toBe(1);
  });

  it('stays in the draw mode after a click without a drag', async () => {
    const { store } = await setup();
    store.startMaskTool('radial');
    store.beginMaskDraw();
    store.finishMaskDraw();
    expect(store.maskTool).toBe('radial');
    expect(steps(store)).toEqual([]);
  });

  it('Escape during the drag removes the mask and its step', async () => {
    const { store, pause } = await setup();
    store.startMaskTool('linear');
    store.beginMaskDraw();
    store.drawMask(linear(0.3));
    pause();
    store.drawMask(linear(0.5));
    store.cancelMaskTool();
    // The pointer still moves: nothing more happens.
    store.drawMask(linear(0.8));
    store.finishMaskDraw();
    expect(store.maskTool).toBeNull();
    expect(store.selectedMaskId).toBeNull();
    expect(steps(store)).toEqual([]);
    expect(store.settings).toEqual(START);
  });

  it('keeps an edit that arrives during the drag', async () => {
    const { store } = await setup();
    store.startMaskTool('linear');
    store.beginMaskDraw();
    store.drawMask(linear(0.3));
    await store.autoTone();
    store.drawMask(linear(0.5));
    store.finishMaskDraw();
    expect(store.settings?.tone.exposure).toBe(1);
    expect(store.masks).toHaveLength(1);
  });

  it('one handle drag and one slider move are one step each, with names', async () => {
    const { store, pause } = await setup();
    draw(store, RADIAL);
    store.beginMaskGesture();
    store.setMaskShape(1, { ...RADIAL, center: [0.4, 0.4] }, 'move');
    pause();
    store.setMaskShape(1, { ...RADIAL, center: [0.5, 0.5] }, 'move');
    store.endMaskGesture();
    // A second quick drag of the same handle is a new step.
    store.beginMaskGesture();
    store.setMaskShape(1, { ...RADIAL, center: [0.6, 0.5] }, 'move');
    store.endMaskGesture();
    store.setMaskAdjustment(1, 'exposure', 1.2);
    store.setMaskAdjustment(1, 'exposure', 1.5);
    store.setMaskFeather(1, 20);
    store.resetMaskFeather(1);
    store.resetMaskAdjustment(1, 'exposure');
    store.invertMask(1);
    store.setMaskEnabled(1, false);
    store.renameMask(1, 'Face');
    store.setMaskAdjustment(1, 'tint', 5);
    store.resetMaskAdjustments(1);
    store.deleteSelectedMask();
    expect(steps(store)).toEqual([
      'Radial gradient',
      'Move mask',
      'Move mask',
      'Mask exposure',
      'Mask feather',
      'Reset mask feather',
      'Reset mask exposure',
      'Invert mask',
      'Disable mask',
      'Rename mask',
      'Mask tint',
      'Reset mask adjustments',
      'Delete mask',
    ]);
    expect(store.settings?.version).toBe(2);
  });

  it('keeps the history after a save and a load', async () => {
    const { store } = await setup();
    draw(store);
    store.setMaskAdjustment(1, 'exposure', 0.35);
    const before = store.settings as DevelopDocument;
    await store.activate(2);
    await store.activate(1);
    expect(sameStoredDocument(before, store.settings as DevelopDocument)).toBe(true);
    expect(steps(store)).toEqual(['Linear gradient', 'Mask exposure']);
    store.undo();
    store.undo();
    expect(store.masks).toEqual([]);
    store.deleteMask(1);
    expect(store.history?.cursor).toBe(0);
  });

  it('drops the selection with its mask, and at a photo change', async () => {
    const { store } = await setup();
    draw(store);
    draw(store);
    expect(store.selectedMaskId).toBe(2);
    store.undo();
    expect(store.selectedMaskId).toBeNull();
    store.selectMask(1);
    store.redo();
    expect(store.selectedMaskId).toBe(1);
    store.historyJump(0);
    expect(store.selectedMaskId).toBeNull();
    store.selectMask(1);
    expect(store.selectedMaskId).toBeNull();
    store.redo();
    store.selectMask(1);
    expect(steps(store)).toHaveLength(2);
    store.resetAll();
    expect(store.selectedMaskId).toBeNull();
    store.undo();
    store.selectMask(1);
    await store.activate(2);
    // Photo 2 can have a mask with the same id.
    expect(store.selectedMaskId).toBeNull();
  });

  it('the mask tools and the other tools exclude each other', async () => {
    const { store } = await setup();
    draw(store);
    expect(store.maskOverlayVisible).toBe(true);

    store.enterCrop();
    expect(store.maskOverlayVisible).toBe(false);
    store.selectMask(1);
    expect(store.cropActive).toBe(false);
    expect(store.maskOverlayVisible).toBe(true);

    store.startWbPicker();
    expect(store.maskOverlayVisible).toBe(false);
    store.startMaskTool('linear');
    expect(store.wbPicking).toBe(false);
    expect(store.maskOverlayVisible).toBe(true);

    for (const mode of ['before', 'split', 'side'] as const) {
      store.startMaskTool('linear');
      store.setCompareMode(mode);
      expect(store.maskTool).toBeNull();
      store.selectedMaskId = 1;
      expect(store.maskOverlayVisible).toBe(false);
      store.selectMask(1);
      expect(store.compareMode).toBe('after');
    }

    store.startMaskTool('radial');
    store.enterCrop();
    expect(store.maskTool).toBeNull();
    store.startMaskTool('radial');
    store.startWbPicker();
    expect(store.maskTool).toBeNull();
  });

  it('toggles a draw mode and switches to the other one', async () => {
    const { store } = await setup();
    store.toggleMaskTool('linear');
    store.toggleMaskTool('radial');
    expect(store.maskTool).toBe('radial');
    store.toggleMaskTool('radial');
    expect(store.maskTool).toBeNull();
  });

  it('does not start a draw mode with a full list, and says why', async () => {
    const { store, toasts } = await setup();
    for (let i = 0; i < MAX_MASKS; i++) {
      draw(store);
    }
    expect(store.masks).toHaveLength(MAX_MASKS);
    expect(store.startMaskTool('linear')).toBe(false);
    expect(store.maskTool).toBeNull();
    expect(toasts.items.at(-1)?.message).toContain(String(MAX_MASKS));
    toasts.clear();
  });
});
