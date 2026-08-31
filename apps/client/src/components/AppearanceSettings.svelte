<script lang="ts">
  import {
    ACCENT_OPTIONS,
    DEFAULT_APPEARANCE,
    THEME_OPTIONS,
    UI_SCALE_OPTIONS,
    type Accent,
    type ContrastMode,
    type ThemeMode,
    type UiScale,
  } from "../lib/appearance";
  import SettingsGroup from "./SettingsGroup.svelte";

  export let themeMode: ThemeMode = DEFAULT_APPEARANCE.theme;
  export let accent: Accent = DEFAULT_APPEARANCE.accent;
  export let contrastMode: ContrastMode = DEFAULT_APPEARANCE.contrast;
  export let uiScale: UiScale = DEFAULT_APPEARANCE.scale;
  export let onappearancechange: () => void = () => {};

  $: isDefault =
    themeMode === DEFAULT_APPEARANCE.theme &&
    accent === DEFAULT_APPEARANCE.accent &&
    contrastMode === DEFAULT_APPEARANCE.contrast &&
    uiScale === DEFAULT_APPEARANCE.scale;
  $: scaleIndex = Math.max(
    0,
    UI_SCALE_OPTIONS.findIndex((option) => option.value === uiScale),
  );
  $: scaleOption = UI_SCALE_OPTIONS[scaleIndex] ?? UI_SCALE_OPTIONS[2];
  $: themeOption =
    THEME_OPTIONS.find((option) => option.value === themeMode) ??
    THEME_OPTIONS[0];

  function selectTheme(theme: ThemeMode) {
    themeMode = theme;
    onappearancechange();
  }

  function selectAccent(nextAccent: Accent) {
    accent = nextAccent;
    onappearancechange();
  }

  function selectContrast(contrast: ContrastMode) {
    contrastMode = contrast;
    onappearancechange();
  }

  function selectScale(scale: UiScale) {
    uiScale = scale;
    onappearancechange();
  }

  function slideScale(event: Event) {
    const index = Number((event.currentTarget as HTMLInputElement).value);
    const option = UI_SCALE_OPTIONS[index];
    if (option) selectScale(option.value);
  }

  function resetAppearance() {
    ({
      theme: themeMode,
      accent,
      contrast: contrastMode,
      scale: uiScale,
    } = DEFAULT_APPEARANCE);
    onappearancechange();
  }
</script>

<SettingsGroup
  eyebrow="Appearance"
  title="Color and scale"
  description={`${themeOption.label} theme · ${scaleOption.description}`}
  icon="palette"
  tone="appearance"
