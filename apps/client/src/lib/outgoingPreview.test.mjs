import assert from "node:assert/strict";
import test from "node:test";
import {
  createOutgoingPreview,
  isPreviewableMimeType,
  MAX_OUTGOING_PREVIEW_BYTES,
  previewMediaKind,
} from "./outgoingPreview.ts";

test("supported sender files receive a byte-identical local preview", () => {
  const file = { type: "audio/webm", size: 2048 };
  const preview = createOutgoingPreview(file, () => "blob:voice-preview");

  assert.deepEqual(preview, {
    previewUrl: "blob:voice-preview",
    previewBytes: 2048,
  });
  assert.equal(isPreviewableMimeType("audio/webm"), true);
});

test("parameterized recorder MIME types use their safe MIME essence", () => {
  const file = { type: "audio/webm;codecs=opus", size: 2048 };
  const preview = createOutgoingPreview(file, () => "blob:voice-preview");

  assert.equal(isPreviewableMimeType(file.type), true);
  assert.equal(preview.previewUrl, "blob:voice-preview");
  assert.equal(previewMediaKind(" AUDIO/WEBM; codecs=opus "), "audio");
  assert.equal(previewMediaKind("video/mp4"), "video");
  assert.equal(previewMediaKind("image/avif"), "image");
});

test("oversized and unsupported sender files do not allocate object URLs", () => {
  let allocations = 0;
  const create = () => {
    allocations += 1;
    return "blob:unexpected";
  };

  assert.equal(
    createOutgoingPreview(
      { type: "image/png", size: MAX_OUTGOING_PREVIEW_BYTES + 1 },
      create,
    ).previewUrl,
    "",
  );
  assert.equal(
    createOutgoingPreview(
      { type: "application/octet-stream", size: 20 },
      create,
    ).previewUrl,
    "",
  );
  assert.equal(allocations, 0);
  assert.equal(previewMediaKind("image/svg+xml"), "");
});
