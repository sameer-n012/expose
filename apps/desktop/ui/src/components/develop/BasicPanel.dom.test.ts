/** DOM tests of the Basic panel: labels, values, edits, white balance mode, and reset. */
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import type { DevelopDocument } from '../../lib/develop/settings';
import { DevelopStore, type DevelopApi } from '../../lib/stores/develop.svelte';
import { ToastStore } from '../../lib/stores/toasts.svelte';
import BasicPanel from './BasicPanel.svelte';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const INITIAL: DevelopDocument = {
  version: 1,
  white_balance: { mode: 'as_shot', temperature: 5500, tint: 0 },
  tone: { exposure: 0.35, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 },
};

const AS_SHOT = { temperature: 5200, tint: 4 };
const AUTO = { exposure: 0.8, contrast: 12, highlights: -30, shadows: 25, whites: 8, blacks: -6 };

async function makeStore(): Promise<{ store: DevelopStore; api: DevelopApi }> {
  const api: DevelopApi = {
    getSettings: async () => INITIAL,
    setSettings: vi.fn(async (_id, s) => s),
    openPreview: async () => ({ session: 1, width: 4, height: 3, asShot: AS_SHOT }),
    closePreview: async () => undefined,
    sampleWhiteBalance: vi.fn(async () => ({ temperature: 4300, tint: -7, clamped: false })),
    autoTone: vi.fn(async () => AUTO),
  };
  const store = new DevelopStore({
    library: { focusIndex: null, photoAt: () => undefined, selectedIds: [] },
    modules: { active: 'develop' },
    toasts: new ToastStore(),
    api,
  });
  await store.activate(1);
  return { store, api };
}

describe('BasicPanel', () => {
  it('has a labelled range and number input for each slider', async () => {
    const { store } = await makeStore();
    render(BasicPanel, { develop: store });
    for (const name of ['Temperature', 'Tint', 'Exposure', 'Contrast', 'Highlights', 'Shadows', 'Whites', 'Blacks']) {
      expect(screen.getByRole('slider', { name })).toBeTruthy();
      expect(screen.getByRole('spinbutton', { name: `${name} value` })).toBeTruthy();
    }
    const exposure = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Exposure value' });
    expect(exposure.value).toBe('0.35');
    expect(screen.getByText('EV')).toBeTruthy();
  });

  it('offers the white balance modes and presets', async () => {
    const { store } = await makeStore();
    render(BasicPanel, { develop: store });
    const options = [...screen.getByLabelText<HTMLSelectElement>('White balance').options].map((o) => o.textContent);
    expect(options).toEqual(['As shot', 'Daylight', 'Cloudy', 'Shade', 'Tungsten', 'Fluorescent', 'Flash', 'Custom']);
  });

  it('shows the effective white balance of each mode, with enabled sliders', async () => {
    const { store } = await makeStore();
    render(BasicPanel, { develop: store });
    const select = screen.getByLabelText<HTMLSelectElement>('White balance');
    const temperature = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Temperature value' });
    const tint = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Tint value' });
    expect(screen.getByRole<HTMLInputElement>('slider', { name: 'Temperature' }).disabled).toBe(false);
    expect([temperature.value, tint.value]).toEqual(['5200', '4']);
    await fireEvent.change(select, { target: { value: 'fluorescent' } });
    expect(store.settings?.white_balance.mode).toEqual({ preset: 'fluorescent' });
    expect([select.value, temperature.value, tint.value]).toEqual(['fluorescent', '3800', '10']);
    await fireEvent.change(select, { target: { value: 'custom' } });
    expect(store.settings?.white_balance).toEqual({ mode: 'custom', temperature: 3800, tint: 10 });
  });

  it('keeps the other white balance value when a slider moves from as shot', async () => {
    const { store } = await makeStore();
    render(BasicPanel, { develop: store });
    await fireEvent.input(screen.getByRole('slider', { name: 'Tint' }), { target: { value: '20' } });
    expect(store.settings?.white_balance).toEqual({ mode: 'custom', temperature: 5200, tint: 20 });
  });

  it('toggles the neutral picker', async () => {
    const { store } = await makeStore();
    render(BasicPanel, { develop: store });
    const button = screen.getByRole('button', { name: 'White balance picker' });
    expect(button.getAttribute('aria-pressed')).toBe('false');
    await fireEvent.click(button);
    expect(store.wbPicking).toBe(true);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    await fireEvent.click(button);
    expect(store.wbPicking).toBe(false);
  });

  it('sets the tone values with Auto', async () => {
    const { store } = await makeStore();
    render(BasicPanel, { develop: store });
    await fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    await waitFor(() => expect(store.settings?.tone).toEqual(AUTO));
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Exposure value' }).value).toBe('0.80');
  });

  it('edits a slider from the range and from the number input', async () => {
    const { store } = await makeStore();
    render(BasicPanel, { develop: store });
    await fireEvent.input(screen.getByRole('slider', { name: 'Contrast' }), { target: { value: '25' } });
    expect(store.settings?.tone.contrast).toBe(25);
    await fireEvent.change(screen.getByRole('spinbutton', { name: 'Exposure value' }), { target: { value: '9' } });
    expect(store.settings?.tone.exposure).toBe(5);
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Exposure value' }).value).toBe('5.00');
  });

  it('resets a slider on double-click and all sliders with the button', async () => {
    const { store } = await makeStore();
    render(BasicPanel, { develop: store });
    await fireEvent.dblClick(screen.getByRole('slider', { name: 'Exposure' }));
    expect(store.settings?.tone.exposure).toBe(0);
    await fireEvent.input(screen.getByRole('slider', { name: 'Shadows' }), { target: { value: '40' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(store.settings?.tone.shadows).toBe(0);
  });
});
