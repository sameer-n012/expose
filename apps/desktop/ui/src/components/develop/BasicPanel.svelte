<!--
  The Basic panel of the Develop module: white balance and tone sliders.

  The sliders edit the settings of the active photo in the develop store.
  Without settings (no photo, or the settings still load) the controls are
  disabled.
-->
<script lang="ts">
  import {
    modeName,
    PRESET_NAMES,
    presetName,
    RANGES,
    sliderValue,
    TONE_KEYS,
    type PresetName,
    type SliderKey,
  } from '../../lib/develop/settings';
  import type { DevelopStore } from '../../lib/stores/develop.svelte';
  import SliderRow from './SliderRow.svelte';

  interface Props {
    develop: DevelopStore;
  }

  let { develop }: Props = $props();

  const settings = $derived(develop.settings);
  /** The select value: a mode, a known preset, or `preset` (unknown preset). */
  const choice = $derived(settings === null ? 'as_shot' : (presetName(settings) ?? modeName(settings)));
  const PRESET_LABELS: Readonly<Record<PresetName, string>> = {
    daylight: 'Daylight',
    cloudy: 'Cloudy',
    shade: 'Shade',
    tungsten: 'Tungsten',
    fluorescent: 'Fluorescent',
    flash: 'Flash',
  };
  const TONE_LABELS: Readonly<Record<(typeof TONE_KEYS)[number], string>> = {
    contrast: 'Contrast',
    highlights: 'Highlights',
    shadows: 'Shadows',
    whites: 'Whites',
    blacks: 'Blacks',
  };

  function value(key: SliderKey): number {
    if (settings === null) {
      return 0;
    }
    // White balance sliders show the effective values (as shot, preset, or custom).
    if (key === 'temperature' || key === 'tint') {
      return develop.whiteBalance?.[key] ?? 0;
    }
    return sliderValue(settings, key);
  }

  function onmode(event: Event & { currentTarget: HTMLSelectElement }): void {
    const next = event.currentTarget.value;
    const known = next === 'as_shot' || next === 'custom' ? next : PRESET_NAMES.find((name) => name === next);
    if (known !== undefined) {
      develop.setWhiteBalanceMode(known);
    }
  }
</script>

<details class="section" open>
  <summary>Basic</summary>
  <div class="body" role="group" aria-label="Basic develop settings">
    <div class="mode">
      <label for="wb-mode">White balance</label>
      <span class="controls">
        <select id="wb-mode" value={choice} disabled={settings === null} onchange={onmode}>
          <option value="as_shot">As shot</option>
          {#each PRESET_NAMES as name (name)}
            <option value={name}>{PRESET_LABELS[name]}</option>
          {/each}
          <option value="custom">Custom</option>
          {#if choice === 'preset'}<option value="preset" disabled>Preset</option>{/if}
        </select>
        <button
          type="button"
          aria-label="White balance picker"
          title="Pick a neutral color (W)"
          aria-pressed={develop.wbPicking}
          disabled={settings === null || develop.session === null}
          onclick={() => develop.toggleWbPicker()}
        >
          Pick
        </button>
      </span>
    </div>
    <SliderRow
      label="Temperature"
      value={value('temperature')}
      {...RANGES.temperature}
      unit="K"
      disabled={settings === null}
      onchange={(v) => develop.setSlider('temperature', v)}
      onreset={() => develop.resetSlider('temperature')}
    />
    <SliderRow
      label="Tint"
      value={value('tint')}
      {...RANGES.tint}
      disabled={settings === null}
      onchange={(v) => develop.setSlider('tint', v)}
      onreset={() => develop.resetSlider('tint')}
    />
    <SliderRow
      label="Exposure"
      value={value('exposure')}
      {...RANGES.exposure}
      unit="EV"
      decimals={2}
      disabled={settings === null}
      onchange={(v) => develop.setSlider('exposure', v)}
      onreset={() => develop.resetSlider('exposure')}
    />
    {#each TONE_KEYS as key (key)}
      <SliderRow
        label={TONE_LABELS[key]}
        value={value(key)}
        {...RANGES.tone}
        disabled={settings === null}
        onchange={(v) => develop.setSlider(key, v)}
        onreset={() => develop.resetSlider(key)}
      />
    {/each}
    <div class="actions">
      <button
        type="button"
        title="Automatic tone (Mod+U)"
        disabled={settings === null || develop.session === null || develop.autoToneBusy}
        onclick={() => void develop.autoTone()}
      >
        Auto
      </button>
      <button type="button" disabled={settings === null} onclick={() => develop.resetBasic()}>Reset</button>
    </div>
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
  .mode {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-2) var(--space-4);
    font-size: var(--font-size-sm);
  }
  select,
  button {
    background: var(--color-bg-panel-raised);
    color: var(--color-text);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    padding: var(--space-1) var(--space-3);
    font-size: var(--font-size-sm);
  }
  .controls,
  .actions {
    display: flex;
    gap: var(--space-2);
  }
  .actions {
    padding: var(--space-3) var(--space-4);
  }
  button[aria-pressed='true'] {
    border-color: var(--color-accent);
    color: var(--color-accent);
  }
  button:disabled {
    opacity: 0.5;
  }
</style>
