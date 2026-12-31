<!--
  The loupe image: the thumbnail of the photo (scaled to fit) while the
  preview session opens, then the preview canvas on top of it after the
  first presented frame. It shows the saved develop settings and never
  changes them. If the preview fails, the thumbnail stays and a note
  shows the reason.

  In 1:1 (see `LoupeZoomStore`), a second canvas shows a region of the
  full-resolution result, one canvas pixel per device pixel. Behind it, the
  fit frame is enlarged to the same place, so no empty area shows while a
  region loads. The size of the result comes with the first region, so the
  view stays in fit until then. A click zooms at the clicked point; a drag or
  the wheel pans.
-->
<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import type { Photo } from '../../lib/catalog';
  import { containRect, pointInFrame } from '../../lib/develop/cropView';
  import { fitCanvas, frameContext } from '../../lib/develop/draw';
  import type { RegionFrame } from '../../lib/develop/regionFrame';
  import { renderRegion, type FrameTransport } from '../../lib/develop/transport';
  import { LoupeStore, type LoupeApi } from '../../lib/library/loupe.svelte';
  import {
    anchorCenter,
    clampCenter,
    deviceSize,
    DRAG_THRESHOLD,
    enlargeTransform,
    imageOffset,
    isCovered,
    panCenter,
    photoPointAt,
    regionPosition,
    regionRequest,
    type Anchor,
    type Point,
    type Size,
  } from '../../lib/library/loupeZoom';
  import { LoupeZoomStore } from '../../lib/library/loupeZoomStore.svelte';
  import { RegionClient, type RegionFetch } from '../../lib/library/regionClient';
  import { thumbnailUrl } from '../../lib/library/thumbnail';
  import { describeError } from '../../lib/stores/toasts.svelte';
  import PreviewCanvas from '../develop/PreviewCanvas.svelte';

  /** The CSS pixels of one line of a wheel that scrolls in lines. */
  const WHEEL_LINE = 16;

  interface Props {
    photo: Photo;
    /** The zoom state. Read once, at creation. Default: a new one (fit). */
    zoom?: LoupeZoomStore;
    /** Test hook: the backend calls. */
    api?: LoupeApi;
    /** Test hook: the frame transport. */
    transport?: FrameTransport;
    /** Test hook: the region call. */
    fetchRegion?: RegionFetch;
  }

  let { photo, zoom: zoomProp, api, transport, fetchRegion }: Props = $props();

  // The store is made once; `api` is read once, at creation.
  const loupe = new LoupeStore(untrack(() => api));
  const zoom = untrack(() => zoomProp) ?? new LoupeZoomStore();
  let framePhoto: number | null = $state(null);
  let frameError: string | null = $state(null);
  /** The size of the last fit frame (only its aspect ratio is used). */
  let frameSize = $state.raw<Size | null>(null);
  /** The newest region and the session that made it. */
  let region = $state.raw<{ readonly session: number; readonly frame: RegionFrame } | null>(null);
  let regionError: string | null = $state(null);

  let root: HTMLDivElement | undefined = $state();
  let regionCanvas: HTMLCanvasElement | undefined = $state();
  /** The stage size in CSS pixels. */
  let stageCss = $state.raw<Size>({ width: 0, height: 0 });
  /** The position of the stage in the window, in CSS pixels. */
  let origin = $state.raw<Point>({ x: 0, y: 0 });
  let dpr = $state(currentDpr());
  /** A click whose center needs the result size, which is not known yet. */
  let anchor: Anchor | null = null;
  let overPhoto = $state(false);
  let dragging = $state(false);
  let press: { readonly id: number; readonly start: Point; readonly center: Point; moved: boolean } | null = null;

  function currentDpr(): number {
    return typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? devicePixelRatio : 1;
  }

  const stage = $derived(deviceSize(stageCss, dpr));
  const current = $derived(
    region !== null && loupe.session !== null && region.session === loupe.session.session ? region.frame : null,
  );
  const output = $derived<Size | null>(
    current === null ? null : { width: current.outputWidth, height: current.outputHeight },
  );
  const offset = $derived(output === null ? null : imageOffset(zoom.center, stage, output));
  /** True if the 1:1 view shows. */
  const enlarged = $derived(zoom.zoomed && offset !== null && stage.width > 0 && stage.height > 0);
  const fit = $derived(containRect(stageCss.width, stageCss.height, frameSize?.width ?? 0, frameSize?.height ?? 0));
  const frameTransform = $derived(
    enlarged && offset !== null && output !== null ? enlargeTransform(fit, offset, output, dpr) : 'none',
  );
  const regionPlace = $derived(
    current === null || offset === null ? null : regionPosition(current, offset, origin, dpr),
  );

  const client = new RegionClient({
    fetch: (session, settings, request) => (untrack(() => fetchRegion) ?? renderRegion)(session, settings, request),
    onRegion: (frame, session) => {
      region = { session, frame };
      regionError = null;
      if (anchor !== null) {
        zoom.center = anchorCenter(anchor, stage, { width: frame.outputWidth, height: frame.outputHeight });
        anchor = null;
      }
      // Replaces a waiting request that the new region or center made old.
      requestRegion();
    },
    onError: (error) => {
      regionError = describeError(error);
      // The fit view stays usable. A new zoom tries again.
      zoom.fit();
      client.cancel();
      client.forget();
    },
  });

  /** Requests the region that the view needs now, if the drawn one does not cover it. */
  function requestRegion(): void {
    const session = loupe.session?.session ?? null;
    client.setSource(session, loupe.settings);
    if (!zoom.zoomed || session === null || stage.width <= 0 || stage.height <= 0) {
      client.cancel();
      return;
    }
    // Without a region (new session or settings) the size of the result is not known.
    const drawnRegion = region !== null && region.session === session ? region.frame : null;
    if (drawnRegion === null) {
      client.request(regionRequest(zoom.center, stage));
      return;
    }
    const size = { width: drawnRegion.outputWidth, height: drawnRegion.outputHeight };
    if (isCovered(drawnRegion, imageOffset(zoom.center, stage, size), stage, size)) {
      client.cancel();
    } else {
      client.request(regionRequest(clampCenter(zoom.center, stage, size), stage));
    }
  }

  $effect(() => {
    // All that a request depends on.
    void [zoom.zoomed, zoom.center, stage.width, stage.height, loupe.session, loupe.settings];
    untrack(requestRegion);
  });

  $effect(() => {
    if (zoom.zoomed) {
      regionError = null;
    } else {
      anchor = null;
      press = null;
      dragging = false;
    }
  });

  $effect(() => {
    const id = photo.id;
    framePhoto = null;
    frameError = null;
    frameSize = null;
    region = null;
    regionError = null;
    anchor = null;
    press = null;
    dragging = false;
    untrack(() => void loupe.show(id));
  });

  $effect(() => {
    if (current === null || regionCanvas === undefined) {
      return;
    }
    const context = frameContext(regionCanvas);
    if (context === null) {
      regionError = 'the web view gave no 2D context';
      return;
    }
    fitCanvas(regionCanvas, current.width, current.height);
    context.putImageData(new ImageData(current.pixels, current.width, current.height), 0, 0);
  });

  function measure(): void {
    if (root === undefined) {
      return;
    }
    const width = root.clientWidth;
    const height = root.clientHeight;
    if (width !== stageCss.width || height !== stageCss.height) {
      stageCss = { width, height };
    }
    const rect = root.getBoundingClientRect();
    if (rect.left !== origin.x || rect.top !== origin.y) {
      origin = { x: rect.left, y: rect.top };
    }
    dpr = currentDpr();
  }

  $effect(() => {
    if (root === undefined) {
      return;
    }
    untrack(measure);
    const update = (): void => measure();
    window.addEventListener('resize', update);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(root);
    return () => {
      window.removeEventListener('resize', update);
      observer?.disconnect();
    };
  });

  // A move to a screen with another pixel ratio does not always resize.
  $effect(() => {
    if (typeof matchMedia !== 'function') {
      return;
    }
    const query = matchMedia(`(resolution: ${dpr}dppx)`);
    const update = (): void => measure();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  });

  // Not `onwheel`: the listener must not be passive, to stop the page scroll.
  $effect(() => {
    const element = root;
    if (element === undefined) {
      return;
    }
    element.addEventListener('wheel', onwheel, { passive: false });
    return () => element.removeEventListener('wheel', onwheel);
  });

  onDestroy(() => {
    client.dispose();
    loupe.dispose();
  });

  function onwheel(event: WheelEvent): void {
    if (!enlarged || output === null) {
      return;
    }
    event.preventDefault();
    const unit = event.deltaMode === 1 ? WHEEL_LINE : 1;
    const delta = { x: -event.deltaX * unit * dpr, y: -event.deltaY * unit * dpr };
    zoom.center = panCenter(zoom.center, delta, stage, output);
  }

  /** The pointer position in the stage, in CSS pixels. */
  function position(event: PointerEvent): Point {
    const rect = root?.getBoundingClientRect();
    return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) };
  }

  /** The point of the photo (`0..1`) at a stage position, or null beside the photo. */
  function photoPoint(at: Point): Point | null {
    if (enlarged && offset !== null && output !== null) {
      return photoPointAt({ x: at.x * dpr, y: at.y * dpr }, offset, output);
    }
    if (frameSize === null) {
      return null;
    }
    return pointInFrame(stageCss, frameSize, at.x, at.y);
  }

  function onpointerdown(event: PointerEvent): void {
    if (event.button !== 0) {
      return;
    }
    measure();
    press = { id: event.pointerId, start: position(event), center: zoom.center, moved: false };
    root?.setPointerCapture?.(event.pointerId);
  }

  function onpointermove(event: PointerEvent): void {
    const at = position(event);
    overPhoto = photoPoint(at) !== null;
    if (press === null || press.id !== event.pointerId) {
      return;
    }
    const dx = at.x - press.start.x;
    const dy = at.y - press.start.y;
    press.moved ||= Math.hypot(dx, dy) > DRAG_THRESHOLD;
    if (press.moved && enlarged && output !== null) {
      dragging = true;
      zoom.center = panCenter(press.center, { x: dx * dpr, y: dy * dpr }, stage, output);
    }
  }

  function onpointerup(event: PointerEvent): void {
    if (press === null || press.id !== event.pointerId) {
      return;
    }
    const at = position(event);
    const moved = press.moved || Math.hypot(at.x - press.start.x, at.y - press.start.y) > DRAG_THRESHOLD;
    endPress();
    if (moved) {
      return;
    }
    const point = photoPoint(at);
    if (zoom.zoomed) {
      // While the first region loads, the fit photo shows: any point on it goes back.
      if (point !== null) {
        zoom.fit();
      }
    } else if (point !== null) {
      zoomAt(point, { x: at.x * dpr, y: at.y * dpr });
    }
  }

  function zoomAt(point: Point, pointer: Point): void {
    const clicked = { u: point, pointer };
    if (output === null) {
      anchor = clicked;
      zoom.zoom(point);
    } else {
      zoom.zoom(anchorCenter(clicked, stage, output));
    }
  }

  function endPress(): void {
    press = null;
    dragging = false;
  }

  const drawn = $derived(framePhoto !== null && framePhoto === loupe.photoId);
  const reason = $derived(loupe.error ?? frameError ?? regionError);
