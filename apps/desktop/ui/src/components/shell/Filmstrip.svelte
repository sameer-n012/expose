<!--
  The filmstrip at the bottom of the window. It is shared by all modules.
  It shows the photos of the current library view.

  The strip is virtualized: only the cells in (and near) the viewport are in
  the DOM, so it stays fast with 50 000 photos. While it is hidden, it has no
  cells and asks for no photos.

  Pointer: click selects, Cmd/Ctrl+click toggles, Shift+click selects a
  range. Develop and the loupe follow the focused photo of the library. The
  vertical mouse wheel scrolls the strip.

  Keyboard: one cell is in the tab order. The left and right arrow keys step
  the selection (with Shift: extend it). A cell consumes all arrow keys, so
  that they do not reach the shortcut registry or an open tool. All other
  keys go to the window.
-->
<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import {
    cellLeft,
    FILMSTRIP_CONFIG,
    scrollLeftToReveal,
    stripWidth,
    visibleCells,
    wheelScrollLeft,
  } from '../../lib/library/filmstripLayout';
  import { thumbnailUrl } from '../../lib/library/thumbnail';
  import type { LibraryStore } from '../../lib/stores/library.svelte';

  interface Props {
    library: LibraryStore;
    visible: boolean;
  }

  let { library, visible }: Props = $props();

  /** Cells to render (and to load) on each side of the viewport. */
  const OVERSCAN = 4;
  const FLAG_GLYPH = { none: '', pick: '⚑', reject: '⊘' } as const;
  const FLAG_TEXT = { none: '', pick: 'Pick', reject: 'Reject' } as const;

  let viewport = $state<HTMLDivElement>();
  let width = $state(0);
  let scrollLeft = $state(0);
  /**
   * The cell that has the DOM focus. It stays rendered when the user scrolls
   * away, because the DOM focus (and the arrow keys) go with a removed cell.
   */
  let heldIndex = $state<number | null>(null);
  /** Thumbnail URLs that failed to load: the placeholder shows instead. */
  const failedUrls = new SvelteSet<string>();

  const viewWidth = $derived(visible ? width : 0);
  const shown = $derived(viewWidth > 0);
  /** A derived value changes only when the position changes, not with each selection change. */
  const focus = $derived(library.focusIndex);
  const range = $derived(visibleCells(scrollLeft, viewWidth, library.total, OVERSCAN));
  /** Positions of the cells to render, in order. */
  const indices = $derived.by(() => {
    if (range === null) {
      return [];
    }
    const { first, last } = range;
    const list = Array.from({ length: last - first + 1 }, (_, i) => first + i);
    if (heldIndex !== null && heldIndex < library.total) {
      if (heldIndex < first) {
        list.unshift(heldIndex);
      } else if (heldIndex > last) {
        list.push(heldIndex);
      }
    }
    return list;
  });
  /** The one cell in the tab order: the focused cell if it is rendered, else the first cell in view. */
  const tabIndex = $derived.by(() => {
    if (focus !== null && indices.includes(focus)) {
      return focus;
    }
    return visibleCells(scrollLeft, viewWidth, library.total)?.first ?? -1;
  });

  // Measure the viewport, also each time the strip shows again.
  $effect(() => {
    const el = viewport;
    if (el === undefined || !visible) {
      return;
    }
    const measure = (): void => {
      width = el.clientWidth;
      if (width > 0) {
        scrollLeft = el.scrollLeft;
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  });

  // Load the pages of the rendered range.
  $effect(() => {
    if (range === null) {
      return;
    }
    const { first, last } = range;
    // `ensureRange` reads store state. Only the range must trigger this effect.
    untrack(() => void library.ensureRange(first, last));
  });

  // Show the focused cell when the focus moves, and when the strip gets a
  // width. Other changes must not move the strip.
  $effect(() => {
    const index = focus;
    if (index === null || !shown) {
      return;
    }
    untrack(() => reveal(index));
  });

  // A Svelte wheel attribute can be passive. A passive listener cannot stop
  // the default scroll, so add the listener here.
  $effect(() => {
    const el = viewport;
    if (el === undefined) {
      return;
    }
    el.addEventListener('wheel', onwheel, { passive: false });
    return () => el.removeEventListener('wheel', onwheel);
  });

  function scrollStrip(next: number): void {
    if (viewport !== undefined && next !== viewport.scrollLeft) {
      viewport.scrollLeft = next;
      scrollLeft = next;
    }
  }

  function reveal(index: number): void {
    if (viewport !== undefined && viewport.clientWidth > 0) {
      scrollStrip(scrollLeftToReveal(index, viewport.scrollLeft, viewport.clientWidth));
    }
  }

  function onwheel(event: WheelEvent): void {
    // Ctrl+wheel is a zoom gesture.
    if (viewport === undefined || event.ctrlKey) {
      return;
    }
    const next = wheelScrollLeft(event, viewport.scrollLeft, viewport.clientWidth, library.total);
    if (next !== null) {
      event.preventDefault();
      scrollStrip(next);
    }
  }

  function onscroll(event: Event): void {
    scrollLeft = (event.currentTarget as HTMLElement).scrollLeft;
  }

  function onclick(event: MouseEvent, index: number): void {
    // Some web views do not focus a button on a click. The arrow keys need the focus.
    (event.currentTarget as HTMLElement).focus({ preventScroll: true });
    library.click(index, { toggle: event.metaKey || event.ctrlKey, range: event.shiftKey });
  }

  async function onkeydown(event: KeyboardEvent): Promise<void> {
    if (!event.key.startsWith('Arrow')) {
      return;
    }
    // Before the first `await`: the event must not reach the window handlers.
    event.preventDefault();
    event.stopPropagation();
    const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    if (step === 0 || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    library.moveSelection(step, 0, event.shiftKey);
    const target = library.focusIndex;
    if (target === null) {
      return;
    }
    // Render the target cell, also when it was not in the DOM.
    heldIndex = target;
    reveal(target);
    await tick();
    viewport?.querySelector<HTMLElement>(`button[data-index="${target}"]`)?.focus({ preventScroll: true });
  }

  function cellStyle(index: number): string {
    const { cellWidth, cellHeight } = FILMSTRIP_CONFIG;
    return `left:${cellLeft(index)}px;width:${cellWidth}px;height:${cellHeight}px`;
  }
</script>

<footer class="filmstrip" aria-label="Filmstrip" hidden={!visible} data-testid="filmstrip">
  <div class="viewport" bind:this={viewport} {onscroll} data-testid="filmstrip-viewport">
    <div class="content" style:width="{stripWidth(library.total)}px">
      {#each indices as index (index)}
        {@const photo = library.photoAt(index)}
        {#if photo === undefined}
          <div class="cell skeleton" style={cellStyle(index)} aria-hidden="true" data-index={index}></div>
        {:else}
          {@const url = thumbnailUrl(photo)}
          {@const selected = library.isSelected(photo)}
          <button
            type="button"
            class="cell"
            class:selected
            class:current={index === focus}
            style={cellStyle(index)}
            tabindex={index === tabIndex ? 0 : -1}
            aria-label={photo.fileName}
            aria-pressed={selected}
            aria-current={index === focus ? 'true' : undefined}
            title={photo.fileName}
            data-index={index}
            onclick={(event) => onclick(event, index)}
            {onkeydown}
            onfocus={() => (heldIndex = index)}
            onblur={() => {
              if (heldIndex === index) {
                heldIndex = null;
              }
            }}
          >
            {#if url !== null && !failedUrls.has(url)}
              <img src={url} alt="" draggable="false" onerror={() => failedUrls.add(url)} />
            {/if}
            {#if photo.flag !== 'none'}
              <span class="flag {photo.flag}" title={FLAG_TEXT[photo.flag]} data-testid="flag">
                {FLAG_GLYPH[photo.flag]}
              </span>
            {/if}
            {#if photo.colorLabel !== 'none'}
              <span class="label {photo.colorLabel}" title="Label: {photo.colorLabel}" data-testid="color-label"></span>
            {/if}
            {#if photo.rating > 0}
              <span class="rating" data-testid="rating">★{photo.rating}</span>
            {/if}
          </button>
        {/if}
      {/each}
    </div>
    {#if library.total === 0 && !library.loading && !library.loadFailed}
      <p class="empty">No photos</p>
    {/if}
  </div>
</footer>

<style>
  .filmstrip {
    flex: none;
    height: var(--filmstrip-height);
    background: var(--color-bg-panel);
    border-top: 1px solid var(--color-border);
  }
  .viewport {
    position: relative;
    height: 100%;
    overflow-x: auto;
    overflow-y: hidden;
    user-select: none;
    -webkit-user-select: none;
  }
  .content {
    position: relative;
    height: 100%;
  }
  .cell {
    position: absolute;
    top: 0;
    bottom: 0;
    margin: auto 0;
    padding: 0;
    overflow: hidden;
    background: var(--color-bg-placeholder);
    border: 2px solid transparent;
    border-radius: var(--radius-sm);
    cursor: pointer;
  }
  .skeleton {
    cursor: default;
  }
  button.cell:hover {
    border-color: var(--color-border-strong);
  }
  /* A selected cell has a light frame. The focused photo has an accent frame. */
  button.cell.selected {
    border-color: var(--color-text-muted);
    background: var(--color-bg-active);
  }
  button.cell.current {
    border-color: var(--color-accent);
    box-shadow: 0 0 0 1px var(--color-accent);
  }
  .cell img {
    width: 100%;
    height: 100%;
    object-fit: contain;
    display: block;
  }
  .flag,
  .label,
  .rating {
    position: absolute;
    line-height: 1;
  }
  .flag {
    top: var(--space-1);
    left: var(--space-1);
    font-size: var(--font-size-sm);
  }
  .flag.pick {
    color: var(--color-success);
  }
  .flag.reject {
    color: var(--color-danger);
  }
  .label {
    top: var(--space-2);
    right: var(--space-2);
    width: 8px;
    height: 8px;
    border-radius: 50%;
    border: 1px solid var(--color-bg-app);
  }
  .label.red {
    background: var(--color-label-red);
  }
  .label.yellow {
    background: var(--color-label-yellow);
  }
  .label.green {
    background: var(--color-label-green);
  }
  .label.blue {
    background: var(--color-label-blue);
  }
  .label.purple {
    background: var(--color-label-purple);
  }
  .rating {
    bottom: var(--space-1);
    left: var(--space-1);
    padding: 0 var(--space-1);
    border-radius: var(--radius-sm);
    background: var(--color-bg-app);
    color: var(--color-text-muted);
    font-size: var(--font-size-xs);
  }
  .empty {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    margin: 0;
    color: var(--color-text-muted);
    font-size: var(--font-size-sm);
    pointer-events: none;
  }
</style>
