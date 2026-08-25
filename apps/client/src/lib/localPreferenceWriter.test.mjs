import assert from "node:assert/strict";
import test from "node:test";
import {
  persistAppearancePreferences,
  persistFilePrivacyPreference,
} from "./localPreferenceWriter.ts";

test("preference writers persist values and describe privacy changes", () => {
  const values = new Map();
  const logs = [];
  const storage = { setItem: (key, value) => values.set(key, value) };
  persistAppearancePreferences(
    storage,
    {
      theme: "forest",
      accent: "teal",
      contrast: "high",
      scale: "large",
    },
    (entry) => logs.push(entry),
  );
  persistFilePrivacyPreference(storage, false, (entry) => logs.push(entry));

  assert.equal(values.get("secure-comms-theme"), "forest");
  assert.equal(
    JSON.parse(values.get("secure-comms-file-privacy-preferences"))
      .removeMetadataBeforeSending,
    false,
  );
  assert.equal(logs[0].message, "File metadata removal preference changed");
  assert.match(logs[0].detail, /cleaning disabled/u);
});

test("preference write failures become bounded software-log events", () => {
  const failure = new Error("storage unavailable");
  const logs = [];
  persistFilePrivacyPreference(
    { setItem: () => { throw failure; } },
    true,
    (entry) => logs.push(entry),
  );

  assert.deepEqual(logs, [
    {
      level: "warning",
      area: "preferences",
      message: "File privacy preferences could not be saved",
      detail: failure,
    },
  ]);
});
