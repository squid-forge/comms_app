import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_LIVE_CAPTION_CHARS,
  createLiveCaption,
  parseLiveCaption,
} from "./mediaCaption.ts";

test("live captions are bounded and strip bidi control characters", () => {
  assert.deepEqual(createLiveCaption("  hello\u202eevil  ", 1, "en-US"), {
    sequence: 1,
    text: "helloevil",
    language: "en-US",
  });
  assert.throws(() => createLiveCaption(" ", 2), /Enter a caption/);
  assert.equal(
    parseLiveCaption(
      { sequence: 3, text: "x".repeat(MAX_LIVE_CAPTION_CHARS + 1) },
      2,
    ),
    null,
  );
});

test("live captions reject stale order and malformed language tags", () => {
  assert.equal(parseLiveCaption({ sequence: 4, text: "old" }, 4), null);
  assert.equal(
    parseLiveCaption({ sequence: 5, text: "bad", language: "en_US" }, 4),
    null,
  );
  assert.deepEqual(
    parseLiveCaption({ sequence: 5, text: "Current", language: "en" }, 4),
    { sequence: 5, text: "Current", language: "en" },
  );
});
