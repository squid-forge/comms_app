import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_FILE_PRIVACY_PREFERENCES,
  FILE_PRIVACY_PREFERENCES_KEY,
  parseFilePrivacyPreferences,
  readFilePrivacyPreferences,
  writeFilePrivacyPreferences,
} from "./filePrivacy.ts";

test("file metadata removal defaults on and invalid storage fails safely", () => {
  assert.deepEqual(
    parseFilePrivacyPreferences(null),
    DEFAULT_FILE_PRIVACY_PREFERENCES,
  );
  assert.deepEqual(
    parseFilePrivacyPreferences("not-json"),
    DEFAULT_FILE_PRIVACY_PREFERENCES,
  );
  assert.equal(
    parseFilePrivacyPreferences('{"removeMetadataBeforeSending":"no"}')
      .removeMetadataBeforeSending,
    true,
  );
});

test("file privacy preferences round-trip through storage", () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  writeFilePrivacyPreferences(storage, {
    removeMetadataBeforeSending: false,
  });

  assert.equal(values.has(FILE_PRIVACY_PREFERENCES_KEY), true);
  assert.deepEqual(readFilePrivacyPreferences(storage), {
    removeMetadataBeforeSending: false,
  });
});
