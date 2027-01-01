<!--
  The import dialog (modal). The user chooses the source folder, the mode
  (Add, Copy, Move), and for Copy and Move the destination and the folder
  structure.

  Keyboard: Tab and Shift+Tab stay inside the dialog. Esc closes it. Enter
  starts Add or Copy. Enter does not start a Move, except on the focused
  start button itself. Key events do not leave the dialog, so shortcuts of
  the shell do not run behind it.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import type { ImportLayout, ImportMode } from '../../lib/import/types';
  import type { ImportStore } from '../../lib/stores/import.svelte';

  interface Props {
    store: ImportStore;
  }

  let { store }: Props = $props();

  let dialog: HTMLDivElement | undefined = $state();
  let startButton: HTMLButtonElement | undefined = $state();
  const form = $derived(store.form);
  const errors = $derived(store.errors);
  const canSubmit = $derived(Object.keys(errors).length === 0 && !store.busy);

  const MODES: ReadonlyArray<{ value: ImportMode; label: string; text: string }> = [
    { value: 'add', label: 'Add', text: 'Add the photos where they are. No file is copied.' },
    { value: 'copy', label: 'Copy', text: 'Copy the photos to a destination folder. The source files stay.' },
    { value: 'move', label: 'Move', text: 'Copy the photos to a destination folder, then remove the source files.' },
  ];
  const LAYOUTS: ReadonlyArray<{ value: ImportLayout; label: string }> = [
    { value: 'yearDay', label: 'Year and day (2024/2024-05-01)' },
    { value: 'yearMonth', label: 'Year and month (2024/2024-05)' },
    { value: 'day', label: 'Day (2024-05-01)' },
    { value: 'flat', label: 'One folder' },
  ];
  const START_LABELS: Readonly<Record<ImportMode, string>> = {
    add: 'Add photos',
    copy: 'Copy photos',
    move: 'Move photos',
  };

  const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), [href], [tabindex]:not([tabindex="-1"])';

  onMount(() => {
    const previous = document.activeElement;
    dialog?.querySelector<HTMLElement>('button')?.focus();
    return () => {
      // Give the focus back to the control that opened the dialog.
      if (previous instanceof HTMLElement) {
        previous.focus();
      }
    };
  });

  // The controls are disabled while an import runs. Keep the focus inside
  // the dialog, so that the keys do not reach the shell.
  $effect(() => {
    if (store.busy) {
      dialog?.focus();
    }
  });

  function onkeydown(event: KeyboardEvent): void {
    // Shell shortcuts must not run while the dialog is open.
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      store.closeDialog();
      return;
    }
    if (event.key === 'Enter') {
      onenter(event);
      return;
    }
    if (event.key !== 'Tab' || dialog === undefined) {
      return;
    }
    const items = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)];
    const first = items[0];
    const last = items[items.length - 1];
    if (first === undefined || last === undefined) {
      return;
    }
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !dialog.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  }

  function onenter(event: KeyboardEvent): void {
    // A button does its own action. A held key must not press it again.
    if (event.target instanceof HTMLButtonElement && !event.repeat) {
      return;
    }
    // Stop the implicit submit of the form.
    event.preventDefault();
    if (!event.repeat && form.mode !== 'move') {
      void store.submit();
    }
  }

  function onsubmit(event: SubmitEvent): void {
    event.preventDefault();
    // A Move needs the start button.
    if (form.mode !== 'move' || event.submitter === startButton) {
      void store.submit();
    }
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="backdrop" onclick={(e) => e.target === e.currentTarget && store.closeDialog()}>
  <div
    class="dialog"
    role="dialog"
    aria-modal="true"
    aria-labelledby="import-title"
    tabindex="-1"
    bind:this={dialog}
    {onkeydown}
  >
    <form {onsubmit}>
      <h2 id="import-title">Import</h2>

      <fieldset disabled={store.busy}>
        <legend>Source</legend>
        <div class="row">
          <button type="button" onclick={() => void store.chooseSource()}>Choose source folder…</button>
          <span class="path" data-testid="import-source" title={form.source}>
            {form.source === '' ? 'No folder chosen' : form.source}
          </span>
        </div>
        {#if form.source !== '' && errors.source !== undefined}
          <p class="error" role="alert">{errors.source}</p>
        {/if}
        <label class="check">
          <input type="checkbox" bind:checked={form.recursive} />
          Include subfolders
        </label>
      </fieldset>

      <fieldset disabled={store.busy}>
        <legend>Mode</legend>
        {#each MODES as mode (mode.value)}
          <label class="mode">
            <input
              type="radio"
              name="import-mode"
              value={mode.value}
              aria-labelledby="import-mode-{mode.value}"
              aria-describedby="import-mode-{mode.value}-text"
              checked={form.mode === mode.value}
              onchange={() => store.setMode(mode.value)}
            />
            <span>
              <span id="import-mode-{mode.value}">{mode.label}</span>
              <span class="hint" id="import-mode-{mode.value}-text">{mode.text}</span>
            </span>
          </label>
        {/each}
      </fieldset>

      {#if form.mode !== 'add'}
        <fieldset disabled={store.busy}>
          <legend>Destination</legend>
          <div class="row">
            <button type="button" onclick={() => void store.chooseDestination()}>Choose destination folder…</button>
            <span class="path" data-testid="import-destination" title={form.destination}>
              {form.destination === '' ? 'No folder chosen' : form.destination}
            </span>
          </div>
          {#if form.destination !== '' && errors.destination !== undefined}
            <p class="error" role="alert">{errors.destination}</p>
          {/if}
          <label class="row">
            Folder structure
            <select value={form.layout} onchange={(e) => (form.layout = e.currentTarget.value as ImportLayout)}>
              {#each LAYOUTS as layout (layout.value)}
                <option value={layout.value}>{layout.label}</option>
              {/each}
            </select>
          </label>
        </fieldset>
      {/if}

      {#if form.mode === 'move'}
        <p class="warning" role="alert" data-testid="import-move-warning">
          The original files are removed from the source folder after each copy is checked. They do not go to the
          Trash.
        </p>
      {/if}

      {#if store.error !== null}
        <p class="error" role="alert" data-testid="import-error">{store.error}</p>
      {/if}

      <div class="actions">
        <button type="button" onclick={() => store.closeDialog()}>{store.busy ? 'Close' : 'Cancel'}</button>
        <button type="submit" class="primary" disabled={!canSubmit} bind:this={startButton}>
          {START_LABELS[form.mode]}
        </button>
      </div>
    </form>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-toast);
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgb(0 0 0 / 55%);
  }
  .dialog {
    width: min(480px, 92vw);
    max-height: 92vh;
    overflow: auto;
    padding: var(--space-5);
    background: var(--color-bg-panel);
    border: 1px solid var(--color-border-strong);
    border-radius: var(--radius-md);
    font-size: var(--font-size-md);
  }
  h2 {
    margin: 0 0 var(--space-4);
    font-size: var(--font-size-xl);
  }
  fieldset {
    margin: 0 0 var(--space-4);
    padding: var(--space-3) var(--space-4);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
  }
  legend {
    padding: 0 var(--space-2);
    color: var(--color-text-muted);
    font-size: var(--font-size-sm);
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-4);
    margin: var(--space-3) 0;
  }
  .check,
  .mode {
    display: flex;
    gap: var(--space-3);
    margin: var(--space-3) 0;
  }
  .check {
    align-items: center;
  }
  .mode {
    align-items: flex-start;
  }
  .hint {
    display: block;
    color: var(--color-text-muted);
    font-size: var(--font-size-sm);
  }
  select,
  button {
    background: var(--color-bg-panel-raised);
    color: inherit;
    border: 1px solid var(--color-border-strong);
    border-radius: var(--radius-sm);
    padding: var(--space-2) var(--space-3);
    font: inherit;
  }
  button {
    cursor: pointer;
  }
  button:hover:not(:disabled) {
    background: var(--color-bg-hover);
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .primary {
    background: var(--color-accent);
    color: var(--color-text-on-accent);
  }
  .path {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--color-text-muted);
    direction: rtl;
    text-align: left;
  }
  .warning {
    margin: 0 0 var(--space-4);
    padding: var(--space-3) var(--space-4);
    border: 1px solid var(--color-danger);
    border-radius: var(--radius-sm);
  }
  .error {
    margin: var(--space-2) 0;
    color: var(--color-danger);
    font-size: var(--font-size-sm);
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-3);
  }
</style>
