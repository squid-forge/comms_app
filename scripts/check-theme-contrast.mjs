import { readFile } from "node:fs/promises";
import {
  ACCENT_OPTIONS,
  THEME_OPTIONS,
} from "../apps/client/src/lib/appearance.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const stylesheet = await readFile(
  join(repositoryRoot, "apps/client/src/appearance.css"),
  "utf8",
);
const themeNames = THEME_OPTIONS.map((option) => option.value).filter(
  (theme) => theme !== "system",
);
const darkThemes = new Set(["dark", "midnight", "forest", "aurora", "ocean"]);
const accentNames = ACCENT_OPTIONS.map((option) => option.value);
const violations = [];
let minimumRatio = Number.POSITIVE_INFINITY;

for (const themeName of themeNames) {
  const theme = declarationsFor(`.app-shell[data-theme="${themeName}"]`);
  for (const surface of ["bg", "panel", "workspace"]) {
    checkContrast(
      `${themeName} text on ${surface}`,
      requiredColor(theme, "text", themeName),
      requiredColor(theme, surface, themeName),
    );
  }
  checkContrast(
    `${themeName} muted text on panel`,
    requiredColor(theme, "muted", themeName),
    requiredColor(theme, "panel", themeName),
  );
}

for (const accentName of accentNames) {
  const accent = declarationsFor(`.app-shell[data-accent="${accentName}"]`);
  const darkAccent = requiredColor(accent, "accent-dark", accentName);
  const lightAccent = requiredColor(accent, "accent-light", accentName);
  checkContrast(`${accentName} dark button label`, darkAccent, "#06111d");
  checkContrast(`${accentName} light button label`, lightAccent, "#ffffff");

  for (const themeName of themeNames) {
    const theme = declarationsFor(`.app-shell[data-theme="${themeName}"]`);
    checkContrast(
      `${accentName} text on ${themeName} panel`,
      darkThemes.has(themeName) ? darkAccent : lightAccent,
      requiredColor(theme, "panel", themeName),
    );
  }
}

if (violations.length > 0) {
  process.stderr.write(`${violations.join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(
    `Theme contrast baseline passed (minimum ${minimumRatio.toFixed(2)}:1).\n`,
  );
}

function declarationsFor(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = stylesheet.match(
    new RegExp(`${escaped}\\s*\\{([^}]+)\\}`, "u"),
  );
  if (!match) {
    violations.push(`Missing theme selector: ${selector}`);
    return new Map();
  }
  return new Map(
    [
      ...match[1].matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6}|#[0-9a-f]{3})\s*;/giu),
    ].map((declaration) => [declaration[1], expandHex(declaration[2])]),
  );
}

function expandHex(color) {
  if (color.length === 7) return color;
  return `#${[...color.slice(1)].map((channel) => channel.repeat(2)).join("")}`;
}

function requiredColor(declarations, property, owner) {
  const color = declarations.get(property);
  if (!color) {
    violations.push(`${owner} is missing a literal --${property} color`);
    return "#000000";
  }
  return color;
}

function checkContrast(label, foreground, background) {
  const ratio = contrastRatio(foreground, background);
  minimumRatio = Math.min(minimumRatio, ratio);
  if (ratio < 4.5) {
    violations.push(
      `${label}: ${foreground} on ${background} is ${ratio.toFixed(2)}:1; expected at least 4.5:1`,
    );
  }
}

function contrastRatio(first, second) {
  const [lighter, darker] = [luminance(first), luminance(second)].sort(
    (left, right) => right - left,
  );
  return (lighter + 0.05) / (darker + 0.05);
}

function luminance(hex) {
  const channels = hex
    .slice(1)
    .match(/../gu)
    .map((channel) => Number.parseInt(channel, 16) / 255)
    .map((channel) =>
      channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
    );
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
