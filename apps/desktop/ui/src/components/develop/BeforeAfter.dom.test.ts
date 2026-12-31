/**
 * DOM tests of the before and after view in the shell: the control, the
 * keys, the frame requests, the split divider, the neutral picker, crop
 * mode, and the histogram. The `ipc` transport goes through the mocked
 * `invoke`. The fake shell gives a frame whose pixel value tells the before
 * image (50) from the after image (200).
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppState, type AppState } from '../../lib/appState';
import { HistogramFeed } from '../../lib/develop/histogram';
import { ToastStore } from '../../lib/stores/toasts.svelte';
import { FakeCatalog, mockElementSize } from '../../test/fakeCatalog';
import { makeFrameBody } from '../../test/frames';
import AppShell from '../shell/AppShell.svelte';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

/** Minimal ImageData for happy-dom. */
class FakeImageData {
  constructor(
    readonly data: Uint8ClampedArray,
    readonly width: number,
    readonly height: number,
  ) {}
}

interface RenderArgs {
  readonly settings: Record<string, unknown>;
  readonly longEdge: number | null;
}

const BEFORE_FILL = 50;
const AFTER_FILL = 200;

let app: AppState;
let toasts: ToastStore;
let restoreSize: () => void;
let renders: RenderArgs[];
let picks: { x: number; y: number }[];

/** A before request has only the version (and the crop). */
const isBefore = (args: RenderArgs): boolean => !('tone' in args.settings);
const beforeRenders = (): RenderArgs[] => renders.filter(isBefore);

beforeEach(() => {
  vi.stubGlobal('ImageData', FakeImageData);
  vi.stubGlobal('createImageBitmap', undefined);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return { canvas: this, putImageData: vi.fn(), drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
  });
  renders = [];
  picks = [];
  let seq = 0;
  const fake = new FakeCatalog(3);
  vi.mocked(invoke).mockImplementation((command, args) => {
    if (command === 'preview_render') {
      const request = args as unknown as RenderArgs;
      renders.push(request);
      return Promise.resolve(makeFrameBody(4, 3, seq++, { fill: isBefore(request) ? BEFORE_FILL : AFTER_FILL }));
    }
    if (command === 'preview_sample_white_balance') {
      picks.push(args as unknown as { x: number; y: number });
      return Promise.resolve({ temperature: 6000, tint: 1, clamped: false });
    }
    return fake.invoke(command, args);
  });
  restoreSize = mockElementSize(800, 600);
  toasts = new ToastStore();
  app = createAppState({ platform: 'mac', toasts });
});