>
  <div class="appearance-content">
    <div class="appearance-heading">
      <h3>Make the workspace yours</h3>
      <button
        type="button"
        class="ghost reset-appearance"
        disabled={isDefault}
        onclick={resetAppearance}>Reset</button
      >
    </div>
    <p class="settings-help">These choices stay on this device.</p>

    <fieldset>
      <legend>Theme</legend>
      <div class="theme-options">
        {#each THEME_OPTIONS as option (option.value)}
          <button
            type="button"
            class="theme-option"
            class:active={themeMode === option.value}
            aria-pressed={themeMode === option.value}
            onclick={() => selectTheme(option.value)}
          >
            <span
              class={`theme-preview theme-preview-${option.value}`}
              aria-hidden="true"
            ></span>
            <span class="option-copy">
              <strong>{option.label}</strong>
              <small>{option.description}</small>
            </span>
          </button>
        {/each}
      </div>
    </fieldset>

    <fieldset>
      <legend>Interface size</legend>
      <div class="scale-readout">
        <strong>{scaleOption.label}</strong>
        <output for="interface-size">{scaleOption.description}</output>
      </div>
      <input
        id="interface-size"
        class="size-slider"
        type="range"
        min="0"
        max={UI_SCALE_OPTIONS.length - 1}
        step="1"
        value={scaleIndex}
        aria-label="Interface size"
        aria-valuetext={`${scaleOption.label}, ${scaleOption.description}`}
        oninput={slideScale}
      />
      <div class="scale-limits" aria-hidden="true">
        <span>{UI_SCALE_OPTIONS[0].description}</span>
        <span>{UI_SCALE_OPTIONS.at(-1)?.description}</span>
      </div>
    </fieldset>

    <fieldset>
      <legend>Contrast</legend>
      <div class="segmented-options">
        <button
          type="button"
          class:active={contrastMode === "standard"}
          aria-pressed={contrastMode === "standard"}
          onclick={() => selectContrast("standard")}>Standard</button
        >
        <button
          type="button"
          class:active={contrastMode === "high"}
          aria-pressed={contrastMode === "high"}
          onclick={() => selectContrast("high")}>High contrast</button
        >
      </div>
    </fieldset>

    <fieldset>
      <legend>Highlight color</legend>
      <div class="accent-options">
        {#each ACCENT_OPTIONS as option (option.value)}
          <button
            type="button"
            class:active={accent === option.value}
            class={`accent-${option.value}`}
            aria-label={option.description}
            aria-pressed={accent === option.value}
            onclick={() => selectAccent(option.value)}
          >
            <span aria-hidden="true"></span>{option.label}
          </button>
        {/each}
      </div>
    </fieldset>
  </div>
</SettingsGroup>

<style>
  .appearance-heading {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
  }

  .appearance-heading h3 {
    margin: 0;
  }

  .reset-appearance {
    min-height: 30px;
    padding: 4px 8px;
    color: var(--muted);
    font-size: 0.7rem;
  }

  fieldset {
    min-width: 0;
    margin: 15px 0 0;
    padding: 0;
    border: 0;
  }

  legend {
    margin-bottom: 7px;
    color: var(--muted);
    font-size: 0.72rem;
    font-weight: 750;
  }

  .theme-options {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 7px;
  }

  .theme-option {
    min-height: 58px;
    display: grid;
    grid-template-columns: 34px minmax(0, 1fr);
    align-items: center;
    gap: 9px;
    padding: 8px;
    text-align: left;
  }

  .theme-preview {
    width: 34px;
    height: 34px;
    border: 1px solid color-mix(in srgb, var(--text) 20%, transparent);
    border-radius: 9px;
    box-shadow: inset 0 0 0 5px color-mix(in srgb, white 8%, transparent);
  }

  .theme-preview-system {
    background: linear-gradient(135deg, #101822 0 50%, #eef2f7 50%);
  }

  .theme-preview-dark {
    background: linear-gradient(135deg, #080d14, #223047);
  }

  .theme-preview-light {
    background: linear-gradient(135deg, #ffffff, #dce5ef);
  }

  .theme-preview-midnight {
    background: linear-gradient(135deg, #05091a, #172b52);
  }

  .theme-preview-forest {
    background: linear-gradient(135deg, #07120f, #244237);
  }

  .theme-preview-aurora {
    background: linear-gradient(135deg, #0a0718 5%, #713fb0 55%, #1599b9);
  }

  .theme-preview-sand {
    background: linear-gradient(135deg, #fffaf0, #dfcda9);
  }

  .theme-preview-sunrise {
    background: linear-gradient(135deg, #fff8f6 5%, #f29a83 58%, #c68ab9);
  }

  .option-copy,
  .option-copy strong,
  .option-copy small {
    min-width: 0;
    display: block;
  }

  .option-copy strong {
    overflow: hidden;
    font-size: 0.74rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .option-copy small {
    margin-top: 2px;
    color: var(--muted);
    font-size: 0.66rem;
  }

  .segmented-options {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 7px;
  }

  .scale-readout {
    display: flex;
    justify-content: space-between;
    color: var(--muted);
    font-size: 0.72rem;
  }

  .scale-readout strong {
    color: var(--text);
  }

  .size-slider {
    width: 100%;
    height: 34px;
    padding: 0;
    accent-color: var(--accent);
    cursor: pointer;
  }

  .scale-limits {
    display: flex;
    justify-content: space-between;
    color: var(--muted);
    font-size: 0.64rem;
  }

  .theme-option.active,
  .segmented-options button.active,
  .accent-options button.active {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 9%, var(--raised));
    box-shadow: 0 0 0 1px var(--accent);
  }

  .accent-options {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 7px;
  }

  .accent-options button {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding-inline: 6px;
    font-size: 0.69rem;
  }

  .accent-options button span {
    width: 10px;
    height: 10px;
    flex: 0 0 auto;
    border: 1px solid color-mix(in srgb, var(--swatch) 70%, var(--text));
    border-radius: 50%;
    background: var(--swatch);
  }

  .accent-blue {
    --swatch: #4da8ff;
  }

  .accent-purple {
    --swatch: #9b7cff;
  }

  .accent-teal {
    --swatch: #3bcaaa;
  }

  .accent-amber {
    --swatch: #eab052;
  }

  .accent-red {
    --swatch: #ef6672;
  }

  .accent-grey {
    --swatch: #8996a8;
  }

  @media (max-width: 360px) {
    .theme-options,
    .accent-options {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
