import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cropOf } from '../develop/crop';
import { HISTORY_MERGE_MS } from '../develop/history.svelte';
import type { DevelopDocument } from '../develop/settings';
import { DevelopStore, SAVE_DELAY_MS, type DevelopApi } from './develop.svelte';
import { ToastStore } from './toasts.svelte';

function doc(extra: Record<string, unknown> = {}): DevelopDocument {
  return {
    version: 1,
    white_balance: { mode: 'as_shot', temperature: 5500, tint: 0 },
    tone: { exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 },
    // The shell always sends all sections.
    tone_curve: Object.fromEntries(
      ['master', 'red', 'green', 'blue'].map((channel) => [channel, [{ x: 0, y: 0 }, { x: 1, y: 1 }]]),
    ),
    sharpening: { amount: 0, radius: 1, detail: 25, masking: 0 },
    ...extra,
  };
}

const AUTO = { exposure: 1, contrast: 2, highlights: 3, shadows: 4, whites: 5, blacks: 6 };

/** A store with a fake catalog that keeps the saved settings like the shell (32-bit numbers). */
async function setup() {
  const stored = new Map<number, string>();
  const api = {
    getSettings: vi.fn(async (id: number): Promise<DevelopDocument> => {
      const text = stored.get(id);
      return text === undefined ? doc() : (JSON.parse(text) as DevelopDocument);
    }),
    setSettings: vi.fn(async (id: number, settings: DevelopDocument) => {
      stored.set(id, JSON.stringify(settings, (_key, v: unknown) => (typeof v === 'number' ? Math.fround(v) : v)));
      return settings;
    }),
    openPreview: vi.fn(async (id: number) => ({ session: id * 10, width: 400, height: 300, asShot: { temperature: 5200, tint: 4 } })),
    closePreview: vi.fn(async (_s: number) => undefined),
    sampleWhiteBalance: vi.fn(async () => ({ temperature: 6000, tint: 5, clamped: false })),
    autoTone: vi.fn(async () => AUTO),
  } satisfies DevelopApi;
  const clock = { time: 0 };
  const store = new DevelopStore({
    library: { focusIndex: null, photoAt: () => undefined, selectedIds: [] },
    modules: { active: 'develop' },
    toasts: new ToastStore(),
    api,
    now: () => clock.time,
  });
  await store.activate(1);
  /** Ends the merge time of the last edit. */
  const pause = () => {
    clock.time += HISTORY_MERGE_MS;
  };
  return { store, api, stored, pause };
}

const steps = (store: DevelopStore) => store.history?.steps ?? [];

