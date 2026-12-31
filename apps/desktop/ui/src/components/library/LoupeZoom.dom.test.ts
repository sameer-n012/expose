/**
 * DOM tests of the 1:1 view of the loupe: click, drag, wheel, pixel ratio,
 * errors, stepping, and the zoom control, shortcut, and life cycle.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppState, type AppState } from '../../lib/appState';
import type { Photo } from '../../lib/catalog';
import type { DevelopDocument } from '../../lib/develop/settings';
import type { FrameTransport, RegionRequest } from '../../lib/develop/transport';
import type { LoupeApi } from '../../lib/library/loupe.svelte';
import { LoupeZoomStore } from '../../lib/library/loupeZoomStore.svelte';
import { ToastStore } from '../../lib/stores/toasts.svelte';
import { FakeCatalog, mockElementSize } from '../../test/fakeCatalog';
import { makeFrameBody } from '../../test/frames';
import { makeRegionBody } from '../../test/regions';
import AppShell from '../shell/AppShell.svelte';
import LoupeImage from './LoupeImage.svelte';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

class FakeImageData {
  constructor(
    readonly data: Uint8ClampedArray,
    readonly width: number,
    readonly height: number,
  ) {}
}

let restoreSize: () => void;

beforeEach(() => {
  vi.stubGlobal('ImageData', FakeImageData);
  vi.stubGlobal('createImageBitmap', undefined);
  vi.stubGlobal('devicePixelRatio', 1);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return { canvas: this, putImageData: vi.fn(), drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
  });
  restoreSize = mockElementSize(400, 300);
});

afterEach(() => {
  restoreSize();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const photo = (id: number): Photo =>
  ({ id, fileName: `${id}.jpg`, fileModifiedMs: 1, captureTimeMs: null }) as unknown as Photo;

const OUTPUT = { width: 2000, height: 1500 };

/** A region answer like the shell gives it: moved inside the result. */
function answer(request: RegionRequest): ArrayBuffer {
  const width = Math.min(request.width, OUTPUT.width);
  const height = Math.min(request.height, OUTPUT.height);
  const place = (center: number, size: number, limit: number): number =>
    Math.min(limit - size, Math.max(0, Math.round(center * limit - size / 2)));
  return makeRegionBody({
    x: place(request.centerX, width, OUTPUT.width),
    y: place(request.centerY, height, OUTPUT.height),
    width,
    height,
    outputWidth: OUTPUT.width,
    outputHeight: OUTPUT.height,
  });
}

function setup() {
  let session = 0;
  const api: LoupeApi = {
    getSettings: vi.fn(async () => ({ version: 1 }) as unknown as DevelopDocument),
    openPreview: vi.fn(async () => ({ session: ++session, width: 400, height: 300, asShot: { temperature: 5200, tint: 0 } })),
    closePreview: vi.fn(async () => undefined),
  };
  const transport: FrameTransport = { name: 'ipc', render: vi.fn(async () => makeFrameBody(400, 300)) };
  const fetchRegion = vi.fn(async (_s: number, _settings: unknown, request: RegionRequest) => answer(request));
  const zoom = new LoupeZoomStore();
  const view = render(LoupeImage, { photo: photo(1), zoom, api, transport, fetchRegion });
  return { view, zoom, api, transport, fetchRegion };
}

const stage = (): HTMLElement => screen.getByTestId('loupe-image');
const regionCanvas = (): HTMLElement => screen.getByTestId('loupe-region');
const shown = (): boolean => !regionCanvas().classList.contains('hidden');

async function frameDrawn(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId('loupe-canvas').classList.contains('hidden')).toBe(false));
}

const down = (x: number, y: number): Promise<boolean> =>
  fireEvent.pointerDown(stage(), { pointerId: 1, button: 0, clientX: x, clientY: y });
const move = (x: number, y: number): Promise<boolean> =>
  fireEvent.pointerMove(stage(), { pointerId: 1, clientX: x, clientY: y });
const up = (x: number, y: number): Promise<boolean> =>
  fireEvent.pointerUp(stage(), { pointerId: 1, button: 0, clientX: x, clientY: y });
