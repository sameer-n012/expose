<!--
  The local mask tools over the preview image: the draw surface, the outline
  and the handles of the selected mask, and the red tint of the mask area.

  The parent places this element on the displayed image rect. All positions
  here are CSS pixels from the top left corner of that rect. `MaskView` maps
  them to the source frame, so the overlay follows crop, straighten, and flip.

  Each move starts again from the shape at pointer down, so the limits do not
  add up errors. One drag is one history step (see `beginMaskGesture`).
-->
<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { ScreenRect } from '../../lib/develop/cropView';
  import {
    applyMaskKey,
    areaSize,
    crossLine,
    dragHandle,
    drawnShape,
    handlePosition,
    MASK_HANDLES,
    MaskView,
    paintArea,
    type MaskHandle,
    type ScreenPoint,
  } from '../../lib/develop/maskGeometry';
  import { editableShape, gradientsOf, type GradientKind, type GradientShape } from '../../lib/develop/masks';
  import type { DevelopStore } from '../../lib/stores/develop.svelte';

  interface Props {
    develop: DevelopStore;
    /** The displayed image rect. Only its size is used. */
    content: ScreenRect;
  }

  let { develop, content }: Props = $props();

  let root: HTMLDivElement | undefined = $state();
  let areaCanvas: HTMLCanvasElement | undefined = $state();

  const local: ScreenRect = $derived({ x: 0, y: 0, width: content.width, height: content.height });
  const view = $derived.by(() => {
    const { crop, frameSize } = develop;
    return crop === null || frameSize === null ? null : new MaskView(crop, frameSize, local);
  });
  const tool = $derived(develop.maskTool);
  const mask = $derived(develop.selectedMask);
  const shape = $derived(mask === null ? null : editableShape(mask));
  const areaShapes = $derived(develop.maskAreaShown && mask !== null ? gradientsOf(mask) : null);
  const area = $derived(areaSize(local));

  /** Long enough to cross the preview; the preview box clips the lines. */
  const reach = $derived(4 * (content.width + content.height));

  const linear = $derived.by(() => {
    if (view === null || shape?.kind !== 'linear') {
      return null;
    }
    const start = view.toScreen(shape.start);
    const end = view.toScreen(shape.end);
    const middle = handlePosition(view, shape, 'move');
    return {
      start,
      end,
      limits: [crossLine(start, end, start, reach), crossLine(start, end, end, reach)],
      middle: crossLine(start, end, middle, reach),
    };
  });

  const radial = $derived.by(() => {
    if (view === null || shape?.kind !== 'radial') {
      return null;
    }
    const center = handlePosition(view, shape, 'move');
    const axis = handlePosition(view, shape, 'radiusX');
    const rx = shape.radius[0] * view.unit;
    const ry = shape.radius[1] * view.unit;
    return {
      center,
      rx,
      ry,
      turn: (Math.atan2(axis.y - center.y, axis.x - center.x) * 180) / Math.PI,
      /** The ellipse where the falloff starts, as a part of the radii. */
      inner: 1 - shape.feather / 100,
      side: handlePosition(view, shape, 'radiusY'),
      rotate: handlePosition(view, shape, 'rotate'),
    };
  });

  const LABELS: Readonly<Record<GradientKind, Readonly<Partial<Record<MaskHandle, string>>>>> = {
    linear: {
      start: 'Gradient start (full effect). Arrow keys move it, Shift for big steps',
      move: 'Gradient. Arrow keys move it, Shift for big steps',
      end: 'Gradient end (no effect). Arrow keys move it, Shift for big steps',
    },
    radial: {
      move: 'Gradient center. Arrow keys move it, Shift for big steps',
      radiusX: 'Gradient width. Arrow keys change it, Shift for big steps',
      radiusY: 'Gradient height. Arrow keys change it, Shift for big steps',
      rotate: 'Gradient rotation. Arrow keys turn it, Shift for big steps',
    },
  };

  /** The pixels of the area image. They are used again while the size stays. */
  let pixels = new Uint8ClampedArray(0);

  $effect(() => {
    if (areaCanvas === undefined || areaShapes === null || view === null || !(content.width > 0)) {
      return;
    }
    const { width, height } = area;
    // Setting the size clears the canvas, so do it only for a new size.
    if (areaCanvas.width !== width || areaCanvas.height !== height) {
      areaCanvas.width = width;
      areaCanvas.height = height;
    }
    const context = areaCanvas.getContext('2d');
    if (context === null) {
      return;
    }
    if (pixels.length !== width * height * 4) {
      pixels = new Uint8ClampedArray(width * height * 4);
    }
    paintArea(pixels, area, view, local, areaShapes);
    context.putImageData(new ImageData(pixels, width, height), 0, 0);
  });

  interface HandleDrag {
    readonly type: 'handle';
    readonly pointerId: number;
    readonly from: ScreenPoint;
    readonly id: number;
    readonly handle: MaskHandle;
    /** The shape at pointer down. */
    readonly shape: GradientShape;
  }
  interface DrawDrag {
    readonly type: 'draw';
    readonly pointerId: number;
    readonly from: ScreenPoint;
    readonly kind: GradientKind;
  }

  let drag: HandleDrag | DrawDrag | null = null;

  function position(event: PointerEvent): ScreenPoint {
    const rect = root?.getBoundingClientRect();
    return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) };
  }

  /** Common start of a drag. Returns false for another button, or while a drag runs. */
  function capture(event: PointerEvent): boolean {
    if (event.button !== 0 || drag !== null) {
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    const target = event.currentTarget;
    if (target instanceof Element && typeof target.setPointerCapture === 'function') {
      target.setPointerCapture(event.pointerId);
    }
    return true;
  }

  function startHandle(event: PointerEvent & { currentTarget: HTMLElement }, handle: MaskHandle): void {
    if (mask === null || shape === null || !capture(event)) {
      return;
    }
    // Not all web views focus a button on a click. The arrow keys need the focus.
    event.currentTarget.focus({ preventScroll: true });
    drag = { type: 'handle', pointerId: event.pointerId, from: position(event), id: mask.id, handle, shape };
    develop.beginMaskGesture();
  }

  function startDraw(event: PointerEvent): void {
    if (tool === null || !capture(event)) {
      return;
    }
    drag = { type: 'draw', pointerId: event.pointerId, from: position(event), kind: tool };
    develop.beginMaskDraw();
  }

  function move(event: PointerEvent): void {
    if (drag === null || event.pointerId !== drag.pointerId || view === null) {
      return;
    }
    const to = position(event);
    if (drag.type === 'draw') {
      // The store ignores the shapes after Escape ended the gesture.
      const next = drawnShape(view, drag.kind, drag.from, to, event.shiftKey);
      if (next !== null) {
        develop.drawMask(next);
      }
      return;
    }
    const next = dragHandle(view, drag.shape, drag.handle, drag.from, to);
    if (next !== null) {
      develop.setMaskShape(drag.id, next, drag.handle);
    }
  }

  function end(event: PointerEvent): void {
    if (drag === null || event.pointerId !== drag.pointerId) {
      return;
    }
    const { type } = drag;
    drag = null;
    if (type === 'handle') {
      develop.endMaskGesture();
    } else if (event.type === 'pointercancel') {
      develop.cancelMaskDraw();
    } else {
      develop.finishMaskDraw();
    }
  }

  /** Arrow keys change the shape. Other keys go on to the shortcut registry (Escape, Delete). */
  function onKey(event: KeyboardEvent, handle: MaskHandle): void {
    if (mask === null || shape === null || view === null || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    const next = applyMaskKey(view, shape, handle, event);
    if (next !== null) {
      event.preventDefault();
      develop.setMaskShape(mask.id, next, handle);
    }
  }

  onDestroy(() => {
    // Another tool can remove the overlay during a drag.
    if (drag?.type === 'handle') {
      develop.endMaskGesture();
    }
  });
</script>

{#snippet line(at: { x1: number; y1: number; x2: number; y2: number }, name: string)}
  <line class="shadow" {...at} />
  <line class={name} {...at} data-line={name} />
{/snippet}

<!-- Pointer moves arrive here from the element that has the pointer capture. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="mask-overlay"
  data-testid="mask-overlay"
  bind:this={root}
  onpointermove={move}
  onpointerup={end}
  onpointercancel={end}
>
  {#if areaShapes !== null}
    <canvas class="area" data-testid="mask-area" aria-hidden="true" bind:this={areaCanvas}></canvas>
  {/if}

  <svg aria-hidden="true">
    {#if linear !== null}
      {#each linear.limits as limit, index (index)}
        {@render line(limit, 'limit')}
      {/each}
      {@render line(linear.middle, 'middle')}
      {@render line({ x1: linear.start.x, y1: linear.start.y, x2: linear.end.x, y2: linear.end.y }, 'axis')}
    {:else if radial !== null}
      <g transform="translate({radial.center.x} {radial.center.y}) rotate({radial.turn})">
        <ellipse class="shadow" rx={radial.rx} ry={radial.ry} />
        <ellipse class="limit" data-testid="mask-ellipse" rx={radial.rx} ry={radial.ry} />
        {#if radial.inner > 0 && radial.inner < 1}
          <ellipse
            class="middle"
            data-testid="mask-feather-line"
            rx={radial.rx * radial.inner}
            ry={radial.ry * radial.inner}
          />
        {/if}
      </g>
      {#if tool === null}
        {@render line({ x1: radial.center.x, y1: radial.center.y, x2: radial.rotate.x, y2: radial.rotate.y }, 'axis')}
      {/if}
    {/if}
  </svg>

  {#if tool !== null}
    <!-- A gradient needs two points, so drawing has no keyboard form. The handles have one. -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="draw" data-testid="mask-draw" onpointerdown={startDraw}></div>
  {:else if shape !== null && view !== null}
    {#each MASK_HANDLES[shape.kind] as handle (handle)}
      {@const at = handlePosition(view, shape, handle)}
      <button
        type="button"
        class="handle {handle}"
        data-handle={handle}
        aria-label={LABELS[shape.kind][handle]}
        title={LABELS[shape.kind][handle]}
        style:left="{at.x}px"
        style:top="{at.y}px"
        onpointerdown={(event) => startHandle(event, handle)}
        onkeydown={(event) => onKey(event, handle)}
      ></button>
    {/each}
  {/if}
</div>

<style>
  /* Only the draw surface and the handles take the pointer. */
  .mask-overlay {
    position: absolute;
    inset: 0;
    touch-action: none;
    pointer-events: none;
  }

  .area,
  svg {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  svg {
    overflow: visible;
  }

  /* A gradient can start outside the photo. The preview box clips the surface. */
  .draw {
    position: absolute;
    inset: -100vmax;
    cursor: crosshair;
    pointer-events: auto;
    touch-action: none;
  }

  line,
  ellipse {
    fill: none;
    stroke: rgba(255, 255, 255, 0.9);
    stroke-width: 1;
  }
  .middle {
    stroke-dasharray: 5 4;
    opacity: 0.8;
  }
  .axis {
    opacity: 0.6;
  }
  .shadow {
    stroke: rgba(0, 0, 0, 0.4);
    stroke-width: 3;
  }

  .handle {
    position: absolute;
    width: 14px;
    height: 14px;
    margin: -7px 0 0 -7px;
    padding: 0;
    box-sizing: border-box;
    background: rgba(255, 255, 255, 0.95);
    border: 1px solid rgba(0, 0, 0, 0.6);
    border-radius: 50%;
    cursor: pointer;
    pointer-events: auto;
    touch-action: none;
  }
  .handle.move {
    background: var(--color-accent, #4c9aff);
    cursor: move;
  }
  .handle.rotate {
    cursor: grab;
  }
  .handle:focus-visible {
    outline: 2px solid var(--color-accent, #4c9aff);
    outline-offset: 2px;
  }
</style>
