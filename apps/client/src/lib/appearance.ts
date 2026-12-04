export type ThemeMode =
  | "system"
  | "dark"
  | "light"
  | "midnight"
  | "forest"
  | "aurora"
  | "sand"
  | "sunrise"
  | "ocean"
  | "rose";
export type ResolvedTheme = Exclude<ThemeMode, "system">;
export type Accent =
  | "purple"
  | "grey"
  | "red"
  | "blue"
  | "teal"
  | "amber"
  | "pink"
  | "orange"
  | "green";
export type ContrastMode = "standard" | "high";
export type UiScale =
  | "smallest"
  | "compact"
  | "comfortable"
  | "large"
  | "extra-large"
  | "very-large"
  | "maximum";

export interface AppearancePreferences {
  theme: ThemeMode;
  accent: Accent;
  contrast: ContrastMode;
  scale: UiScale;
  customBase?: string;
  customAccent?: string;
}

export interface AppearanceOption<T extends string> {
  value: T;
  label: string;
  description: string;
}

interface PreferenceReader {
  getItem(key: string): string | null;
}

interface PreferenceWriter {
  setItem(key: string, value: string): void;
}

const THEME_PREFERENCE_KEY = "secure-comms-theme";
const ACCENT_PREFERENCE_KEY = "secure-comms-accent";
const CONTRAST_PREFERENCE_KEY = "secure-comms-contrast";
const SCALE_PREFERENCE_KEY = "secure-comms-ui-scale";

export const DEFAULT_APPEARANCE: AppearancePreferences = {
  theme: "rose",
  accent: "purple",
  contrast: "standard",
  scale: "comfortable",
};

export const THEME_OPTIONS = [
  { value: "system", label: "System", description: "Match this device" },
  { value: "dark", label: "Dark", description: "Graphite surfaces" },
  { value: "light", label: "Light", description: "White and stone" },
  { value: "midnight", label: "Ink", description: "Blue black" },
  { value: "forest", label: "Pine", description: "Muted green" },
  { value: "aurora", label: "Plum", description: "Muted violet" },
  { value: "sand", label: "Paper", description: "Warm ivory" },
  { value: "sunrise", label: "Clay", description: "Warm grey" },
  { value: "ocean", label: "Ocean", description: "Deep turquoise" },
  { value: "rose", label: "Rose", description: "Soft pink" },
] as const satisfies readonly AppearanceOption<ThemeMode>[];

export const ACCENT_OPTIONS = [
  { value: "blue", label: "Blue", description: "Blue highlights" },
  { value: "purple", label: "Purple", description: "Purple highlights" },
  { value: "teal", label: "Teal", description: "Teal highlights" },
  { value: "amber", label: "Amber", description: "Amber highlights" },
  { value: "red", label: "Red", description: "Red highlights" },
  { value: "grey", label: "Slate", description: "Slate highlights" },
  { value: "pink", label: "Pink", description: "Pink highlights" },
  { value: "orange", label: "Orange", description: "Orange highlights" },
  { value: "green", label: "Green", description: "Green highlights" },
] as const satisfies readonly AppearanceOption<Accent>[];

export const UI_SCALE_OPTIONS = [
  { value: "smallest", label: "Smallest", description: "75%" },
  { value: "compact", label: "Compact", description: "90%" },
  { value: "comfortable", label: "Default", description: "100%" },
  { value: "large", label: "Large", description: "125%" },
  { value: "extra-large", label: "Extra large", description: "140%" },
  { value: "very-large", label: "Very large", description: "160%" },
  { value: "maximum", label: "Maximum", description: "200%" },
] as const satisfies readonly AppearanceOption<UiScale>[];

const THEMES = THEME_OPTIONS.map((option) => option.value);
const ACCENTS = ACCENT_OPTIONS.map((option) => option.value);
const CONTRAST_MODES: readonly ContrastMode[] = ["standard", "high"];
const UI_SCALES = UI_SCALE_OPTIONS.map((option) => option.value);

function includes<T extends string>(
  values: readonly T[],
  value: string | null,
): value is T {
  return value !== null && values.some((candidate) => candidate === value);
}

export function isHexColor(value: string | null | undefined): value is string {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}

export function readAppearance(store: PreferenceReader): AppearancePreferences {
  const theme = store.getItem(THEME_PREFERENCE_KEY);
  const accent = store.getItem(ACCENT_PREFERENCE_KEY);
  const contrast = store.getItem(CONTRAST_PREFERENCE_KEY);
  const scale = store.getItem(SCALE_PREFERENCE_KEY);
  const customBase = store.getItem("secure-comms-custom-base");
  const customAccent = store.getItem("secure-comms-custom-accent");
  return {
    ...(isHexColor(customBase) ? { customBase } : {}),
    ...(isHexColor(customAccent) ? { customAccent } : {}),
    theme: includes(THEMES, theme) ? theme : DEFAULT_APPEARANCE.theme,
    accent: includes(ACCENTS, accent) ? accent : DEFAULT_APPEARANCE.accent,
    contrast: includes(CONTRAST_MODES, contrast)
      ? contrast
      : DEFAULT_APPEARANCE.contrast,
    scale: includes(UI_SCALES, scale) ? scale : DEFAULT_APPEARANCE.scale,
  };
}

export function writeAppearance(
  store: PreferenceWriter,
  preferences: AppearancePreferences,
): void {
  store.setItem(THEME_PREFERENCE_KEY, preferences.theme);
  store.setItem(ACCENT_PREFERENCE_KEY, preferences.accent);
  store.setItem(CONTRAST_PREFERENCE_KEY, preferences.contrast);
  store.setItem(SCALE_PREFERENCE_KEY, preferences.scale);
  store.setItem(
    "secure-comms-custom-base",
    isHexColor(preferences.customBase) ? preferences.customBase : "",
  );
  store.setItem(
    "secure-comms-custom-accent",
    isHexColor(preferences.customAccent) ? preferences.customAccent : "",
  );
}

export function resolveTheme(
  theme: ThemeMode,
  systemPrefersDark: boolean,
): ResolvedTheme {
  if (theme !== "system") return theme;
  return systemPrefersDark ? "dark" : "light";
}