async function click(x: number, y: number): Promise<void> {
  await down(x, y);
  await up(x, y);
}

describe('loupe 1:1', () => {
  it('sends no region request in fit', async () => {
    const { fetchRegion } = setup();
    await frameDrawn();
    expect(shown()).toBe(false);
    expect(fetchRegion).not.toHaveBeenCalled();
  });

  it('zooms with the clicked point under the pointer, and a second click goes back', async () => {
    const { zoom, fetchRegion } = setup();
    await frameDrawn();
    await click(100, 150);
    await waitFor(() => expect(shown()).toBe(true));
    // The point at 0.25, 0.5 stays at 100, 150: the image starts at -400, -600.
    expect(zoom.center).toEqual({ x: 0.3, y: 0.5 });
    expect(screen.getByTestId('loupe-canvas').style.transform).toBe('matrix(5, 0, 0, 5, -400, -600)');
    expect(fetchRegion.mock.calls[0]?.[2]).toEqual({ centerX: 0.25, centerY: 0.5, width: 600, height: 450 });
    await click(200, 150);
    expect(zoom.zoomed).toBe(false);
    expect(shown()).toBe(false);
  });

  it('takes a small movement as a click and a large one as a drag that pans', async () => {
    const { zoom, fetchRegion } = setup();
    await frameDrawn();
    await down(200, 150);
    await move(203, 150);
    await up(203, 150);
    await waitFor(() => expect(shown()).toBe(true));
    const calls = fetchRegion.mock.calls.length;
    const before = regionCanvas().style.transform;

    // 50 device pixels of 2000 are 0.025.
    const start = zoom.center.x;
    await down(200, 150);
    await move(150, 150);
    expect(zoom.center.x).toBeCloseTo(start + 0.025);
    expect(stage().classList.contains('dragging')).toBe(true);
    expect(regionCanvas().style.transform).not.toBe(before);
    // Inside the margin: no request.
    expect(fetchRegion.mock.calls.length).toBe(calls);
    await move(0, 150);
    await up(0, 150);
    expect(zoom.zoomed).toBe(true);
    await waitFor(() => expect(fetchRegion.mock.calls.length).toBe(calls + 1));
    expect(fetchRegion.mock.lastCall?.[2].centerX).toBeCloseTo(start + 0.1);
  });

  it('ends a drag on pointercancel', async () => {
    const { zoom } = setup();
    await frameDrawn();
    await click(200, 150);
    await waitFor(() => expect(shown()).toBe(true));
    await down(200, 150);
    await move(100, 150);
    await fireEvent.pointerCancel(stage(), { pointerId: 1 });
    const center = zoom.center;
    await move(50, 150);
    expect(zoom.center).toBe(center);
    expect(zoom.zoomed).toBe(true);
  });

  it('pans with the wheel and stops the scroll only in 1:1', async () => {
    const { zoom } = setup();
    await frameDrawn();
    const wheel = (): WheelEvent => new WheelEvent('wheel', { deltaX: 40, deltaY: -30, cancelable: true });
    const inFit = wheel();
    stage().dispatchEvent(inFit);
    expect(inFit.defaultPrevented).toBe(false);
    await click(200, 150);
    await waitFor(() => expect(shown()).toBe(true));
    const zoomed = wheel();
    stage().dispatchEvent(zoomed);
    expect(zoomed.defaultPrevented).toBe(true);
    expect(zoom.center.x).toBeCloseTo(0.52);
    expect(zoom.center.y).toBeCloseTo(0.48);
  });

  it('does nothing for a click beside the photo', async () => {
    restoreSize();
    restoreSize = mockElementSize(600, 300);
    const { zoom } = setup();
    await frameDrawn();
    await click(50, 150);
    expect(zoom.zoomed).toBe(false);
  });

  it('asks for device pixels and again after a pixel ratio change', async () => {
    const { zoom, fetchRegion } = setup();
    await frameDrawn();
    zoom.zoom();
    await waitFor(() => expect(shown()).toBe(true));
    expect(fetchRegion.mock.lastCall?.[2]).toMatchObject({ width: 600, height: 450 });
    vi.stubGlobal('devicePixelRatio', 2);
    await fireEvent(window, new Event('resize'));
    await waitFor(() => expect(fetchRegion.mock.lastCall?.[2]).toMatchObject({ width: 1200, height: 900 }));
    await waitFor(() => expect(regionCanvas().style.width).toBe('600px'));
  });

  it('shows a region error, stays in fit, and tries again on the next zoom', async () => {
    const { zoom, fetchRegion } = setup();
    await frameDrawn();
    fetchRegion.mockRejectedValueOnce({ kind: 'internal', message: 'no region' });
    await click(200, 150);
    await screen.findByTestId('loupe-error');
    expect(zoom.zoomed).toBe(false);
    expect(shown()).toBe(false);
    await click(200, 150);
    await waitFor(() => expect(shown()).toBe(true));
    expect(screen.queryByTestId('loupe-error')).toBeNull();
  });

  it('keeps the zoom and the center for the next photo and hides the old one', async () => {
    const { view, zoom, api, transport, fetchRegion } = setup();
    await frameDrawn();
    await click(100, 150);
    await waitFor(() => expect(shown()).toBe(true));
    const center = zoom.center;
    await view.rerender({ photo: photo(2), zoom, api, transport, fetchRegion });
    expect(shown()).toBe(false);
    await waitFor(() => expect(fetchRegion.mock.lastCall?.[0]).toBe(2));
    await waitFor(() => expect(shown()).toBe(true));
    expect(zoom.center).toEqual(center);
    expect(zoom.zoomed).toBe(true);
  });
});

