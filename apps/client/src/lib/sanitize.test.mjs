import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeDisplayName } from "./sanitize.ts";

test("sanitizeDisplayName strips bidi overrides and format characters", () => {
  // U+202E RIGHT-TO-LEFT OVERRIDE around "evil" would visually flip text.
  assert.equal(sanitizeDisplayName("alice\u202eevil"), "aliceevil");
  assert.equal(sanitizeDisplayName("bob\u2068hide\u2069"), "bobhide");
  assert.equal(sanitizeDisplayName("name\u200bhidden"), "namehidden");
});

test("sanitizeDisplayName removes control characters and collapses whitespace", () => {
  assert.equal(sanitizeDisplayName("a\u0000b\u0001c"), "abc");
  assert.equal(sanitizeDisplayName("  multiple   spaces  "), "multiple spaces");
});

test("sanitizeDisplayName preserves emoji (surrogate pairs)", () => {
  assert.equal(sanitizeDisplayName("alice\uD83D\uDE00"), "alice😀");
});

test("sanitizeDisplayName strips unpaired surrogate code units", () => {
  assert.equal(sanitizeDisplayName("alice\uD800admin\uDC00"), "aliceadmin");
});

test("sanitizeDisplayName trims and caps length by code point", () => {
  assert.equal(sanitizeDisplayName("   "), "");
  assert.equal(sanitizeDisplayName("x".repeat(100), 5), "xxxxx");
});
