<!--
  The Masks panel of the Develop module: the draw modes, the list of local
  masks, and the controls of the selected mask.

  A mask whose first shape has an unknown kind (made by a later version) shows
  in the list. Its adjustments work, but its shape cannot be edited here.
-->
<script lang="ts">
  import { GRADIENT_LABELS, SLIDER_LABELS } from '../../lib/develop/historyLabels';
  import {
    adjustmentsOf,
    editableShape,
    MASK_ADJUSTMENT_DEFAULTS,
    MASK_ADJUSTMENT_KEYS,
    MASK_ADJUSTMENT_RANGES,
    MASK_SHAPE_RANGES,
    MAX_MASK_NAME_CHARS,
    MAX_MASKS,
    type GradientKind,
    type Mask,
  } from '../../lib/develop/masks';
  import type { DevelopStore } from '../../lib/stores/develop.svelte';
  import SliderRow from './SliderRow.svelte';

  interface Props {
    develop: DevelopStore;
  }

  let { develop }: Props = $props();

  const masks = $derived(develop.masks);
  const full = $derived(masks.length >= MAX_MASKS);
  const selected = $derived(develop.selectedMask);
  const shape = $derived(selected === null ? null : editableShape(selected));
  const adjustments = $derived(selected === null ? MASK_ADJUSTMENT_DEFAULTS : adjustmentsOf(selected));
  const adjusted = $derived(MASK_ADJUSTMENT_KEYS.some((key) => adjustments[key] !== MASK_ADJUSTMENT_DEFAULTS[key]));

  const KINDS: readonly { readonly kind: GradientKind; readonly key: string }[] = [
    { kind: 'linear', key: 'M' },
    { kind: 'radial', key: 'Shift+M' },
  ];

  /** The id of the mask with the open name field, or null. */
  let renaming = $state<number | null>(null);

  function commitRename(mask: Mask, name: string): void {
    // Escape and Enter remove the field, which also gives a blur event.
    if (renaming === mask.id) {
      renaming = null;
      develop.renameMask(mask.id, name);
    }
  }

  function renameKey(event: KeyboardEvent & { currentTarget: HTMLInputElement }, mask: Mask): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitRename(mask, event.currentTarget.value);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      renaming = null;
    }
  }

  function focusInput(node: HTMLInputElement): void {
    node.focus();
    node.select();
  }
</script>

