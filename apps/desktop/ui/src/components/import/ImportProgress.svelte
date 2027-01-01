<!--
  Progress panel of a copy or move import: the count, the file name, and a
  Cancel button. The result shows as a toast. The shell places the panel.
-->
<script lang="ts">
  import type { ImportStore } from '../../lib/stores/import.svelte';

  interface Props {
    store: ImportStore;
  }

  let { store }: Props = $props();

  const percent = $derived(store.total === 0 ? 0 : Math.min(100, Math.round((store.done / store.total) * 100)));
</script>

{#if store.showsProgress}
  <div class="panel" role="status" aria-label="Import progress" data-testid="import-progress">
    <div class="line">
      <strong>{store.jobMode === 'move' ? 'Moving photos' : 'Copying photos'}</strong>
      <span data-testid="import-count-text">{store.done} / {store.total}</span>
      <button type="button" disabled={store.cancelling} onclick={() => void store.cancel()}>
        {store.cancelling ? 'Cancelling…' : 'Cancel'}
      </button>
    </div>
    <progress max="100" value={percent} aria-label="Import progress"></progress>
    <div class="file" data-testid="import-file" title={store.fileName}>{store.fileName}</div>
  </div>
{/if}

<style>
  .panel {
    width: 320px;
    padding: var(--space-4);
    background: var(--color-bg-panel-raised);
    border: 1px solid var(--color-border-strong);
    border-radius: var(--radius-md);
    font-size: var(--font-size-sm);
  }
  .line {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
  }
  progress {
    width: 100%;
    margin-top: var(--space-3);
  }
  .file {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--color-text-muted);
  }
  button {
    background: var(--color-bg-panel);
    color: inherit;
    border: 1px solid var(--color-border-strong);
    border-radius: var(--radius-sm);
    padding: var(--space-2) var(--space-3);
    font: inherit;
    cursor: pointer;
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