</script>

<!-- The keyboard forms of the zoom are the `Z` shortcut and the toolbar. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="loupe-image"
  class:zoom-in={!zoom.zoomed && overPhoto}
  class:zoom-out={zoom.zoomed && overPhoto}
  class:dragging
  data-testid="loupe-image"
  bind:this={root}
  {onpointerdown}
  {onpointermove}
  {onpointerup}
  onpointercancel={endPress}
>
  <img
    class="thumb"
    class:hidden={enlarged}
    src={thumbnailUrl(photo)}
    alt={photo.fileName}
    draggable="false"
    data-testid="loupe-thumbnail"
  />
  {#if loupe.settings !== null && loupe.session !== null}
    <div class="canvas" class:hidden={!drawn} style:transform={frameTransform} data-testid="loupe-canvas">
      <PreviewCanvas
        session={loupe.session}
        settings={loupe.settings}
        {...transport === undefined ? {} : { transport }}
        onframe={(event) => {
          framePhoto = loupe.photoId;
          frameSize = { width: event.frame.width, height: event.frame.height };
          measure();
        }}
        onerror={(error) => (frameError = describeError(error))}
      />
    </div>
  {/if}
  <canvas
    bind:this={regionCanvas}
    class="region"
    class:hidden={!enlarged}
    style:width="{(current?.width ?? 0) / dpr}px"
    style:height="{(current?.height ?? 0) / dpr}px"
    style:transform={regionPlace === null ? 'none' : `translate(${regionPlace.x}px, ${regionPlace.y}px)`}
    data-testid="loupe-region"
  ></canvas>
  {#if reason !== null}
    <p class="note" role="status" data-testid="loupe-error">The preview could not be shown: {reason}</p>
  {/if}
</div>

<style>
  .loupe-image {
    position: relative;
    width: 100%;
    height: 100%;
    min-height: 0;
    overflow: hidden;
    touch-action: none;
  }
  .zoom-in {
    cursor: zoom-in;
  }
  .zoom-out {
    cursor: zoom-out;
  }
  .dragging {
    cursor: grabbing;
  }
  .thumb {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  .canvas {
    position: absolute;
    inset: 0;
    transform-origin: 0 0;
  }
  .region {
    position: absolute;
    top: 0;
    left: 0;
    transform-origin: 0 0;
  }
  .hidden {
    visibility: hidden;
  }
  .note {
    position: absolute;
    left: var(--space-3);
    bottom: var(--space-3);
    margin: 0;
    font-size: var(--font-size-sm);
    color: var(--color-danger);
  }
</style>
