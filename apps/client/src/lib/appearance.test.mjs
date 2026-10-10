import assert from "node:assert/strict";
import test from "node:test";
import {
  ACCENT_OPTIONS,
  THEME_OPTIONS,
  DEFAULT_APPEARANCE,
  readAppearance,
  resolveTheme,
  writeAppearance,
} from "./appearance.ts";

function memoryStore(entries = {}) {
  const values = new Map(Object.entries(entries));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    values,
  };
}

test("appearance preferences accept supported values", () => {
  const store = memoryStore({
    "secure-comms-theme": "dark",
    "secure-comms-accent": "purple",
    "secure-comms-contrast": "high",
    "secure-comms-ui-scale": "large",
  });

  assert.deepEqual(readAppearance(store), {
    theme: "dark",
    accent: "purple",
    contrast: "high",
    scale: "large",
  });
});

test("appearance preferences retain the expanded extra-large size", () => {
  const store = memoryStore({
    "secure-comms-theme": "dark",
    "secure-comms-accent": "blue",
    "secure-comms-contrast": "standard",
    "secure-comms-ui-scale": "extra-large",
  });

  assert.equal(readAppearance(store).scale, "extra-large");
});

test("appearance preferences retain both ends of the 75 to 200 percent range", () => {
  const smallest = memoryStore({ "secure-comms-ui-scale": "smallest" });
  const maximum = memoryStore({ "secure-comms-ui-scale": "maximum" });

  assert.equal(readAppearance(smallest).scale, "smallest");
  assert.equal(readAppearance(maximum).scale, "maximum");
});

test("appearance preferences reject unsupported persisted values", () => {
  const store = memoryStore({
    "secure-comms-theme": "neon",
    "secure-comms-accent": "invisible",
    "secure-comms-contrast": "maximum",
    "secure-comms-ui-scale": "tiny",
  });

  assert.deepEqual(readAppearance(store), DEFAULT_APPEARANCE);
});

test("appearance preferences round trip and system theme resolves", () => {
  const store = memoryStore();
  writeAppearance(store, {
    theme: "system",
    accent: "red",
    contrast: "standard",
    scale: "compact",
  });

  assert.deepEqual(readAppearance(store), {
    theme: "system",
    accent: "red",
    contrast: "standard",
    scale: "compact",
  });
  assert.equal(resolveTheme("system", true), "dark");
  assert.equal(resolveTheme("system", false), "light");
  assert.equal(resolveTheme("dark", false), "dark");
  assert.equal(resolveTheme("midnight", false), "midnight");
});

test("legacy appearance preferences receive the default UI scale", () => {
  const store = memoryStore({
    "secure-comms-theme": "forest",
    "secure-comms-accent": "teal",
    "secure-comms-contrast": "standard",
  });

  assert.deepEqual(readAppearance(store), {
    theme: "forest",
    accent: "teal",
    contrast: "standard",
    scale: "comfortable",
  });
});

test("every offered theme and accent survives saved preference round trips", () => {
  for (const theme of THEME_OPTIONS) {
    for (const accent of ACCENT_OPTIONS) {
      const store = memoryStore();
      const expected = {
        ...DEFAULT_APPEARANCE,
        theme: theme.value,
        accent: accent.value,
      };
      writeAppearance(store, expected);
      assert.deepEqual(readAppearance(store), expected);
    }
  }
});

test("custom colors persist, reject malformed input, and clear with presets", () => {
  const store = memoryStore();
  const custom = {
    ...DEFAULT_APPEARANCE,
    customBase: "#fff5f8",
    customAccent: "#AABBCC",
  };
  writeAppearance(store, custom);
  assert.deepEqual(readAppearance(store), custom);
  writeAppearance(store, {
    ...custom,
    customBase: "red;--text:transparent",
    customAccent: "#abc",
  });
  assert.deepEqual(readAppearance(store), DEFAULT_APPEARANCE);
  writeAppearance(store, custom);
  writeAppearance(store, DEFAULT_APPEARANCE);
  assert.deepEqual(readAppearance(store), DEFAULT_APPEARANCE);
});
