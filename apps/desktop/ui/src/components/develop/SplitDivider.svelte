<!--
  The divider of the split view, with the "Before" and "After" labels. It
  sits on the displayed image rect. Only the divider takes pointer events,
  so a click on the image goes to the canvas below.
-->
<script lang="ts">
  import type { ScreenRect } from '../../lib/develop/cropView';
  import { splitAfterKey } from '../../lib/develop/compare';

  interface Props {
    /** The displayed image rect, relative to the offset parent of the divider. */
    content: ScreenRect;
    /** The position, `0..1` of the image width. */
    split: number;
    onsplit: (split: number) => void;
  }

  let { content, split, onsplit }: Props = $props();

  let area: HTMLDivElement | undefined = $state();
  let dragging: number | null = null;

  const percent = $derived(Math.round(split * 100));

  function drag(event: PointerEvent): void {
    if (dragging !== event.pointerId || area === undefined) {
      return;
    }
    const rect = area.getBoundingClientRect();
    if (rect.width > 0) {
      onsplit((event.clientX - rect.left) / rect.width);
    }
  }

  function start(event: PointerEvent & { currentTarget: HTMLDivElement }): void {
    if (event.button !== 0) {
      return;
    }
    // No text selection and no image drag. This also stops the focus, so set it.
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragging = event.pointerId;
  }

  function end(event: PointerEvent): void {
    if (dragging === event.pointerId) {
      dragging = null;
    }
  }

  function key(event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    const next = splitAfterKey(split, event.key, event.shiftKey);
    if (next === null) {
      return;
    }
    // The key belongs to the divider: no shortcut must see it.
    event.preventDefault();
    event.stopPropagation();
    onsplit(next);
  }
</script>

<div
  class="area"
  bind:this={area}
  style:left="{content.x}px"
  style:top="{content.y}px"
  style:width="{content.width}px"
  style:height="{content.height}px"
>
  <span class="label before">Before</span>
  <span class="label after">After</span>
  <div
    class="divider"
    role="slider"
    tabindex="0"
    aria-label="Before and after divider"
    aria-valuemin="0"
    aria-valuemax="100"
    aria-valuenow={percent}
    aria-valuetext="{percent} percent"
    style:left="{split * 100}%"
    onpointerdown={start}
    onpointermove={drag}
    onpointerup={end}
    onpointercancel={end}
    onlostpointercapture={end}
    onkeydown={key}
  ></div>
</div>

<style>
  .area {
    position: absolute;
    pointer-events: none;
  }

  /* A wide grab zone around a thin line. */
  .divider {
    position: absolute;
    top: 0;
    bottom: 0;
    width: var(--space-4);
    transform: translateX(-50%);
    cursor: col-resize;
    pointer-events: auto;
    touch-action: none;
  }

  .divider::after {
    content: '';
    position: absolute;
    top: 0;
    bottom: 0;
    left: calc(50% - 1px);
    width: 2px;
    background: var(--color-text);
  }

  .divider:focus-visible::after {
    background: var(--color-focus-ring);
  }

  .label {
    position: absolute;
    top: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-sm);
    background: var(--color-bg-panel-raised);
    color: var(--color-text);
    font-size: var(--font-size-sm);
  }

  .before {
    left: var(--space-2);
  }

  .after {
    right: var(--space-2);
  }
</style>
