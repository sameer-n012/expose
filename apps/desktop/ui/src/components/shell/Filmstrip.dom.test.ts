/**
 * DOM tests of the filmstrip. The `invoke` function of Tauri is replaced by
 * a fake catalog. happy-dom does no layout: the viewport is 1000 px wide, so
 * the cells 0 to 8 are in view (stride 112 px) and 4 more are rendered.
 */
import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { invoke } from '@tauri-apps/api/core';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppState, type AppState } from '../../lib/appState';
import type { DocumentInfo } from '../../lib/editor/api';
import { ToastStore } from '../../lib/stores/toasts.svelte';
import { FakeCatalog, makePhoto, mockElementSize } from '../../test/fakeCatalog';
import AppShell from './AppShell.svelte';
import Filmstrip from './Filmstrip.svelte';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

let app: AppState;
let toasts: ToastStore;
let fake: FakeCatalog;
let restoreSize: () => void;

function useFake(next: FakeCatalog): void {
  fake = next;
  vi.mocked(invoke).mockImplementation(fake.invoke);
}

function strip(): HTMLElement {
  return screen.getByTestId('filmstrip');
}

function viewport(): HTMLElement {
  return screen.getByTestId('filmstrip-viewport');
}

function cell(name: string): HTMLElement {
  return within(strip()).getByRole('button', { name });
}

function cells(): HTMLElement[] {
  return within(strip()).queryAllByRole('button');
}

function pressed(): string[] {
  return cells()
    .filter((c) => c.getAttribute('aria-pressed') === 'true')
    .map((c) => c.getAttribute('aria-label') ?? '');
}

/** Renders the strip alone, with the photos of the library loaded. */
async function renderStrip(visible = true) {
  await app.library.init();
  const view = render(Filmstrip, { library: app.library, visible });
  await tick();
  return view;
}

/** Renders the whole shell: the shortcut registry handles the window keys. */
async function renderShell(): Promise<void> {
  render(AppShell, { modules: app.modules, layout: app.layout, library: app.library, registry: app.registry, toasts });
  await screen.findByRole('toolbar', { name: 'Library toolbar' });
  await within(strip()).findByRole('button', { name: 'photo-1.jpg' });
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  useFake(new FakeCatalog(30));
  restoreSize = mockElementSize(1000, 600);
  toasts = new ToastStore();
  app = createAppState({ platform: 'mac', toasts });
});

afterEach(() => {
  app.dispose();
  toasts.clear();
  restoreSize();
  vi.restoreAllMocks();
});

describe('content', () => {
  it('shows the photos of the library with their marks', async () => {
    useFake(
      Object.assign(new FakeCatalog(2), {
        photos: [makePhoto(1, { rating: 3, flag: 'pick', colorLabel: 'red' }), makePhoto(2)],
      }),
    );
    await renderStrip();
    expect(cells()).toHaveLength(2);
    const first = within(cell('photo-1.jpg'));
    expect(first.getByTestId('rating').textContent).toBe('★3');
    expect(first.getByTestId('flag').title).toBe('Pick');
    expect(first.getByTestId('color-label').title).toBe('Label: red');
    expect(cell('photo-1.jpg').querySelector('img')?.getAttribute('src')).toContain('/1?v=0');
    expect(within(cell('photo-2.jpg')).queryByTestId('rating')).toBeNull();
    expect(within(cell('photo-2.jpg')).queryByTestId('flag')).toBeNull();
  });

  it('removes an image that fails to load', async () => {
    await renderStrip();
    const img = cell('photo-1.jpg').querySelector('img');
    expect(img).not.toBeNull();
    await fireEvent.error(img as HTMLImageElement);
    expect(cell('photo-1.jpg').querySelector('img')).toBeNull();
    expect(cell('photo-2.jpg').querySelector('img')).not.toBeNull();
  });

  it('renders only the cells near the viewport for 50 000 photos', async () => {
    useFake(new FakeCatalog(50_000));
    await renderStrip();
    expect(cells()).toHaveLength(13);

    viewport().scrollLeft = 112 * 30_000;
    await fireEvent.scroll(viewport());
    expect(cells().length + viewport().querySelectorAll('.skeleton').length).toBeLessThan(20);
    await within(strip()).findByRole('button', { name: 'photo-30001.jpg' });
    const offsets = fake.callsOf('list_photos').map((c) => (c.args['query'] as { offset: number }).offset);
    expect(offsets).toEqual([0, 29_800, 30_000]);
  });

  it('shows a skeleton cell of the same size while a photo is not loaded', async () => {
    useFake(new FakeCatalog(1000));
    await app.library.init();
    // The next page never arrives.
    vi.mocked(invoke).mockImplementation(() => new Promise(() => undefined));
    render(Filmstrip, { library: app.library, visible: true });
    await tick();
    viewport().scrollLeft = 112 * 500;
    await fireEvent.scroll(viewport());
    const skeleton = viewport().querySelector<HTMLElement>('.skeleton[data-index="500"]');
    expect(skeleton?.style.width).toBe('108px');
    expect(skeleton?.style.height).toBe('72px');
    expect(cells()).toHaveLength(0);
  });

  it('shows "No photos" and no cells for an empty view', async () => {
    useFake(new FakeCatalog(0));
    await renderStrip();
    expect(within(strip()).getByText('No photos')).toBeTruthy();
    expect(viewport().querySelectorAll('.cell')).toHaveLength(0);
  });

  it('asks for nothing and renders no cells while hidden', async () => {
    useFake(new FakeCatalog(1000));
    await app.library.init();
    const ensure = vi.spyOn(app.library, 'ensureRange');
    const view = render(Filmstrip, { library: app.library, visible: false });
    await tick();
    expect(strip().hidden).toBe(true);
    expect(viewport().querySelectorAll('.cell')).toHaveLength(0);
    expect(ensure).not.toHaveBeenCalled();

    await view.rerender({ visible: true });
    expect(cells().length).toBeGreaterThan(0);
    expect(ensure).toHaveBeenCalledWith(0, 12);
  });
});

