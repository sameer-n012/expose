<!--
  The History panel of the Develop module: the undo steps of the active photo.
  A click on a row sets the settings of that state (see HistoryList).
-->
<script lang="ts">
  import type { DevelopStore } from '../../lib/stores/develop.svelte';
  import HistoryList from '../shared/HistoryList.svelte';

  interface Props {
    develop: DevelopStore;
  }

  let { develop }: Props = $props();

  const history = $derived(develop.history);
</script>

<details class="section" open>
  <summary>History</summary>
  {#if develop.photoId === null}
    <p class="note">No photo</p>
  {:else if history === null}
    <p class="note">No history</p>
  {:else}
    <HistoryList steps={history.steps} cursor={history.cursor} onjump={(index) => develop.historyJump(index)} />
  {/if}
</details>

<style>
  .section {
    border-bottom: 1px solid var(--color-border);
  }
  summary {
    padding: var(--space-3) var(--space-4);
    font-size: var(--font-size-sm);
    font-weight: var(--font-weight-strong);
    color: var(--color-text-muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    cursor: default;
  }
  .note {
    margin: 0;
    padding: 0 var(--space-4) var(--space-4);
    font-size: var(--font-size-sm);
    color: var(--color-text-muted);
  }
</style>
