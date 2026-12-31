<!-- The four buttons of the before and after view. -->
<script lang="ts">
  import type { CompareMode } from '../../lib/develop/compare';

  interface Props {
    mode: CompareMode;
    onmode: (mode: CompareMode) => void;
  }

  let { mode, onmode }: Props = $props();

  const CHOICES: readonly { readonly mode: CompareMode; readonly label: string; readonly title: string }[] = [
    { mode: 'after', label: 'After', title: 'After' },
    { mode: 'before', label: 'Before', title: 'Before (\\)' },
    { mode: 'split', label: 'Split', title: 'Before and after split (Shift+Y)' },
    { mode: 'side', label: 'Side by side', title: 'Before and after side by side (Y)' },
  ];
</script>

<div class="control" role="group" aria-label="Before and after view">
  {#each CHOICES as choice (choice.mode)}
    <button
      type="button"
      title={choice.title}
      aria-pressed={mode === choice.mode}
      onclick={() => onmode(choice.mode)}
    >
      {choice.label}
    </button>
  {/each}
</div>

<style>
  .control {
    display: flex;
    gap: var(--space-1);
  }

  button {
    padding: var(--space-1) var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    background: var(--color-bg-panel);
    color: var(--color-text-muted);
    font-size: var(--font-size-sm);
    cursor: pointer;
  }

  button:hover {
    background: var(--color-bg-hover);
  }

  button[aria-pressed='true'] {
    background: var(--color-bg-active);
    color: var(--color-text);
  }
</style>
