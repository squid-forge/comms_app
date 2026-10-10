import assert from "node:assert/strict";
import test from "node:test";
import { customAppearance } from "./customAppearance.ts";

function luminance(color) {
  const values = [1, 3, 5]
    .map((index) => parseInt(color.slice(index, index + 2), 16) / 255)
    .map((value) =>
      value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
    );
  return values[0] * 0.2126 + values[1] * 0.7152 + values[2] * 0.0722;
}
function ratio(a, b) {
  const values = [luminance(a), luminance(b)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

test("presets remain unchanged and invalid colors cannot produce overrides", () => {
  assert.deepEqual(customAppearance("rose", "pink"), {
    theme: "rose",
    colors: {},
  });
  assert.deepEqual(customAppearance("rose", "blue", "invalid", "#123"), {
    theme: "rose",
    colors: {},
  });
});

test("custom foregrounds and accents remain readable across light and dark surfaces", () => {
  for (const base of [
    "#000000",
    "#ffffff",
    "#777777",
    "#ff0000",
    "#00ff00",
    "#0000ff",
    "#fff5f8",
    "#183039",
  ]) {
    for (const accent of [base, "#000000", "#ffffff", "#ff00ff", "#ffff00"]) {
      const { colors } = customAppearance("rose", "blue", base, accent);
      assert.equal(colors.panel, base);
      for (const surface of [
        colors.panel,
        colors.raised,
        colors["surface-2"],
      ]) {
        assert.ok(ratio(colors.text, surface) >= 4.5, `text on ${base}`);
        assert.ok(
          ratio(colors.accent, surface) >= 4.5,
          `accent ${accent} on ${base}`,
        );
      }
      assert.ok(ratio(colors["on-accent"], colors.accent) >= 4.5);
    }
  }
});
