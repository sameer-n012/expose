// @vitest-environment happy-dom
import { fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { describe, expect, it, vi } from 'vitest';
import { historyActions } from '../../lib/develop/historyActions';
import { registerActions } from '../../lib/develop/cropActions';
import type { DevelopDocument } from '../../lib/develop/settings';
import { ShortcutRegistry } from '../../lib/shortcuts/registry';
import { DevelopStore, type DevelopApi } from '../../lib/stores/develop.svelte';
import { ToastStore } from '../../lib/stores/toasts.svelte';
import HistoryPanel from './HistoryPanel.svelte';

const DOC: DevelopDocument = {
  version: 1,
  white_balance: { mode: 'as_shot', temperature: 5500, tint: 0 },
  tone: { exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 },
};

function makeStore() {
  const api = {
    getSettings: vi.fn(async () => DOC),
    setSettings: vi.fn(async (_id: number, s: DevelopDocument) => s),
    openPreview: vi.fn(async () => ({ session: 1, width: 4, height: 3, asShot: { temperature: 5200, tint: 4 } })),
    closePreview: vi.fn(async () => undefined),
    sampleWhiteBalance: vi.fn(),
    autoTone: vi.fn(),
  } satisfies DevelopApi;
  return new DevelopStore({
    library: { focusIndex: null, photoAt: () => undefined, selectedIds: [] },
    modules: { active: 'develop' },
    toasts: new ToastStore(),
    api,
  });
}

const rows = () => screen.getAllByRole('option');
const selected = () => rows().map((r) => r.getAttribute('aria-selected'));

describe('develop HistoryPanel', () => {
  it('shows a text without a photo', () => {
    render(HistoryPanel, { develop: makeStore() });
    expect(screen.getByText('No photo')).toBeTruthy();
  });

  it('shows the steps and jumps on click and Enter', async () => {
    const store = makeStore();
    await store.activate(1);
    render(HistoryPanel, { develop: store });
    store.setSlider('exposure', 1);
    store.setSlider('contrast', 10);
    await tick();
    expect(rows().map((r) => r.textContent?.trim())).toEqual(['Start', 'Exposure +1.00', 'Contrast +10']);
    await fireEvent.click(rows()[0] as HTMLElement);
    expect(store.settings?.tone.exposure).toBe(0);
    expect(selected()).toEqual(['true', 'false', 'false']);
    expect(rows().map((r) => r.classList.contains('dim'))).toEqual([false, true, true]);
    await fireEvent.keyDown(rows()[2] as HTMLElement, { key: 'Enter' });
    expect(store.settings?.tone.contrast).toBe(10);
  });
});

describe('develop history shortcuts', () => {
  it('undo and redo with the keys, in develop only, and not in a number field', async () => {
    const store = makeStore();
    await store.activate(1);
    const registry = new ShortcutRegistry('mac');
    registerActions(registry, historyActions(store));
    store.setSlider('exposure', 1);
    const press = (shiftKey: boolean, target: unknown = document.body, module: 'develop' | 'library' = 'develop') =>
      registry.handleKeyDown(
        { key: 'z', code: 'KeyZ', metaKey: true, shiftKey, ctrlKey: false, altKey: false, target: target as EventTarget },
        module,
      );
    const field = document.createElement('input');
    field.type = 'number';
    expect(press(false, field)).toBe(false);
    expect(press(false, document.body, 'library')).toBe(false);
    expect(store.settings?.tone.exposure).toBe(1);
    expect(press(false)).toBe(true);
    expect(store.settings?.tone.exposure).toBe(0);
    expect(press(true)).toBe(true);
    expect(store.settings?.tone.exposure).toBe(1);
  });
});
