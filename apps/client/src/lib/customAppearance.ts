import {
  isHexColor,
  resolveTheme,
  type Accent,
  type ThemeMode,
} from "./appearance.ts";

const panels = {
  dark: "#202220",
  light: "#fafbf7",
  midnight: "#1d242c",
  forest: "#222b23",
  aurora: "#2b2530",
  sand: "#f9f5e9",
  sunrise: "#faf5f0",
  ocean: "#183039",
  rose: "#fffbf9",
};
const controlSurfaces = {
  dark: ["#2b2d2a", "#262925"],
  light: ["#e7e9e2", "#eef0e8"],
  midnight: ["#2a333e", "#232d37"],
  forest: ["#303a30", "#29332a"],
  aurora: ["#3b323e", "#332c38"],
  sand: ["#e8e1d0", "#eee7d6"],
  sunrise: ["#e8dcd1", "#f0e5dc"],
  ocean: ["#24434c", "#1d3942"],
  rose: ["#f1e4e6", "#fcf6f4"],
};
const accents: Record<Accent, [string, string]> = {
  blue: ["#a2c0dc", "#315e81"],
  purple: ["#c3b2df", "#694687"],
  teal: ["#9acabd", "#276958"],
  amber: ["#d6be8b", "#765300"],
  red: ["#dda8a2", "#994333"],
  grey: ["#bcc4ba", "#53604c"],
  pink: ["#edb6d4", "#943a70"],
  orange: ["#edbc98", "#96451c"],
  green: ["#b2d59a", "#416b28"],
};

export function themeBaseColor(
  theme: ThemeMode,
  systemPrefersDark: boolean,
): string {
  return panels[resolveTheme(theme, systemPrefersDark)];
}

export function presetAccentColor(accent: Accent, base: string): string {
  return accents[accent][luminance(base) <= 0.179 ? 0 : 1];
}

function channels(color: string): number[] {
  return [1, 3, 5].map((index) => parseInt(color.slice(index, index + 2), 16));
}

function luminance(color: string): number {
  const values = channels(color).map((value) => {
    const channel = value / 255;
    return channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return values.reduce(
    (sum, value, index) => sum + value * ([0.2126, 0.7152, 0.0722][index] ?? 0),
    0,
  );
}

function contrast(first: string, second: string): number {
  const a = luminance(first),
    b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function mix(color: string, target: string, amount: number): string {
  const destination = channels(target);
  return (
    "#" +
    channels(color)
      .map((value, index) =>
        Math.round(value + ((destination[index] ?? 0) - value) * amount)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}

export function customAppearance(
  themeMode: ThemeMode,
  accent: Accent,
  customBase = "",
  customAccent = "",
): { theme: Exclude<ThemeMode, "system">; colors: Record<string, string> } {
  const base = isHexColor(customBase) ? customBase : "";
  const highlight = isHexColor(customAccent) ? customAccent : "";
  const theme = base
    ? luminance(base) <= 0.179
      ? "dark"
      : "light"
    : resolveTheme(themeMode, true);
  if (!base && !highlight) return { theme, colors: {} };
  const panel = base || panels[theme];
  const dark = luminance(panel) <= 0.179;
  const text = dark ? "#ffffff" : "#000000";
  const backing = dark ? "#000000" : "#ffffff";
  const variables: Record<string, string> = {};
  if (base) {
    variables["panel"] = panel;
    variables["bg"] = mix(panel, backing, 0.12);
    variables["workspace"] = variables["bg"];
    variables["soft"] = mix(panel, backing, 0.06);
    variables["raised"] = mix(panel, backing, 0.18);
    variables["surface-1"] = panel;
    variables["surface-2"] = mix(panel, backing, 0.1);
    variables["surface-3"] = variables["raised"];
    variables["text"] = text;
    variables["viewer-stage"] = variables["soft"];
    variables["media-stage"] = variables["soft"];
  }
  const selected = highlight || presetAccentColor(accent, panel);
  let readable = selected;
  // Keep accent text readable across the panel, controls, and message surfaces.
  const surfaces = base
    ? [panel, mix(panel, backing, 0.18), mix(panel, backing, 0.1)]
    : [panel, ...controlSurfaces[theme]];
  for (
    let step = 1;
    step <= 100 &&
    surfaces.some((surface) => contrast(readable, surface) < 4.5);
    step++
  ) {
    readable = mix(selected, text, step / 100);
  }
  variables["accent"] = readable;
  variables["on-accent"] = luminance(readable) <= 0.179 ? "#ffffff" : "#000000";
  return {
    theme,
    colors: variables,
  };
}
