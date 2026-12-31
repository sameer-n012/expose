/** The white balance, neutral picker, and automatic tone parts of the develop store. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoToneValues, DevelopDocument } from '../develop/settings';
import type { WhiteBalanceSample } from '../develop/transport';
import { DevelopStore, SAVE_DELAY_MS, type DevelopApi } from './develop.svelte';
import { ToastStore } from './toasts.svelte';

const AS_SHOT = { temperature: 5200, tint: 4 };
const AUTO: AutoToneValues = { exposure: 0.8, contrast: 12, highlights: -30, shadows: 25, whites: 8, blacks: -6 };
const SAMPLE: WhiteBalanceSample = { temperature: 4300, tint: -7, clamped: false };

const DOC: DevelopDocument = {
  version: 1,
  white_balance: { mode: 'as_shot', temperature: 5500, tint: 0 },
  tone: { exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 },
};

/** A promise that the test settles. */
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function setup() {
  const api = {
    getSettings: vi.fn(async (_id: number) => DOC),
    setSettings: vi.fn(async (_id: number, s: DevelopDocument) => s),
    openPreview: vi.fn(async (id: number) => ({ session: id * 10, width: 4, height: 3, asShot: AS_SHOT })),
    closePreview: vi.fn(async (_s: number) => undefined),
    sampleWhiteBalance: vi.fn<DevelopApi['sampleWhiteBalance']>(async () => SAMPLE),
    autoTone: vi.fn<DevelopApi['autoTone']>(async () => AUTO),
  } satisfies DevelopApi;
  const toasts = new ToastStore();
  const store = new DevelopStore({
    library: { focusIndex: null, photoAt: () => undefined, selectedIds: [] },
    modules: { active: 'develop' },
    toasts,
    api,
  });
  await store.activate(1);
  return { api, store, toasts };
}

const messages = (toasts: ToastStore) => toasts.items.map((t) => [t.kind, t.message]);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('effective white balance', () => {
  it('follows the mode', async () => {
    const { store } = await setup();
    expect(store.whiteBalance).toEqual(AS_SHOT);
    store.setWhiteBalanceMode('cloudy');
    expect(store.whiteBalance).toEqual({ temperature: 6500, tint: 0 });
    store.setSlider('tint', 9);
    expect(store.settings?.white_balance).toEqual({ mode: 'custom', temperature: 6500, tint: 9 });
    store.resetSlider('temperature');
    expect(store.whiteBalance).toEqual({ temperature: 5200, tint: 9 });
  });
});

