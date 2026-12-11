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
  import { presetAccentColor, themeBaseColor } from "../lib/customAppearance";
  import SettingsGroup from "./SettingsGroup.svelte";

  export let themeMode: ThemeMode = DEFAULT_APPEARANCE.theme;
  export let systemPrefersDark = true;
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
  $: baseColor = customBase || themeBaseColor(themeMode, systemPrefersDark);
  $: accentColor = customAccent || presetAccentColor(accent, baseColor);

  function themePreview(theme: ThemeMode): string {
    if (theme !== "system") return themeBaseColor(theme, false);
    return `linear-gradient(90deg, ${themeBaseColor("dark", false)} 50%, ${themeBaseColor("light", false)} 50%)`;
  }

  function selectTheme(theme: ThemeMode) {
    if (themeMode === theme && !customBase) return;
    if (themeMode === theme && !customBase) return;
    themeMode = theme;
    customBase = "";
    onappearancechange();
  }

  function selectAccent(nextAccent: Accent) {
    if (accent === nextAccent && !customAccent) return;
    if (accent === nextAccent && !customAccent) return;
    accent = nextAccent;
    customAccent = "";
    onappearancechange();
  }

  function selectContrast(contrast: ContrastMode) {
    if (contrastMode === contrast) return;
    if (contrastMode === contrast) return;
    contrastMode = contrast;
    onappearancechange();
  }

  function selectScale(event: Event) {
    const index = Number((event.currentTarget as HTMLInputElement).value);
    uiScale = UI_SCALE_OPTIONS[index]?.value ?? DEFAULT_APPEARANCE.scale;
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
  title="Appearance"
  description={`${customBase ? "Custom" : themeOption.label} theme · ${scaleOption.description}`}
  icon="palette"
  tone="appearance"
>
  <div class="appearance-content">
    <fieldset>
      <legend>Interface size</legend>
      <div class="scale-control">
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
          aria-valuetext={scaleOption.description}
          oninput={selectScale}
          onchange={(event) => {
            selectScale(event);
            onappearancechange();
          }}
        />
        <label for="interface-scale" class="scale-value">
          {scaleOption.description}
        </label>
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
      <legend>Theme</legend>
      <div class="theme-options">
        {#each THEME_OPTIONS as option (option.value)}
          <button
            type="button"
            class="theme-option"
            class:active={!customBase && themeMode === option.value}
            aria-pressed={!customBase && themeMode === option.value}
            aria-label={option.label}
            aria-describedby={`appearance-theme-${option.value}`}
            title={option.description}
            onclick={() => selectTheme(option.value)}
          >
            <span
              class="theme-preview"
              style:--theme-preview={themePreview(option.value)}
              aria-hidden="true"
            ></span>
            <span class="option-copy">
              <strong>{option.label}</strong>
            </span>
            <span
              id={`appearance-theme-${option.value}`}
              class="visually-hidden"
            >
              {option.description}
            </span>
          </button>
        {/each}
      </div>
      <div class="custom-color">
        <label for="custom-base">Base color</label>
        <input
          id="custom-base"
          type="color"
          value={baseColor}
          oninput={(event) => (customBase = event.currentTarget.value)}
          onchange={(event) => {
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
    </fieldset>

    <fieldset>
      <legend>Highlight color</legend>
      <div class="accent-options">
        {#each ACCENT_OPTIONS as option (option.value)}
          <button
            type="button"
            class:active={!customAccent && accent === option.value}
            style:--swatch={presetAccentColor(option.value, baseColor)}
            aria-label={option.description}
            aria-pressed={!customAccent && accent === option.value}
            onclick={() => selectAccent(option.value)}
          >
            <span aria-hidden="true"></span>{option.label}
          </button>
        {/each}
      </div>
      <div class="custom-color">
        <label for="custom-accent">Accent color</label>
        <input
          id="custom-accent"
          type="color"
          value={accentColor}
          oninput={(event) => (customAccent = event.currentTarget.value)}
          onchange={(event) => {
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
    </fieldset>
    <div class="appearance-footer">
      <button
        type="button"
        class="ghost reset-appearance"
        disabled={isDefault}
        onclick={resetAppearance}
      >
        Reset appearance
      </button>
    </div>
  </div>
</SettingsGroup>

<style>
  .custom-color {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 6px;
    margin-top: 6px;
    font-size: 0.68rem;
  }

  .custom-color input {
    width: 32px;
    height: 32px;
    padding: 3px;
    cursor: pointer;
  }

  .custom-color button {
    padding-inline: 8px;
    font-size: 0.7rem;
  }

  .appearance-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
  }

  .reset-appearance {
    min-height: 30px;
    padding: 4px 8px;
    color: var(--muted);
    font-size: 0.7rem;
  }

  fieldset {
    min-width: 0;
    margin: 8px 0 0;
    padding: 0;
    border: 0;
  }

  legend {
    margin-bottom: 3px;
    color: var(--muted);
    font-size: 0.68rem;
    font-weight: 720;
    letter-spacing: 0.01em;
  }

  .theme-options {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 5px;
  }

  .theme-option {
    min-height: 46px;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    justify-items: center;
    align-content: center;
    gap: 3px;
    padding: 4px;
    text-align: center;
  }

  .theme-preview {
    background: var(--theme-preview);
    width: 24px;
    height: 24px;
    border: 1px solid color-mix(in srgb, var(--text) 20%, transparent);
    border-radius: 7px;
    box-shadow: inset 0 -8px 0 rgba(127, 127, 127, 0.18);
  }

  .option-copy,
  .option-copy strong {
    min-width: 0;
    display: block;
  }

  .option-copy strong {
    overflow: hidden;
    font-size: 0.72rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .segmented-options {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 5px;
  }

  .segmented-options button,
  .accent-options button,
  .custom-color button {
    min-height: 32px;
    padding-block: 4px;
  }

  .scale-control {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 8px;
  }

  .scale-control .scale-value {
    min-width: 0;
    display: block;
    color: var(--text);
    font-size: 0.72rem;
    white-space: nowrap;
  }

  .scale-control input {
    width: 100%;
    min-height: 32px;
    margin: 0;
    padding: 0;
    accent-color: var(--accent);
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
    gap: 6px;
  }

  .accent-options button {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding-inline: 6px;
    font-size: 0.66rem;
  }

  .accent-options button span {
    width: 10px;
    height: 10px;
    flex: 0 0 auto;
    border: 1px solid color-mix(in srgb, var(--swatch) 70%, var(--text));
    border-radius: 50%;
    background: var(--swatch);
  }

  @media (max-width: 360px) {
    .theme-options,
    .accent-options {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }

  /* Touch devices keep full-size targets despite the compact layout. */
  @media (pointer: coarse) {
    .theme-option,
    .segmented-options button,
    .accent-options button,
    .custom-color button,
    .reset-appearance {
      min-height: 44px;
    }

    .scale-control input {
      min-height: 44px;
    }

    .custom-color input {
      width: 44px;
      height: 44px;
    }
  }
</style>