describe('selection', () => {
  it('click selects, Cmd/Ctrl+click toggles, Shift+click selects a range', async () => {
    await renderStrip();
    await fireEvent.click(cell('photo-2.jpg'));
    expect(pressed()).toEqual(['photo-2.jpg']);
    expect(document.activeElement).toBe(cell('photo-2.jpg'));

    await fireEvent.click(cell('photo-4.jpg'), { metaKey: true });
    expect(pressed()).toEqual(['photo-2.jpg', 'photo-4.jpg']);
    await fireEvent.click(cell('photo-4.jpg'), { ctrlKey: true });
    expect(pressed()).toEqual(['photo-2.jpg']);
    // The focused photo can be not selected. It keeps its own mark.
    expect(cell('photo-4.jpg').getAttribute('aria-current')).toBe('true');
    expect(cell('photo-2.jpg').getAttribute('aria-current')).toBeNull();

    await fireEvent.click(cell('photo-6.jpg'), { shiftKey: true });
    expect(pressed()).toEqual(['photo-4.jpg', 'photo-5.jpg', 'photo-6.jpg']);
    expect(cell('photo-6.jpg').classList.contains('current')).toBe(true);
    expect(cell('photo-5.jpg').classList.contains('current')).toBe(false);
  });

  it('has one cell in the tab order', async () => {
    await renderStrip();
    const tabbable = (): HTMLElement[] => cells().filter((c) => c.tabIndex === 0);
    expect(tabbable()).toEqual([cell('photo-1.jpg')]);
    await fireEvent.click(cell('photo-3.jpg'));
    expect(tabbable()).toEqual([cell('photo-3.jpg')]);
  });
});