afterEach(() => {
  app.dispose();
  toasts.clear();
  restoreSize();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function press(key: string, init: KeyboardEventInit = {}): Promise<void> {
  await fireEvent.keyDown(window, { key, ...init });
}

/** Waits for the timers of the coordinator and for the histogram. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

async function openDevelop(): Promise<void> {
  render(AppShell, { modules: app.modules, layout: app.layout, library: app.library, registry: app.registry, toasts });
  await screen.findByRole('toolbar', { name: 'Library toolbar' });
  await waitFor(() => expect(app.library.photoAt(0)).toBeDefined());
  app.library.click(0, { toggle: false, range: false });
  await press('d');
  await waitFor(() => expect(renders.length).toBeGreaterThan(0));
  await settle();
}

const canvas = (): HTMLElement => screen.getByLabelText('Develop preview');
const beforeCanvas = (): HTMLElement | null => screen.queryByLabelText('Develop preview, before');
const control = (): HTMLElement => screen.getByRole('group', { name: 'Before and after view' });
const button = (name: string): HTMLElement => within(control()).getByRole('button', { name });
const pressed = (name: string): boolean => button(name).getAttribute('aria-pressed') === 'true';
const divider = (): HTMLElement => screen.getByRole('slider', { name: 'Before and after divider' });
const dividerValue = (): string | null => divider().getAttribute('aria-valuenow');

/** Moves the exposure slider, as a drag does. */
async function setExposure(value: number): Promise<void> {
  await fireEvent.input(screen.getByRole('slider', { name: 'Exposure' }), { target: { value: String(value) } });
}

describe('before and after view', () => {
  it('shows only the main canvas and requests no before frame in the after mode', async () => {
    await openDevelop();
    expect(pressed('After')).toBe(true);
    expect(beforeCanvas()).toBeNull();
    const count = renders.length;
    await setExposure(1);
    await settle();
    expect(renders.length).toBe(count + 1);
    expect(beforeRenders()).toHaveLength(0);
  });

  it('has a control and keys for all modes, and keeps the main canvas', async () => {
    await openDevelop();
    const main = canvas();
    await press('\\');
    expect(pressed('Before')).toBe(true);
    await waitFor(() => expect(beforeRenders()).toHaveLength(1));
    expect(beforeCanvas()).toBeNull();
    await press('\\');
    expect(pressed('After')).toBe(true);

    await press('y');
    expect(pressed('Side by side')).toBe(true);
    expect(beforeCanvas()).not.toBeNull();
    await press('y');
    expect(pressed('After')).toBe(true);
    expect(beforeCanvas()).toBeNull();

    await press('Y', { shiftKey: true });
    expect(pressed('Split')).toBe(true);
    expect(divider()).toBeTruthy();
    await fireEvent.click(button('Side by side'));
    expect(pressed('Side by side')).toBe(true);
    await fireEvent.click(button('After'));
    expect(canvas()).toBe(main);
  });

  it('requests no before frame while a slider moves in the split view', async () => {
    // A box with a size, so that the requests have a target long edge.
    vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 400, height: 300 } as DOMRect);
    await openDevelop();
    await press('Y', { shiftKey: true });
    await waitFor(() => expect(beforeRenders()).toHaveLength(1));
    await settle();
    for (const value of [0.1, 0.2, 0.3]) {
      await setExposure(value);
      await settle();
    }
    expect(beforeRenders()).toHaveLength(1);
    expect(pressed('Split')).toBe(true);
    // Both images have the same target size.
    expect(renders.at(-1)?.longEdge).not.toBeNull();
    expect(beforeRenders()[0]?.longEdge).toBe(renders.at(-1)?.longEdge);
  });

  it('goes back to after for an edit, undo, redo, and a jump', async () => {
    await openDevelop();
    const history = (): HTMLElement => screen.getByRole('listbox', { name: 'History' });
    const changes = [
      () => setExposure(1),
      () => press('z', { metaKey: true }),
      () => press('z', { metaKey: true, shiftKey: true }),
      () => fireEvent.click(within(history()).getAllByRole('option')[0] as HTMLElement),
    ];
    for (const change of changes) {
      await press('\\');
      expect(pressed('Before')).toBe(true);
      await change();
      expect(pressed('After')).toBe(true);
    }
  });

  it('moves the divider by pointer and keyboard, and keeps it', async () => {
    await openDevelop();
    await press('Y', { shiftKey: true });
    expect(dividerValue()).toBe('50');

    const area = divider().parentElement as HTMLElement;
    vi.spyOn(area, 'getBoundingClientRect').mockReturnValue({ left: 100, width: 400 } as DOMRect);
    // Without a pointer down, a move does nothing.
    await fireEvent.pointerMove(divider(), { pointerId: 1, clientX: 200 });
    expect(dividerValue()).toBe('50');
    await fireEvent.pointerDown(divider(), { pointerId: 1, button: 0, clientX: 300 });
    await fireEvent.pointerMove(divider(), { pointerId: 1, clientX: 200 });
    expect(dividerValue()).toBe('25');
    await fireEvent.pointerMove(divider(), { pointerId: 1, clientX: 900 });
    expect(dividerValue()).toBe('100');
    await fireEvent.pointerCancel(divider(), { pointerId: 1 });
    await fireEvent.pointerMove(divider(), { pointerId: 1, clientX: 200 });
    expect(dividerValue()).toBe('100');

    await fireEvent.keyDown(divider(), { key: 'ArrowLeft' });
    expect(dividerValue()).toBe('99');
    await fireEvent.keyDown(divider(), { key: 'ArrowLeft', shiftKey: true });
    expect(dividerValue()).toBe('89');
    // The photo of the filmstrip does not change.
    expect(app.library.focusIndex).toBe(0);

    await press('\\');
    await press('Y', { shiftKey: true });
    expect(dividerValue()).toBe('89');
  });

  it('picks on the after image in the split view, and leaves before for the picker', async () => {
    await openDevelop();
    await press('\\');
    await press('w');
    expect(pressed('After')).toBe(true);
    await press('Y', { shiftKey: true });
    await waitFor(() => expect(beforeRenders().length).toBeGreaterThan(0));
    await settle();
    expect(canvas().classList.contains('picking')).toBe(true);
    vi.spyOn(canvas(), 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 400, height: 300 } as DOMRect);
    await fireEvent.click(canvas(), { clientX: 100, clientY: 75 });
    await waitFor(() => expect(picks).toHaveLength(1));
    expect(picks[0]).toMatchObject({ x: 0.25, y: 0.25 });
    expect(pressed('Split')).toBe(true);
  });

  it('shows the normal view in crop mode and restores the mode after it', async () => {
    await openDevelop();
    await press('y');
    await press('r');
    expect(beforeCanvas()).toBeNull();
    expect(screen.queryByRole('group', { name: 'Before and after view' })).toBeNull();
    // The mode keys do nothing in crop mode.
    await press('\\');
    await press('r');
    expect(beforeCanvas()).not.toBeNull();
    expect(pressed('Side by side')).toBe(true);
  });

  it('takes the histogram from the main canvas', async () => {
    await openDevelop();
    // The spy starts after the first frame, so it sees the later ones only.
    const push = vi.spyOn(HistogramFeed.prototype, 'push');
    const fills = (): (number | undefined)[] => push.mock.calls.map(([frame]) => frame.pixels[0]);
    await press('Y', { shiftKey: true });
    await waitFor(() => expect(beforeRenders()).toHaveLength(1));
    await settle();
    expect(fills()).not.toContain(BEFORE_FILL);
    await setExposure(1);
    await waitFor(() => expect(fills().at(-1)).toBe(AFTER_FILL));
    // In the before mode the main canvas shows the before image.
    await press('\\');
    await waitFor(() => expect(fills()).toContain(BEFORE_FILL));
  });
});
