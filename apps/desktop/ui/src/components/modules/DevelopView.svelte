<!--
  Center view of the Develop module: the live preview of the active photo.

  The view follows `develop.target` (the focused photo of the library while
  the module is active). When the module is hidden or the view is
  destroyed, the store saves the edits and frees the session.

  In crop mode the preview shows the full image without geometry. CSS
  shows the flip and the rotation, and the crop frame overlay is on top.
  In the normal view, the overlay of the local masks is on top while a mask is
  selected or a draw mode is on (`develop.maskOverlayVisible`).

  Before and after (`develop.compareMode`): `before` gives the before state
  to the main canvas. `split` and `side` add a second canvas for the before
  state; in `split` it lies on the main canvas and is clipped at the divider.
  The main canvas stays mounted in all modes. A `CompareTransport` makes
  sure that before requests never replace main requests in the shell. The
  histogram follows the main canvas only.
-->
<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { beforeSettings } from '../../lib/develop/compare';
  import { CompareTransport } from '../../lib/develop/compareTransport';
  import { withoutCrop } from '../../lib/develop/crop';
  import { containRect, type ScreenRect } from '../../lib/develop/cropView';
  import { HistogramFeed } from '../../lib/develop/histogram';
  import { croppedSize } from '../../lib/develop/maskGeometry';
  import type { PresentedEvent } from '../../lib/develop/presenter';
  import type { Size } from '../../lib/develop/size';
  import { selectTransport, type DevelopSettingsJson } from '../../lib/develop/transport';
  import type { DevelopStore } from '../../lib/stores/develop.svelte';
  import CompareControl from '../develop/CompareControl.svelte';
  import CropOverlay from '../develop/CropOverlay.svelte';
  import MaskOverlay from '../develop/MaskOverlay.svelte';
  import PreviewCanvas from '../develop/PreviewCanvas.svelte';
  import SplitDivider from '../develop/SplitDivider.svelte';

  interface Props {
    develop: DevelopStore;
  }

  let { develop }: Props = $props();

  $effect(() => {
    const target = develop.target;
    untrack(() => void develop.activate(target));
  });

  // The histogram follows the displayed frames, at most every 100 ms.
  const feed = new HistogramFeed({ onHistogram: (histogram) => (develop.histogram = histogram) });
  const transports = new CompareTransport(selectTransport());

  /** The size of the last frame of the main canvas, for the image rect. */
  let frameShape = $state.raw<Size | null>(null);
  /** The target long edge of the main canvas. The before canvas uses it too. */
  let longEdge = $state<number | null>(null);
  let paneWidth = $state(0);
  let paneHeight = $state(0);

  $effect(() => {
    // A new or closed session: drop the frame that waits for a histogram.
    void develop.session;
    feed.cancel();
    frameShape = null;
  });

  onDestroy(() => {
    transports.dispose();
    feed.cancel();
    void develop.dispose();
  });

  const cropping = $derived(develop.cropActive);
  const geometry = $derived(cropping ? develop.crop : null);
  /** Crop mode always shows the normal view. */
  const mode = $derived(cropping ? 'after' : develop.compareMode);
  const comparing = $derived(develop.settings !== null && (mode === 'split' || mode === 'side'));

  // A string: it changes only with the crop, so an edit of another value
  // requests no before frame.
  const beforeKey = $derived(develop.settings === null ? null : JSON.stringify(beforeSettings(develop.settings)));
  const before: DevelopSettingsJson | null = $derived(
    beforeKey === null ? null : (JSON.parse(beforeKey) as DevelopSettingsJson),
  );

  $effect(() => {
    // Without a before canvas, no before request must stay in the queue.
    if (comparing) {
      return () => transports.cancelBefore();
    }
    return;
  });

  /** The displayed image rect in the main pane. */
  const content: ScreenRect = $derived(
    containRect(
      paneWidth,
      paneHeight,
      frameShape?.width ?? develop.session?.width ?? 0,
      frameShape?.height ?? develop.session?.height ?? 0,
    ),
  );
  /** The size of the cropped photo, for the mask overlay. It follows the settings, not the last frame. */
  const cropped = $derived.by(() => {
    const { crop, frameSize } = develop;
    return crop === null || frameSize === null ? undefined : croppedSize(crop, frameSize);
  });
  /** The right edge of the before image in the split view, in pane pixels. */
  const cut = $derived(content.x + develop.compareSplit * content.width);

  function onframe(event: PresentedEvent): void {
    const { width, height } = event.frame;
    if (frameShape?.width !== width || frameShape.height !== height) {
      frameShape = { width, height };
    }
    feed.push(event.frame);
  }