describe('DevelopStore history', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('gives one named step for each type of edit', async () => {
    const { store, pause } = await setup();
    const ramp = [
      { x: 0, y: 0 },
      { x: 0.5, y: 0.7 },
      { x: 1, y: 1 },
    ];
    const edits: [string, () => unknown][] = [
      ['Exposure +0.35', () => store.setSlider('exposure', 0.35)],
      ['Temperature 5600 K', () => store.setSlider('temperature', 5600)],
      ['Reset Temperature', () => store.resetSlider('temperature')],
      ['White balance: Daylight', () => store.setWhiteBalanceMode('daylight')],
      ['White balance: As shot', () => store.setWhiteBalanceMode('as_shot')],
      ['White balance: Custom', () => store.setWhiteBalanceMode('custom')],
      [
        'White balance: picked',
        () => {
          store.startWbPicker();
          return store.pickWhiteBalance(0.5, 0.5);
        },
      ],
      ['Auto tone', () => store.autoTone()],
      ['Reset Exposure', () => store.resetSlider('exposure')],
      ['Tone curve: Red', () => store.setCurve('red', ramp)],
      ['Reset tone curve: Red', () => store.resetCurve('red')],
      ['Sharpening amount 40', () => store.setSharpening('amount', 40)],
      ['Reset sharpening amount', () => store.resetSharpenKey('amount')],
      ['Sharpening detail 60', () => store.setSharpening('detail', 60)],
      ['Reset sharpening', () => store.resetSharpening()],
      ['Reset Basic', () => store.resetBasic()],
      ['Crop', () => store.flipCrop('horizontal')],
      ['Reset all', () => store.resetAll()],
    ];
    for (const [label, edit] of edits) {
      const before = steps(store).length;
      await edit();
      pause();
      expect(steps(store).slice(before)).toEqual([label]);
    }
  });

  it('makes one step from a drag', async () => {
    const { store } = await setup();
    for (const value of [0.1, 0.2, 0.3]) {
      store.setSlider('exposure', value);
    }
    expect(steps(store)).toEqual(['Exposure +0.30']);
  });

  it('saves after undo, redo, and jump, and makes no step', async () => {
    const { store, api, pause } = await setup();
    store.setSlider('exposure', 1);
    pause();
    store.setSlider('contrast', 10);
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS + 1);
    api.setSettings.mockClear();

    store.undo();
    expect(store.settings?.tone.contrast).toBe(0);
    expect(store.canRedo).toBe(true);
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS + 1);
    expect(api.setSettings.mock.lastCall?.[1].tone.contrast).toBe(0);

    store.redo();
    expect(store.settings?.tone.contrast).toBe(10);
    store.historyJump(0);
    expect(store.settings?.tone.exposure).toBe(0);
    expect(store.canUndo).toBe(false);
    await store.flush();
    expect(api.setSettings.mock.lastCall?.[1].tone.exposure).toBe(0);
    expect(steps(store)).toHaveLength(2);
  });

  it('does nothing without loaded settings', async () => {
    const { store } = await setup();
    await store.activate(null);
    store.undo();
    store.redo();
    store.historyJump(0);
    expect(store.history).toBeNull();
    expect([store.canUndo, store.canRedo]).toEqual([false, false]);
  });

  it('keeps the history over a photo change and a module change', async () => {
    const { store } = await setup();
    store.setSlider('exposure', 0.35);
    await store.activate(2);
    expect(steps(store)).toEqual([]);
    await store.activate(null);
    await store.activate(1);
    expect(steps(store)).toEqual(['Exposure +0.35']);
    store.undo();
    expect(store.settings?.tone.exposure).toBe(0);
  });

  it('does not merge over a photo change', async () => {
    const { store } = await setup();
    store.setSlider('exposure', 1);
    await store.activate(2);
    await store.activate(1);
    store.setSlider('exposure', 2);
    expect(steps(store)).toHaveLength(2);
  });

  it('starts a new history after an external change', async () => {
    const { store, stored } = await setup();
    store.setSlider('exposure', 1);
    await store.activate(2);
    stored.set(1, JSON.stringify(doc({ tone: { ...doc().tone, exposure: -1 } })));
    await store.activate(1);
    expect(steps(store)).toEqual([]);
  });

  it('makes a new step from an automatic tone answer after an undo', async () => {
    const { store, api } = await setup();
    store.setSlider('contrast', 10);
    let answer: (values: typeof AUTO) => void = () => undefined;
    api.autoTone.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const request = store.autoTone();
    store.undo();
    answer(AUTO);
    await request;
    expect(steps(store)).toEqual(['Auto tone']);
    expect(store.canRedo).toBe(false);
  });

  describe('crop tool', () => {
    it('makes one step from all changes of a session, independent of time', async () => {
      const { store, pause } = await setup();
      store.enterCrop();
      store.setCropAngle(5);
      pause();
      store.flipCrop('horizontal');
      expect(steps(store)).toEqual([]);
      expect(store.canUndo).toBe(true);
      store.commitCrop();
      expect(steps(store)).toEqual(['Crop']);
    });

    it('makes no step without a change', async () => {
      const { store } = await setup();
      store.enterCrop();
      store.flipCrop('horizontal');
      store.flipCrop('horizontal');
      store.commitCrop();
      expect(steps(store)).toEqual([]);
    });

    it('cancel restores the document and leaves no step', async () => {
      const { store } = await setup();
      store.enterCrop();
      store.setCropAngle(5);
      store.cancelCrop();
      expect(store.settings).toEqual(doc());
      expect(steps(store)).toEqual([]);
    });

    it('cancel keeps the other edits and their steps, without the crop change', async () => {
      const { store, pause } = await setup();
      store.enterCrop();
      store.setCropAngle(5);
      store.setSlider('exposure', 1);
      pause();
      store.flipCrop('vertical');
      store.setSlider('contrast', 10);
      store.cancelCrop();
      expect(steps(store)).toEqual(['Exposure +1.00', 'Contrast +10']);
      expect(store.settings).toMatchObject({ tone: { exposure: 1, contrast: 10 } });
      expect('crop' in (store.settings ?? {})).toBe(false);
      store.undo();
      expect('crop' in (store.settings ?? {})).toBe(false);
      expect(store.settings?.tone.exposure).toBe(1);
    });

    it('keeps reset all as its own step, and cancel takes the crop change out of it', async () => {
      const { store } = await setup();
      store.setSlider('exposure', 1);
      store.flipCrop('horizontal');
      store.enterCrop();
      store.setCropAngle(5);
      store.resetAll();
      expect(steps(store)).toEqual(['Exposure +1.00', 'Crop', 'Reset all']);
      store.cancelCrop();
      expect(steps(store)).toEqual(['Exposure +1.00', 'Crop', 'Reset all']);
      expect(store.settings?.tone.exposure).toBe(0);
      expect(cropOf(store.settings as DevelopDocument)).toMatchObject({ flip_horizontal: true, angle: 0 });
      store.undo();
      expect(store.settings?.tone.exposure).toBe(1);
      expect(cropOf(store.settings as DevelopDocument).flip_horizontal).toBe(true);
    });

    it('removes a reset all step that only changed the crop when the tool is cancelled', async () => {
      const { store } = await setup();
      store.flipCrop('horizontal');
      store.enterCrop();
      store.resetAll();
      store.cancelCrop();
      expect(steps(store)).toEqual(['Crop']);
      expect(cropOf(store.settings as DevelopDocument).flip_horizontal).toBe(true);
    });

    it('undo ends the tool, keeps the crop as a step, and then undoes it', async () => {
      const { store } = await setup();
      store.enterCrop();
      store.setCropAngle(5);
      store.undo();
      expect(store.cropActive).toBe(false);
      expect(steps(store)).toEqual(['Crop']);
      expect(store.history?.cursor).toBe(0);
      store.redo();
      expect(cropOf(store.settings as DevelopDocument).angle).toBe(5);
    });

    it('records the crop when the photo changes', async () => {
      const { store } = await setup();
      store.enterCrop();
      store.setCropAngle(5);
      await store.activate(2);
      await store.activate(1);
      expect(steps(store)).toEqual(['Crop']);
    });
  });

  it('ends the neutral picker on undo', async () => {
    const { store } = await setup();
    store.startWbPicker();
    store.undo();
    expect(store.wbPicking).toBe(false);
  });
});