describe('neutral picker', () => {
  it('needs a session, and excludes the crop tool', async () => {
    const { store } = await setup();
    store.enterCrop();
    store.setCropRect({ left: 0.1, top: 0.1, width: 0.5, height: 0.5 });
    const crop = store.settings?.['crop'];
    store.toggleWbPicker();
    expect([store.wbPicking, store.cropActive]).toEqual([true, false]);
    expect(store.settings?.['crop']).toEqual(crop);
    store.enterCrop();
    expect([store.wbPicking, store.cropActive]).toEqual([false, true]);
    await store.activate(null);
    expect(store.startWbPicker()).toBe(false);
  });

  it('applies a pick in one edit and ends', async () => {
    const { store, api, toasts } = await setup();
    store.startWbPicker();
    await store.pickWhiteBalance(0.25, 0.75);
    expect(api.sampleWhiteBalance).toHaveBeenCalledWith(10, DOC, 0.25, 0.75);
    expect(store.settings?.white_balance).toEqual({ mode: 'custom', temperature: 4300, tint: -7 });
    expect(store.wbPicking).toBe(false);
    expect(toasts.items).toEqual([]);
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS + 1);
    expect(api.setSettings).toHaveBeenCalledTimes(1);
  });

  it('ignores a point outside the frame and a pick without the tool', async () => {
    const { store, api } = await setup();
    await store.pickWhiteBalance(0.5, 0.5);
    store.startWbPicker();
    await store.pickWhiteBalance(1.2, 0.5);
    expect(api.sampleWhiteBalance).not.toHaveBeenCalled();
    expect(store.wbPicking).toBe(true);
  });

  it('tells when the picked color is not near neutral', async () => {
    const { store, api, toasts } = await setup();
    api.sampleWhiteBalance.mockResolvedValueOnce({ ...SAMPLE, clamped: true });
    store.startWbPicker();
    await store.pickWhiteBalance(0.5, 0.5);
    expect(messages(toasts)).toEqual([['info', 'The picked color is not near neutral.']]);
  });

  it('stays active after an error', async () => {
    const { store, api, toasts } = await setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    api.sampleWhiteBalance.mockRejectedValueOnce({ kind: 'invalidInput', message: 'the sampled area is clipped' });
    store.startWbPicker();
    await store.pickWhiteBalance(0.5, 0.5);
    expect(store.wbPicking).toBe(true);
    expect(store.settings).toEqual(DOC);
    expect(toasts.items[0]?.detail).toContain('the sampled area is clipped');
  });

  it('applies only the newest request, to the settings of the arrival time', async () => {
    const { store, api } = await setup();
    const first = deferred<WhiteBalanceSample>();
    const second = deferred<WhiteBalanceSample>();
    api.sampleWhiteBalance.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    store.startWbPicker();
    const a = store.pickWhiteBalance(0.1, 0.1);
    const b = store.pickWhiteBalance(0.2, 0.2);
    store.setSlider('exposure', 1);
    second.resolve(SAMPLE);
    await b;
    first.resolve({ temperature: 9000, tint: 0, clamped: true });
    await a;
    expect(store.settings?.white_balance.temperature).toBe(4300);
    expect(store.settings?.tone.exposure).toBe(1);
  });

  it.each([
    // A second call must change the photo again.
    ['a photo change', (store: DevelopStore) => store.activate((store.photoId ?? 0) + 1)],
    ['a dispose', (store: DevelopStore) => store.dispose()],
    ['a cancel', async (store: DevelopStore) => store.cancelWbPicker()],
  ])('drops the result and the error after %s', async (_name, change) => {
    const { store, api, toasts } = await setup();
    const late = deferred<WhiteBalanceSample>();
    const failed = deferred<WhiteBalanceSample>();
    api.sampleWhiteBalance.mockReturnValueOnce(late.promise).mockReturnValueOnce(failed.promise);
    store.startWbPicker();
    const a = store.pickWhiteBalance(0.1, 0.1);
    await change(store);
    const before = store.settings;
    late.resolve(SAMPLE);
    await a;
    expect(store.settings).toBe(before);
    expect(store.wbPicking).toBe(false);
    if (store.startWbPicker()) {
      const b = store.pickWhiteBalance(0.1, 0.1);
      await change(store);
      failed.reject(new Error('late'));
      await b;
    }
    expect(toasts.items).toEqual([]);
  });
});

describe('automatic tone', () => {
  it('replaces the six tone values in one edit, on the settings of the arrival time', async () => {
    const { store, api } = await setup();
    const pending = deferred<AutoToneValues>();
    api.autoTone.mockReturnValueOnce(pending.promise);
    const run = store.autoTone();
    expect(store.autoToneBusy).toBe(true);
    await store.autoTone();
    expect(api.autoTone).toHaveBeenCalledTimes(1);
    store.setSlider('tint', 30);
    pending.resolve(AUTO);
    await run;
    expect(store.autoToneBusy).toBe(false);
    expect(store.settings?.tone).toEqual(AUTO);
    expect(store.settings?.white_balance.tint).toBe(30);
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS + 1);
    expect(api.setSettings).toHaveBeenCalledTimes(1);
  });

  it('shows an error and can run again', async () => {
    const { store, api, toasts } = await setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    api.autoTone.mockRejectedValueOnce({ kind: 'invalidInput', message: 'no data' });
    await store.autoTone();
    expect(messages(toasts)).toEqual([['error', 'The automatic tone failed.']]);
    await store.autoTone();
    expect(store.settings?.tone).toEqual(AUTO);
  });

  it('drops a late result and error after a photo change, and is free for the new photo', async () => {
    const { store, api, toasts } = await setup();
    const late = deferred<AutoToneValues>();
    const failed = deferred<AutoToneValues>();
    api.autoTone.mockReturnValueOnce(late.promise).mockReturnValueOnce(failed.promise);
    const a = store.autoTone();
    await store.activate(2);
    expect(store.autoToneBusy).toBe(false);
    const b = store.autoTone();
    late.resolve(AUTO);
    await a;
    expect(store.settings?.tone).toEqual(DOC.tone);
    // The old request does not end the newer one.
    expect(store.autoToneBusy).toBe(true);
    await store.activate(3);
    failed.reject(new Error('late'));
    await b;
    expect(toasts.items).toEqual([]);
  });
});
