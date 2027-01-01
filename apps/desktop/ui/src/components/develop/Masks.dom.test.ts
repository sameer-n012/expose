/**
 * DOM tests of the local masks in the shell: the panel, drawing, the handles,
 * the keys, undo, and the modes that hide the overlay. The photo is 400 x 300
 * and the preview box is 800 x 600, so one source pixel is two CSS pixels. In
 * happy-dom the bounding rects are 0, so client positions are overlay positions.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppState, type AppState } from '../../lib/appState';
import { MAX_MASKS, type Mask, type RadialShape } from '../../lib/develop/masks';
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

interface Settings {
  readonly version: number;
  readonly masks?: readonly Mask[];
}

let app: AppState;
let toasts: ToastStore;
let fake: FakeCatalog;
let restoreSize: () => void;
let renders: Settings[];

beforeEach(() => {
  vi.stubGlobal('ImageData', FakeImageData);
  vi.stubGlobal('createImageBitmap', undefined);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return { canvas: this, putImageData: vi.fn(), drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
  });
  renders = [];
  let seq = 0;
  fake = new FakeCatalog(3);
  vi.mocked(invoke).mockImplementation((command, args) => {
    if (command === 'preview_open') {
      return Promise.resolve({ session: 1, width: 400, height: 300, asShot: { temperature: 5200, tint: 4 } });
    }
    if (command === 'preview_render') {
      renders.push((args as unknown as { settings: Settings }).settings);
      return Promise.resolve(makeFrameBody(4, 3, seq++));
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

async function openDevelop(): Promise<void> {
  render(AppShell, { modules: app.modules, layout: app.layout, library: app.library, registry: app.registry, toasts });
  await screen.findByRole('toolbar', { name: 'Library toolbar' });
  await waitFor(() => expect(app.library.photoAt(0)).toBeDefined());
  app.library.click(0, { toggle: false, range: false });
  await press('d');
  await waitFor(() => expect(renders.length).toBeGreaterThan(0));
}

function pointer(type: string, x: number, y: number, init: PointerEventInit = {}): PointerEvent {
  return new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, clientX: x, clientY: y, ...init });
}

/** A drag in several moves. `end: false` keeps the pointer down. */
async function drag(
  target: HTMLElement,
  points: readonly (readonly [number, number])[],
  options: { shiftKey?: boolean; end?: boolean } = {},
): Promise<void> {
  const [first = [0, 0], ...rest] = points;
  await fireEvent(target, pointer('pointerdown', first[0], first[1]));
  for (const [x, y] of rest) {
    await fireEvent(target, pointer('pointermove', x, y, { shiftKey: options.shiftKey ?? false }));
  }
  const last = points.at(-1) ?? first;
  if (options.end !== false) {
    await fireEvent(target, pointer('pointerup', last[0], last[1]));
  }
}

const panel = (): HTMLElement => screen.getByRole('group', { name: 'Local masks' });
const button = (name: string): HTMLButtonElement => within(panel()).getByRole<HTMLButtonElement>('button', { name });
const surface = (): HTMLElement | null => screen.queryByTestId('mask-draw');
const overlay = (): HTMLElement | null => screen.queryByTestId('mask-overlay');
const list = (): HTMLElement | null => screen.queryByRole('list', { name: 'Masks' });
const handle = (name: string): HTMLElement => {
  const found = overlay()?.querySelector<HTMLElement>(`[data-handle="${name}"]`);
  if (found === null || found === undefined) {
    throw new Error(`no handle ${name}`);
  }
  return found;
};
const historySteps = (): (string | undefined)[] =>
  within(screen.getByRole('listbox', { name: 'History' }))
    .getAllByRole('option')
    .map((row) => row.textContent?.trim());

/** The settings of the newest frame request, when it has the expected number of masks. */
async function renderedMasks(count: number): Promise<readonly Mask[]> {
  await waitFor(() => expect(renders.at(-1)?.masks ?? []).toHaveLength(count));
  return renders.at(-1)?.masks ?? [];
}

async function drawMask(kind: 'Linear gradient' | 'Radial gradient' = 'Linear gradient'): Promise<void> {
  await fireEvent.click(button(kind));
  await drag(surface() as HTMLElement, [
    [400, 150],
    [400, 200],
    [400, 450],
  ]);
}