</script>

{#snippet cropOverlay(content: ScreenRect)}
  <CropOverlay {develop} {content} />
{/snippet}

{#snippet maskOverlay(content: ScreenRect)}
  <MaskOverlay {develop} {content} />
{/snippet}

<div class="develop">
  {#if develop.status === 'empty'}
    <p class="message" role="status">Select a photo in the Library to develop it.</p>
  {:else if develop.status === 'loading'}
    <p class="message" role="status">Loading the photo…</p>
  {:else if develop.status === 'error'}
    <p class="message error" role="alert" data-testid="develop-error">
      The develop settings of this photo could not be read: {develop.loadError}
    </p>
  {:else if develop.settings !== null && before !== null}
    <div class="views" class:side={mode === 'side'}>
      <div class="pane main" bind:clientWidth={paneWidth} bind:clientHeight={paneHeight}>
        <PreviewCanvas
          session={develop.session}
          settings={cropping ? withoutCrop(develop.settings) : mode === 'before' ? before : develop.settings}
          transport={transports.main}
          applyGeometry={!cropping}
          {geometry}
          padded={cropping}
          overlay={cropping ? cropOverlay : develop.maskOverlayVisible ? maskOverlay : undefined}
          overlayShape={cropping ? undefined : cropped}
          layout={mode === 'side' ? 'half' : 'full'}
          ontarget={(value) => (longEdge = value)}
          {onframe}
          onpick={develop.wbPicking ? (x, y) => void develop.pickWhiteBalance(x, y) : undefined}
        />
        {#if mode === 'before'}
          <span class="label">Before</span>
        {:else if mode === 'side'}
          <span class="label">After</span>
        {/if}
      </div>
      {#if comparing}
        <div class="pane before" class:split={mode === 'split'} style:--cut="{cut}px" data-testid="before-pane">
          <PreviewCanvas
            session={develop.session}
            settings={before}
            transport={transports.before}
            label="Develop preview, before"
            {longEdge}
          />
          {#if mode === 'side'}
            <span class="label">Before</span>
          {/if}
        </div>
      {/if}
      {#if mode === 'split'}
        <SplitDivider {content} split={develop.compareSplit} onsplit={(value) => develop.setCompareSplit(value)} />
      {/if}
    </div>
    <!-- The bar keeps its height in crop mode, so the preview box does not change size. -->
    <div class="bar">
      {#if !cropping}
        <CompareControl {mode} onmode={(value) => develop.setCompareMode(value)} />
      {/if}
    </div>
  {/if}
</div>

<style>
  .develop {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    background: var(--color-bg-center);
  }
  .views {
    position: relative;
    display: grid;
    flex: 1;
    min-height: 0;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
  }
  .side {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    column-gap: var(--space-2);
  }
  /* Both panes use one cell, except side by side. */
  .pane {
    position: relative;
    grid-area: 1 / 1;
    min-width: 0;
    min-height: 0;
  }
  .side .main {
    grid-column: 2;
  }
  /* Clicks go to the main canvas (neutral picker). */
  .before {
    pointer-events: none;
  }
  .split :global(canvas) {
    clip-path: inset(0 calc(100% - var(--cut)) 0 0);
  }
  .label {
    position: absolute;
    top: var(--space-2);
    left: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-sm);
    background: var(--color-bg-panel-raised);
    color: var(--color-text);
    font-size: var(--font-size-sm);
    pointer-events: none;
  }
  .bar {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: center;
    height: calc(var(--space-6) + var(--space-3));
  }
  .message {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 100%;
    margin: 0;
    padding: var(--space-5);
    color: var(--color-text-muted);
    font-size: var(--font-size-md);
  }
  .error {
    color: var(--color-danger);
  }
</style>
