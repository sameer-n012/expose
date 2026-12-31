<!--
  The History panel of the Editor: the undo steps of the active document.
  A click on a row undoes or redoes to that state (see HistoryList).
-->
<script lang="ts">
  import type { EditorStore } from '../../lib/stores/editor.svelte';
  import HistoryList from '../shared/HistoryList.svelte';

  interface Props {
    editor: EditorStore;
  }

  let { editor }: Props = $props();

  const history = $derived(editor.info?.history ?? null);
</script>

<details class="section" open>
  <summary>History</summary>
  {#if history === null}
    <p class="note">No document</p>
  {:else}
    <HistoryList steps={history.steps} cursor={history.cursor} onjump={(index) => editor.historyJump(index)} />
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
