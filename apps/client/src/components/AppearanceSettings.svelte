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
  export let customBase = "";
  export let customAccent = "";
  export let contrastMode: ContrastMode = DEFAULT_APPEARANCE.contrast;
  export let uiScale: UiScale = DEFAULT_APPEARANCE.scale;
  export let onappearancechange: () => void = () => {};

  $: isDefault =
    !customBase &&
    !customAccent &&
    themeMode === DEFAULT_APPEARANCE.theme &&
    accent === DEFAULT_APPEARANCE.accent &&
    contrastMode === DEFAULT_APPEARANCE.contrast &&
    uiScale === DEFAULT_APPEARANCE.scale;
  $: scaleOption =
    UI_SCALE_OPTIONS.find((option) => option.value === uiScale) ??
    UI_SCALE_OPTIONS[2];
  $: themeOption =
    THEME_OPTIONS.find((option) => option.value === themeMode) ??
    THEME_OPTIONS[0];

  function selectTheme(theme: ThemeMode) {
    themeMode = theme;
    customBase = "";
    onappearancechange();
  }

  function selectAccent(nextAccent: Accent) {
    accent = nextAccent;
    customAccent = "";
    onappearancechange();
  }

  function selectContrast(contrast: ContrastMode) {
    contrastMode = contrast;
    onappearancechange();
  }

  function selectScale(event: Event) {
    const index = Number((event.currentTarget as HTMLInputElement).value);
    uiScale = UI_SCALE_OPTIONS[index]?.value ?? DEFAULT_APPEARANCE.scale;
    onappearancechange();
  }

  function resetAppearance() {
    customBase = "";
    customAccent = "";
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
  description={`${customBase ? "Custom" : themeOption.label} theme · ${scaleOption.description}`}
  icon="palette"
  tone="appearance"
>
  <div class="appearance-content">
    <div class="appearance-heading">
      <h3>Theme, size, and color</h3>
      <button
        type="button"
        class="ghost reset-appearance"
        disabled={isDefault}
        onclick={resetAppearance}
      >
        Reset
      </button>
    </div>
    <p class="settings-help">These choices stay on this device.</p>

    <fieldset>
      <legend>Theme</legend>
      <div class="theme-options">
        {#each THEME_OPTIONS as option (option.value)}
          <button
            type="button"
            class="theme-option"
            class:active={!customBase && themeMode === option.value}
            aria-pressed={!customBase && themeMode === option.value}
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

    <div class="custom-color-row">
      <label for="custom-base">Base color</label>
      <input
        id="custom-base"
        type="color"
        value={customBase || "#202220"}
        oninput={(event) => {
          customBase = event.currentTarget.value;
          onappearancechange();
        }}
      />
      <button
        type="button"
        class="ghost"
        disabled={!customBase}
        onclick={() => {
          customBase = "";
          onappearancechange();
        }}
      >
        Use theme
      </button>
    </div>

    <fieldset>
      <legend>Interface size</legend>
      <div class="scale-control">
        <label for="interface-scale">
          {scaleOption.label} · {scaleOption.description}
        </label>
        <input
          id="interface-scale"
          type="range"
          min="0"
          max={UI_SCALE_OPTIONS.length - 1}
          step="1"
          value={UI_SCALE_OPTIONS.findIndex(
            (option) => option.value === uiScale,
          )}
          aria-label="Interface size"
          aria-valuetext={`${scaleOption.label}, ${scaleOption.description}`}
          oninput={selectScale}
        />
        <div class="scale-endpoints" aria-hidden="true">
          <span>75%</span><span>200%</span>
        </div>
      </div>
    </fieldset>

    <fieldset>
      <legend>Contrast</legend>
      <div class="segmented-options">
        <button
          type="button"
          class:active={contrastMode === "standard"}
          aria-pressed={contrastMode === "standard"}
          onclick={() => selectContrast("standard")}
        >
          Standard
        </button>
        <button
          type="button"
          class:active={contrastMode === "high"}
          aria-pressed={contrastMode === "high"}
          onclick={() => selectContrast("high")}
        >
          High contrast
        </button>
      </div>
    </fieldset>

    <fieldset>
      <legend>Highlight color</legend>
      <div class="accent-options">
        {#each ACCENT_OPTIONS as option (option.value)}
          <button
            type="button"
            class:active={!customAccent && accent === option.value}
            class={`accent-${option.value}`}
            aria-label={option.description}
            aria-pressed={!customAccent && accent === option.value}
            onclick={() => selectAccent(option.value)}
          >
            <span aria-hidden="true"></span>{option.label}
          </button>
        {/each}
      </div>
    </fieldset>
    <div class="custom-color-row">
      <label for="custom-accent">Accent color</label>
      <input
        id="custom-accent"
        type="color"
        value={customAccent || "#315e81"}
        oninput={(event) => {
          customAccent = event.currentTarget.value;
          onappearancechange();
        }}
      />
      <button
        type="button"
        class="ghost"
        disabled={!customAccent}
        onclick={() => {
          customAccent = "";
          onappearancechange();
        }}
      >
        Use preset
      </button>
    </div>
    <p class="settings-help">Accent shades adjust for readable text.</p>
  </div>
</SettingsGroup>

<style>
  .custom-color-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 44px auto;
    align-items: center;
    gap: 8px;
    margin-top: 12px;
    font-size: 0.72rem;
  }

  .custom-color-row input {
    width: 44px;
    height: 44px;
    padding: 4px;
    cursor: pointer;
  }

  .custom-color-row button {
    padding-inline: 8px;
    font-size: 0.7rem;
  }

  .appearance-heading {
    display: flex;
    align-items: center;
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
    min-height: 94px;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    justify-items: center;
    align-content: center;
    gap: 9px;
    padding: 8px;
    text-align: center;
  }

  .theme-preview {
    width: 34px;
    height: 34px;
    border: 1px solid color-mix(in srgb, var(--text) 20%, transparent);
    border-radius: 4px;
    box-shadow: inset 0 -10px 0 rgba(127, 127, 127, 0.18);
  }

  .theme-preview-system {
    background: linear-gradient(90deg, #202220 0 50%, #fafbf7 50%);
  }

  .theme-preview-dark {
    background: #202220;
  }

  .theme-preview-light {
    background: #fafbf7;
  }

  .theme-preview-midnight {
    background: #1d242c;
  }

  .theme-preview-forest {
    background: #222b23;
  }

  .theme-preview-aurora {
    background: #2b2530;
  }

  .theme-preview-sand {
    background: #f9f5e9;
  }

  .theme-preview-sunrise {
    background: #faf5f0;
  }

  .theme-preview-ocean {
    background: #183039;
  }
  .theme-preview-rose {
    background: #fff5f8;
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

  .scale-control label {
    display: block;
    color: var(--text);
    font-size: 0.74rem;
  }

  .scale-control input {
    width: 100%;
    min-height: 44px;
    margin: 0;
    padding: 0;
    accent-color: var(--accent);
  }

  .scale-endpoints {
    display: flex;
    justify-content: space-between;
    color: var(--muted);
    font-size: 0.66rem;
  }

  .theme-option.active,
  .segmented-options button.active,
  .accent-options button.active {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 9%, var(--raised));
    box-shadow: inset 3px 0 0 var(--accent);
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

  .accent-pink {
    --swatch: #edb6d4;
  }
  .accent-orange {
    --swatch: #edbc98;
  }
  .accent-green {
    --swatch: #b2d59a;
  }

  @media (max-width: 360px) {
    .theme-options,
    .accent-options {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