describe('drawing', () => {
  it('a drag makes a linear gradient, selects it, and renders it', async () => {
    await openDevelop();
    await fireEvent.click(button('Linear gradient'));
    expect(button('Linear gradient').getAttribute('aria-pressed')).toBe('true');
    await drag(surface() as HTMLElement, [
      [400, 150],
      [400, 300],
      [600, 450],
    ]);
    expect(surface()).toBeNull();
    const [mask] = await renderedMasks(1);
    expect(mask).toMatchObject({
      name: 'Mask 1',
      shapes: [{ kind: 'linear', start: [0.5, 0.25], end: [0.75, 0.75] }],
      adjustments: { exposure: -1 },
    });
    expect(renders.at(-1)?.version).toBe(2);
    expect(within(panel()).getByRole('button', { name: 'Mask 1' }).getAttribute('aria-pressed')).toBe('true');
    expect(handle('start').style.left).toBe('400px');
    expect(handle('end').style.top).toBe('450px');
    expect(overlay()?.querySelectorAll('[data-line="limit"]')).toHaveLength(2);
    expect(overlay()?.querySelectorAll('[data-line="middle"]')).toHaveLength(1);
  });

  it('Shift+M and a drag with Shift make a circle', async () => {
    await openDevelop();
    await press('M', { shiftKey: true });
    await drag(
      surface() as HTMLElement,
      [
        [400, 300],
        [460, 380],
      ],
      { shiftKey: true },
    );
    const [mask] = await renderedMasks(1);
    const shape = mask?.shapes[0] as RadialShape;
    expect(shape.center).toEqual([0.5, 0.5]);
    expect(shape.radius[0]).toBeCloseTo(100 / 800);
    expect(shape.radius[1]).toBeCloseTo(100 / 800);
    expect(Number(screen.getByTestId('mask-ellipse').getAttribute('rx'))).toBeCloseTo(100);
    expect(Number(screen.getByTestId('mask-feather-line').getAttribute('rx'))).toBeCloseTo(50);
  });

  it('a click makes nothing, and Escape leaves the draw mode', async () => {
    await openDevelop();
    await press('m');
    await drag(surface() as HTMLElement, [
      [400, 300],
      [402, 301],
    ]);
    expect(surface()).not.toBeNull();
    expect(list()).toBeNull();
    await press('Escape');
    expect(overlay()).toBeNull();
    expect(historySteps()).toEqual(['Start']);
  });

  it('Escape during the drag removes the new mask', async () => {
    await openDevelop();
    await press('m');
    await drag(
      surface() as HTMLElement,
      [
        [400, 300],
        [400, 400],
      ],
      { end: false },
    );
    expect(list()).not.toBeNull();
    await press('Escape');
    expect(list()).toBeNull();
    expect(overlay()).toBeNull();
  });
});

describe('handles', () => {
  it('a drag with many moves is one undo step', async () => {
    await openDevelop();
    await drawMask();
    await drag(handle('end'), [
      [400, 450],
      [450, 460],
      [500, 500],
      [600, 525],
    ]);
    await waitFor(() =>
      expect(renders.at(-1)?.masks?.[0]?.shapes[0]).toMatchObject({ start: [0.5, 0.25], end: [0.75, 0.875] }),
    );
    expect(historySteps()).toEqual(['Start', 'Linear gradient', 'Move mask']);
    await press('z', { metaKey: true });
    expect(handle('end').style.top).toBe('450px');
    await press('z', { metaKey: true });
    expect(overlay()).toBeNull();
    expect(list()).toBeNull();
  });

  it('follow a crop: the overlay lies on the cropped image', async () => {
    const mask: Mask = {
      id: 4,
      name: 'Sky',
      enabled: true,
      shapes: [{ kind: 'linear', start: [0.25, 0.25], end: [0.25, 0.75], invert: false }],
      adjustments: { exposure: -1 },
    };
    fake.developSettings.set(1, {
      version: 2,
      white_balance: { mode: 'as_shot', temperature: 5500, tint: 0 },
      tone: { exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 },
      crop: { rect: { left: 0, top: 0, width: 0.5, height: 1 }, angle: 0, flip_horizontal: false, flip_vertical: true },
      masks: [mask],
    });
    await openDevelop();
    await fireEvent.click(within(panel()).getByRole('button', { name: 'Sky' }));
    // The crop is 200 x 300: in the 800 x 600 box it is 400 wide, at x = 200.
    const box = overlay()?.parentElement;
    expect(box?.style.left).toBe('200px');
    expect(box?.style.width).toBe('400px');
    expect(parseFloat(handle('start').style.left)).toBeCloseTo(200);
    // The vertical flip puts the start at the bottom.
    expect(parseFloat(handle('start').style.top)).toBeCloseTo(450);
  });

  it('have names, and take the arrow keys', async () => {
    await openDevelop();
    await drawMask();
    for (const element of overlay()?.querySelectorAll('[data-handle]') ?? []) {
      expect(element.getAttribute('aria-label')).toMatch(/Arrow keys/);
    }
    handle('start').focus();
    await fireEvent.keyDown(handle('start'), { key: 'ArrowRight' });
    expect(parseFloat(handle('start').style.left)).toBeCloseTo(408);
    await fireEvent.keyDown(handle('start'), { key: 'ArrowRight', shiftKey: true });
    expect(parseFloat(handle('start').style.left)).toBeCloseTo(488);
    expect(document.activeElement).toBe(handle('start'));
  });
});