describe('scroll', () => {
  beforeEach(() => useFake(new FakeCatalog(100)));

  it('reveals the focused cell when the focus changes, not on other changes', async () => {
    await renderStrip();
    app.library.click(40, { toggle: false, range: false });
    await tick();
    // Cell 40 ends at 4596 px.
    expect(viewport().scrollLeft).toBe(3604);

    viewport().scrollLeft = 0;
    await fireEvent.scroll(viewport());
    app.library.selectAll();
    await app.library.setRating(2);
    await tick();
    expect(viewport().scrollLeft).toBe(0);

    app.library.click(1, { toggle: false, range: false });
    app.library.click(30, { toggle: false, range: false });
    await tick();
    expect(viewport().scrollLeft).toBe(2484);
  });

  it('reveals the focused cell when the strip shows again', async () => {
    const view = await renderStrip(false);
    app.library.click(40, { toggle: false, range: false });
    await tick();
    expect(viewport().scrollLeft).toBe(0);
    await view.rerender({ visible: true });
    expect(viewport().scrollLeft).toBe(3604);
    expect(cell('photo-41.jpg').getAttribute('aria-current')).toBe('true');
  });

  it('scrolls horizontally with the vertical wheel', async () => {
    await renderStrip();
    const wheel = (init: WheelEventInit): boolean => {
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
      viewport().dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(wheel({ deltaY: 50 })).toBe(true);
    expect(viewport().scrollLeft).toBe(50);
    expect(wheel({ deltaY: 2, deltaMode: 1 })).toBe(true);
    expect(viewport().scrollLeft).toBe(82);
    expect(wheel({ deltaX: 40, deltaY: 5 })).toBe(false);
    expect(wheel({ deltaY: -500 })).toBe(true);
    expect(wheel({ deltaY: -500 })).toBe(false);
    expect(viewport().scrollLeft).toBe(0);
  });
});

describe('keyboard', () => {
  it('steps the selection once with an arrow in the Library and moves the DOM focus', async () => {
    await renderShell();
    await fireEvent.click(cell('photo-3.jpg'));
    const move = vi.spyOn(app.library, 'moveSelection');

    await fireEvent.keyDown(cell('photo-3.jpg'), { key: 'ArrowRight' });
    expect(move).toHaveBeenCalledTimes(1);
    expect(app.library.focusIndex).toBe(3);
    expect(document.activeElement).toBe(cell('photo-4.jpg'));

    await fireEvent.keyDown(cell('photo-4.jpg'), { key: 'ArrowLeft', shiftKey: true });
    expect(app.library.focusIndex).toBe(2);
    expect(app.library.selectedIds).toHaveLength(2);
    expect(move).toHaveBeenCalledTimes(2);

    // The up and down keys do not move the grid.
    await fireEvent.keyDown(cell('photo-3.jpg'), { key: 'ArrowDown' });
    expect(move).toHaveBeenCalledTimes(2);
  });

  it('moves the DOM focus to a cell that was not rendered', async () => {
    useFake(new FakeCatalog(100));
    await renderShell();
    await fireEvent.click(cell('photo-1.jpg'));
    cell('photo-1.jpg').focus();
    viewport().scrollLeft = 112 * 60;
    await fireEvent.scroll(viewport());
    // The cell with the DOM focus stays.
    expect(document.activeElement).toBe(cell('photo-1.jpg'));
    app.library.click(50, { toggle: false, range: false });
    await tick();
    viewport().scrollLeft = 0;
    await fireEvent.scroll(viewport());
    expect(within(strip()).queryByRole('button', { name: 'photo-52.jpg' })).toBeNull();

    await fireEvent.keyDown(cell('photo-1.jpg'), { key: 'ArrowRight' });
    expect(app.library.focusIndex).toBe(51);
    expect(document.activeElement).toBe(cell('photo-52.jpg'));
  });

  it.each(['develop', 'editor'] as const)('keeps the arrows in the strip in the %s module', async (module) => {
    await renderShell();
    app.modules.activateTab(module);
    await tick();
    await fireEvent.click(cell('photo-3.jpg'));
    const seen = vi.fn();
    window.addEventListener('keydown', seen);
    try {
      await fireEvent.keyDown(cell('photo-3.jpg'), { key: 'ArrowRight' });
      expect(app.library.focusIndex).toBe(3);
      for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft']) {
        await fireEvent.keyDown(cell('photo-4.jpg'), { key, metaKey: key === 'ArrowLeft' });
      }
      expect(app.library.focusIndex).toBe(3);
      expect(seen).not.toHaveBeenCalled();
      await fireEvent.keyDown(cell('photo-4.jpg'), { key: 'q' });
      expect(seen).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', seen);
    }
  });

  it('lets the other shortcut keys pass through', async () => {
    await renderShell();
    await fireEvent.click(cell('photo-2.jpg'));
    await fireEvent.keyDown(cell('photo-2.jpg'), { key: '4' });
    await vi.waitFor(() => expect(fake.callsOf('set_rating')).toHaveLength(1));
    expect(fake.callsOf('set_rating')[0]?.args).toMatchObject({ ids: [2], rating: 4 });
  });

  // An Editor with no tab opens the selected photo by itself
  // (`EditorStore.openTarget`). Thus this test starts with an open document.
  it('does not open or change a document on a click in the Editor', async () => {
    const editorCalls: string[] = [];
    vi.mocked(invoke).mockImplementation((command, args) => {
      if (!command.startsWith('editor_')) {
        return fake.invoke(command, args);
      }
      editorCalls.push(command);
      if (command === 'editor_render') {
        // Not a frame: the test does not need pixels.
        return Promise.resolve(new ArrayBuffer(0));
      }
      const info: DocumentInfo = {
        documentId: 11,
        name: 'photo',
        width: 100,
        height: 80,
        layers: [],
        canUndo: false,
        canRedo: false,
        history: { steps: [], cursor: 0 },
        revision: 0,
        dirty: false,
        savedPhotoId: null,
        sourcePhotoId: 1,
        hasSelection: false,
        selectionVersion: 0,
        canReselect: false,
      };
      return Promise.resolve(info);
    });
    await renderShell();
    await fireEvent.click(cell('photo-1.jpg'));
    app.modules.activateTab('editor');
    await screen.findByRole('tab', { name: /^photo/ });

    await fireEvent.click(cell('photo-5.jpg'));
    await tick();
    expect(app.library.selectedIds).toEqual([5]);
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(editorCalls.filter((c) => c !== 'editor_render')).toEqual(['editor_open']);
  });
});