<details class="section" open>
  <summary>Masks</summary>
  <div class="body" role="group" aria-label="Local masks">
    <div class="actions">
      {#each KINDS as { kind, key } (kind)}
        <button
          type="button"
          aria-pressed={develop.maskTool === kind}
          title="Draw a {GRADIENT_LABELS[kind].toLowerCase()} on the photo ({key})"
          disabled={full || develop.settings === null || develop.frameSize === null}
          onclick={() => develop.toggleMaskTool(kind)}
        >
          {GRADIENT_LABELS[kind]}
        </button>
      {/each}
    </div>
    {#if full}
      <p class="note" role="status">A photo can have at most {MAX_MASKS} masks.</p>
    {:else if develop.maskTool === 'linear'}
      <p class="note" role="status">Drag on the photo, from the full effect to no effect. Esc cancels.</p>
    {:else if develop.maskTool === 'radial'}
      <p class="note" role="status">Drag on the photo, from the center outward. Shift gives a circle. Esc cancels.</p>
    {/if}

    {#if masks.length > 0}
      <ul aria-label="Masks">
        {#each masks as mask (mask.id)}
          <li class:selected={mask.id === develop.selectedMaskId}>
            <input
              type="checkbox"
              aria-label="Enable {mask.name}"
              title="Enable or disable this mask"
              checked={mask.enabled}
              onchange={(event) => develop.setMaskEnabled(mask.id, event.currentTarget.checked)}
            />
            {#if renaming === mask.id}
              <input
                class="rename"
                aria-label="Mask name"
                maxlength={MAX_MASK_NAME_CHARS}
                value={mask.name}
                use:focusInput
                onkeydown={(event) => renameKey(event, mask)}
                onblur={(event) => commitRename(mask, event.currentTarget.value)}
              />
            {:else}
              <button
                type="button"
                class="name"
                class:off={!mask.enabled}
                aria-pressed={mask.id === develop.selectedMaskId}
                title="Select this mask. Double-click renames it."
                onclick={() => develop.selectMask(mask.id)}
                ondblclick={() => (renaming = mask.id)}
              >
                {mask.name}
              </button>
              <button
                type="button"
                class="icon"
                aria-label="Rename {mask.name}"
                title="Rename"
                onclick={() => (renaming = mask.id)}>✎</button
              >
            {/if}
            <button
              type="button"
              class="icon"
              aria-label="Delete {mask.name}"
              title="Delete"
              onclick={() => develop.deleteMask(mask.id)}>×</button
            >
          </li>
        {/each}
      </ul>
      <label class="check">
        <input
          type="checkbox"
          checked={develop.maskAreaShown}
          onchange={() => develop.toggleMaskArea()}
        />
        Show mask area (O)
      </label>
    {/if}

    {#if selected !== null}
      <div role="group" aria-label="Settings of {selected.name}">
        {#if shape === null}
          <p class="note">This version cannot edit the shape of this mask.</p>
        {:else}
          <label class="check">
            <input type="checkbox" checked={shape.invert} onchange={() => develop.invertMask(selected.id)} />
            Invert
          </label>
          {#if shape.kind === 'radial'}
            <SliderRow
              label="Feather"
              value={shape.feather}
              {...MASK_SHAPE_RANGES.feather}
              onchange={(value) => develop.setMaskFeather(selected.id, value)}
              onreset={() => develop.resetMaskFeather(selected.id)}
            />
          {/if}
        {/if}
        {#each MASK_ADJUSTMENT_KEYS as key (key)}
          <SliderRow
            label={SLIDER_LABELS[key]}
            value={adjustments[key]}
            {...MASK_ADJUSTMENT_RANGES[key]}
            unit={key === 'exposure' ? 'EV' : ''}
            decimals={key === 'exposure' ? 2 : 0}
            dimmed={!selected.enabled}
            onchange={(value) => develop.setMaskAdjustment(selected.id, key, value)}
            onreset={() => develop.resetMaskAdjustment(selected.id, key)}
          />
        {/each}
        <div class="actions">
          <button type="button" disabled={!adjusted} onclick={() => develop.resetMaskAdjustments(selected.id)}>
            Reset adjustments
          </button>
          <button type="button" title="Hide the handles (Esc)" onclick={() => develop.selectMask(null)}>
            Close mask
          </button>
        </div>
      </div>
    {/if}
  </div>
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
  button {
    background: var(--color-bg-panel-raised);
    color: var(--color-text);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    padding: var(--space-1) var(--space-3);
    font-size: var(--font-size-sm);
  }
  button:disabled {
    opacity: 0.5;
  }
  .actions button[aria-pressed='true'] {
    border-color: var(--color-accent);
    color: var(--color-accent);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4);
  }
  .note {
    margin: 0;
    padding: 0 var(--space-4) var(--space-3);
    color: var(--color-text-muted);
    font-size: var(--font-size-sm);
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-4);
  }
  li.selected {
    background: var(--color-bg-hover);
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    border-color: transparent;
    background: none;
    text-align: left;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .off {
    color: var(--color-text-muted);
  }
  .icon {
    border-color: transparent;
    background: none;
    padding: var(--space-1) var(--space-2);
  }
  .rename {
    flex: 1;
    min-width: 0;
    padding: var(--space-1) var(--space-2);
    background: var(--color-bg-panel-raised);
    color: var(--color-text);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    font-size: var(--font-size-sm);
  }
  .check {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-4);
    font-size: var(--font-size-sm);
  }
</style>