describe('zoom control and shortcut', () => {
  let app: AppState;
  let toasts: ToastStore;

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fake = new FakeCatalog(5);
    // The region call of these tests never answers: an error would go back to fit.
    vi.mocked(invoke).mockImplementation((command, args) =>
      command === 'preview_render_region' ? new Promise(() => undefined) : fake.invoke(command, args),
    );
    toasts = new ToastStore();
    app = createAppState({ platform: 'mac', toasts });
  });

  afterEach(() => {
    app.dispose();
    toasts.clear();
  });

  const press = (key: string): Promise<boolean> => fireEvent.keyDown(window, { key });
  const control = (name: 'Fit' | '1:1'): HTMLElement =>
    within(screen.getByRole('group', { name: 'Loupe zoom' })).getByRole('button', { name });

  it('shows the control only in the loupe, and Z and the buttons share the state', async () => {
    render(AppShell, { modules: app.modules, layout: app.layout, library: app.library, registry: app.registry, toasts });
    const cell = await within(await screen.findByTestId('library-grid')).findByRole('button', { name: 'photo-1.jpg' });
    expect(screen.queryByRole('group', { name: 'Loupe zoom' })).toBeNull();
    await press('z');
    expect(app.modules.loupeZoom.zoomed).toBe(false);

    await fireEvent.dblClick(cell);
    expect(control('Fit').getAttribute('aria-pressed')).toBe('true');
    await press('z');
    expect(control('1:1').getAttribute('aria-pressed')).toBe('true');
    await press('ArrowRight');
    expect(app.modules.loupeZoom.zoomed).toBe(true);
    await fireEvent.click(control('Fit'));
    expect(app.modules.loupeZoom.zoomed).toBe(false);
    await fireEvent.click(control('1:1'));
    expect(app.modules.loupeZoom.zoomed).toBe(true);
  });

  it('goes back to fit and the middle when the loupe closes', async () => {
    render(AppShell, { modules: app.modules, layout: app.layout, library: app.library, registry: app.registry, toasts });
    const cell = await within(await screen.findByTestId('library-grid')).findByRole('button', { name: 'photo-1.jpg' });
    const zoom = app.modules.loupeZoom;
    await fireEvent.dblClick(cell);
    zoom.zoom({ x: 0.1, y: 0.2 });
    await press('Escape');
    await waitFor(() => expect([zoom.zoomed, zoom.center]).toEqual([false, { x: 0.5, y: 0.5 }]));

    await press('l');
    zoom.zoom({ x: 0.1, y: 0.2 });
    app.modules.switchTo('develop');
    await waitFor(() => expect([zoom.zoomed, zoom.center]).toEqual([false, { x: 0.5, y: 0.5 }]));
  });
});