describe('the overlay', () => {
  it('is hidden in crop mode, with the picker, and in the before and after views', async () => {
    await openDevelop();
    await drawMask();
    for (const [key, back] of [
      ['r', 'Escape'],
      ['w', 'Escape'],
      ['\\', '\\'],
      ['y', 'y'],
    ] as const) {
      expect(overlay()).not.toBeNull();
      await press(key);
      expect(overlay()).toBeNull();
      await press(back);
    }
    await press('r');
    await fireEvent.click(button('Mask 1'));
    expect(screen.queryByTestId('crop-overlay')).toBeNull();
    expect(overlay()).not.toBeNull();
  });

  it('O shows the mask area of the selected mask; in crop mode O stays with the crop tool', async () => {
    await openDevelop();
    await drawMask();
    expect(screen.queryByTestId('mask-area')).toBeNull();
    await press('o');
    const area = screen.getByTestId('mask-area') as HTMLCanvasElement;
    expect([area.width, area.height]).toEqual([320, 240]);
    await press('r');
    await press('o');
    await press('Escape');
    expect(screen.queryByTestId('mask-area')).not.toBeNull();
    await press('o');
    expect(screen.queryByTestId('mask-area')).toBeNull();
  });
});

describe('the panel', () => {
  it('edits the selected mask', async () => {
    await openDevelop();
    await drawMask('Radial gradient');
    const settings = within(screen.getByRole('group', { name: 'Settings of Mask 1' }));
    await fireEvent.input(settings.getByRole('slider', { name: 'Exposure' }), { target: { value: '2' } });
    await fireEvent.input(settings.getByRole('slider', { name: 'Feather' }), { target: { value: '10' } });
    await fireEvent.click(settings.getByRole('checkbox', { name: 'Invert' }));
    await waitFor(() =>
      expect(renders.at(-1)?.masks?.[0]).toMatchObject({
        adjustments: { exposure: 2 },
        shapes: [{ feather: 10, invert: true }],
      }),
    );
    await fireEvent.dblClick(settings.getByRole('slider', { name: 'Feather' }));
    await fireEvent.click(settings.getByRole('button', { name: 'Reset adjustments' }));
    await waitFor(() =>
      expect(renders.at(-1)?.masks?.[0]).toMatchObject({ adjustments: { exposure: 0 }, shapes: [{ feather: 50 }] }),
    );
  });

  it('a linear gradient has no feather', async () => {
    await openDevelop();
    await drawMask();
    expect(within(panel()).queryByRole('slider', { name: 'Feather' })).toBeNull();
  });

  it('renames, disables, and deletes', async () => {
    await openDevelop();
    await drawMask();
    await fireEvent.dblClick(button('Mask 1'));
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Mask name' });
    // Delete in the text field edits the text, not the mask list.
    await fireEvent.keyDown(field, { key: 'Backspace' });
    expect(list()).not.toBeNull();
    field.value = 'Sky';
    await fireEvent.keyDown(field, { key: 'Enter' });
    await fireEvent.click(within(panel()).getByRole('checkbox', { name: 'Enable Sky' }));
    await waitFor(() => expect(renders.at(-1)?.masks?.[0]).toMatchObject({ name: 'Sky', enabled: false }));
    expect(historySteps()).toEqual(['Start', 'Linear gradient', 'Rename mask', 'Disable mask']);
    await fireEvent.click(button('Delete Sky'));
    expect(list()).toBeNull();
    await renderedMasks(0);
  });

  it('Delete and Backspace delete the selected mask only', async () => {
    await openDevelop();
    await drawMask();
    await drawMask();
    await press('Backspace');
    expect(within(list() as HTMLElement).getAllByRole('listitem')).toHaveLength(1);
    // Nothing is selected now.
    await press('Delete');
    expect(within(list() as HTMLElement).getAllByRole('listitem')).toHaveLength(1);
    await fireEvent.click(button('Mask 1'));
    await press('Delete');
    expect(list()).toBeNull();
  });

  it('disables the gradients at the maximum and says why', async () => {
    fake.developSettings.set(1, {
      version: 2,
      white_balance: { mode: 'as_shot', temperature: 5500, tint: 0 },
      tone: { exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 },
      masks: Array.from({ length: MAX_MASKS }, (_, i) => ({
        id: i + 1,
        name: `Mask ${i + 1}`,
        enabled: true,
        shapes: [{ kind: 'brush', strokes: [] }],
        adjustments: {},
      })),
    });
    await openDevelop();
    expect(button('Linear gradient').disabled).toBe(true);
    expect(button('Radial gradient').disabled).toBe(true);
    expect(within(panel()).getByText(`A photo can have at most ${MAX_MASKS} masks.`)).toBeTruthy();
    // A shape of a later version: the adjustments work, the overlay has no handles.
    await fireEvent.click(button('Mask 2'));
    expect(within(panel()).getByText('This version cannot edit the shape of this mask.')).toBeTruthy();
    expect(overlay()?.querySelector('[data-handle]')).toBeNull();
    await fireEvent.input(within(panel()).getByRole('slider', { name: 'Contrast' }), { target: { value: '12' } });
    await waitFor(() =>
      expect(renders.at(-1)?.masks?.[1]).toMatchObject({
        adjustments: { contrast: 12 },
        shapes: [{ kind: 'brush', strokes: [] }],
      }),
    );
  });
});
