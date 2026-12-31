<!--
  The rows of a History panel. Row 0 is the start state. A click or Enter on
  a row asks for that state. Rows after the current row are steps that can be
  redone.
-->
<script lang="ts">
  import { tick } from 'svelte';

  interface Props {
    /** The labels of the steps. */
    steps: readonly string[];
    cursor: number;
    onjump: (index: number) => void;
  }

  let { steps, cursor, onjump }: Props = $props();

  const rows = $derived(['Start', ...steps]);

  let list: HTMLElement | undefined = $state();

  // Keep the current row visible when the cursor or the step list changes.
  $effect(() => {
    void cursor;
    void rows.length;
    void tick().then(() => {
      list?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
    });
  });

  function onkeydown(event: KeyboardEvent, index: number): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onjump(index);
    }
  }
</script>

<div class="list" role="listbox" aria-label="History" bind:this={list}>
  {#each rows as name, index (index)}
    <div
      class="row"
      class:dim={index > cursor}
      role="option"
      tabindex="0"
      aria-selected={index === cursor}
      onclick={() => onjump(index)}
      onkeydown={(event) => onkeydown(event, index)}
    >
      {name}
    </div>
  {/each}
</div>

<style>
  .list {
    max-height: 14rem;
    overflow-y: auto;
    padding-bottom: var(--space-2);
  }
  .row {
    padding: var(--space-1) var(--space-4);
    font-size: var(--font-size-sm);
    cursor: default;
  }
  .row:hover {
    background: rgb(255 255 255 / 6%);
  }
  .row[aria-selected='true'] {
    background: rgb(255 255 255 / 12%);
    font-weight: var(--font-weight-strong);
  }
  .row.dim {
    color: var(--color-text-muted);
    opacity: 0.6;
  }
</style>
