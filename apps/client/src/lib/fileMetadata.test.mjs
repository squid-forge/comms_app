import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanEmbeddedImageMetadata,
  cleanFileName,
  cleanMimeType,
  metadataReportSummary,
  prepareFileForSend,
  sentMetadataStatus,
} from "./fileMetadata.ts";

test("transport metadata removes paths, controls, bidi overrides, and unsafe MIME values", () => {
  assert.equal(
    cleanFileName("../private/\u202esecret\u0000 photo.jpg"),
    "secret photo.jpg",
  );
  assert.equal(cleanFileName(".."), "shared-file");
  assert.equal(cleanMimeType(" Audio/WEBM;Codecs=Opus "), "audio/webm");
  assert.equal(
    cleanMimeType("text/plain\nx-secret: value"),
    "application/octet-stream",
  );
});

test("JPEG cleaning removes application metadata, thumbnails, and comments", () => {
  const source = bytes(
    "ff d8",
    "ff e0 00 04 4a 46",
    "ff e1 00 06 45 58 49 46",
    "ff fe 00 05 47 50 53",
    "ff da 00 02 11 ff 00 22",
    "ff d9",
  );
  const cleaned = cleanEmbeddedImageMetadata(source, "image/jpeg");

  assert.deepEqual(
    [...cleaned.bytes],
    [...bytes("ff d8", "ff da 00 02 11 ff 00 22", "ff d9")],
  );
  assert.equal(cleaned.removedBytes, 21);
  assert.equal(cleaned.removedItems, 3);
  assert.deepEqual(cleaned.removedTypes, [
    "APP0/JFIF metadata",
    "EXIF",
    "comment",
  ]);
  assert.equal(cleaned.cleaner, "Built-in JPEG segment cleaner");
});

test("PNG cleaning drops text, EXIF, timestamps, and unknown ancillary chunks", () => {
  const source = concatenate([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", new Uint8Array(13)),
    pngChunk("tEXt", new TextEncoder().encode("Author=Alice")),
    pngChunk("aaAA", new Uint8Array([1, 2, 3])),
    pngChunk("IDAT", new Uint8Array([9, 8, 7])),
    pngChunk("IEND", new Uint8Array()),
  ]);
  const cleaned = cleanEmbeddedImageMetadata(source, "image/png");
  const output = new TextDecoder("latin1").decode(cleaned.bytes);

  assert.equal(output.includes("Author=Alice"), false);
  assert.equal(output.includes("aaAA"), false);
  assert.equal(output.includes("IHDR"), true);
  assert.equal(output.includes("IDAT"), true);
  assert.ok(cleaned.removedBytes > 0);
  assert.equal(cleaned.removedItems, 2);
  assert.deepEqual(cleaned.removedTypes, ["text", "other ancillary data"]);
});

test("PNG cleaning rejects unknown critical chunks instead of forwarding them", () => {
  const source = concatenate([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", new Uint8Array(13)),
    pngChunk("ABCD", new TextEncoder().encode("private")),
    pngChunk("IEND", new Uint8Array()),
  ]);

  assert.throws(
    () => cleanEmbeddedImageMetadata(source, "image/png"),
    /not sent/u,
  );
});

test("WebP cleaning removes EXIF, XMP, and ICC chunks and clears their flags", () => {
  const source = webp([
    riffChunk("VP8X", new Uint8Array([0x2c, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
    riffChunk("EXIF", new TextEncoder().encode("GPS")),
    riffChunk("XMP ", new TextEncoder().encode("Author")),
    riffChunk("ICCP", new TextEncoder().encode("Profile")),
    riffChunk("VP8 ", new Uint8Array([1, 2, 3, 4])),
  ]);
  const cleaned = cleanEmbeddedImageMetadata(source, "image/webp");
  const output = new TextDecoder("latin1").decode(cleaned.bytes);

  assert.equal(output.includes("EXIF"), false);
  assert.equal(output.includes("XMP "), false);
  assert.equal(output.includes("ICCP"), false);
  assert.equal(cleaned.bytes[20] & 0x2c, 0);
  assert.equal(readU32Le(cleaned.bytes, 4), cleaned.bytes.length - 8);
  assert.equal(cleaned.removedItems, 4);
  assert.deepEqual(cleaned.removedTypes, [
    "container metadata flags",
    "EXIF",
    "XMP",
    "color profile",
  ]);
  assert.equal(sentMetadataStatus("scrubbed"), "Delivered · metadata removed");
});

test("malformed recognized images fail closed", () => {
  assert.throws(
    () =>
      cleanEmbeddedImageMetadata(
        new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 20]),
        "image/jpeg",
      ),
    /not sent/u,
  );
});

test("metadata cleaning bounds container complexity before report construction", () => {
  const chunks = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", new Uint8Array(13)),
  ];
  for (let index = 0; index < 16_384; index += 1) {
    chunks.push(pngChunk("tEXt", new Uint8Array()));
  }
  chunks.push(pngChunk("IEND", new Uint8Array()));

  assert.throws(
    () => cleanEmbeddedImageMetadata(concatenate(chunks), "image/png"),
    /too complex/u,
  );
});

test("preparation scrubs content before creating the outbound file", async () => {
  const source = bytes(
    "ff d8",
    "ff e1 00 06 45 58 49 46",
    "ff da 00 02 11 22",
    "ff d9",
  );
  const original = new File([source], "../camera\u202e.jpg", {
    type: "IMAGE/JPEG;name=private",
    lastModified: 123_456,
  });
  const prepared = await prepareFileForSend(original);
  const output = new Uint8Array(await prepared.file.arrayBuffer());

  assert.equal(prepared.coverage, "scrubbed");
  assert.equal(prepared.file.name, "camera.jpg");
  assert.equal(prepared.file.type, "image/jpeg");
  assert.equal(prepared.file.lastModified, 0);
  assert.equal(prepared.metadata.cleaner, "Built-in JPEG segment cleaner");
  assert.equal(prepared.metadata.removedItems, 1);
  assert.deepEqual(prepared.metadata.removedTypes, ["EXIF"]);
  assert.deepEqual(prepared.metadata.normalizedTransportFields, [
    "filename",
    "MIME type",
    "local modified time",
  ]);
  assert.match(metadataReportSummary(prepared), /Tool: Built-in JPEG/u);
  assert.match(metadataReportSummary(prepared), /Removed metadata: EXIF\./u);
  assert.match(metadataReportSummary(prepared), /Removed: 1 item \(/u);
  assert.equal(
    new TextDecoder("latin1").decode(output).includes("EXIF"),
    false,
  );
});

test("unsupported containers are classified for caller confirmation", async () => {
  const source = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  const prepared = await prepareFileForSend(
    new File([source], "../report.pdf", {
      type: "application/pdf;name=private",
      lastModified: 123_456,
    }),
  );

  assert.equal(prepared.coverage, "unsupported");
  assert.equal(prepared.file.name, "report.pdf");
  assert.equal(prepared.file.type, "application/pdf");
  assert.equal(prepared.file.lastModified, 0);
  assert.match(prepared.warning, /PDF files/u);
  assert.match(prepared.warning, /MAT2/u);
  assert.deepEqual(
    [...new Uint8Array(await prepared.file.arrayBuffer())],
    [...source],
  );
});

test("common unsupported file categories receive specific warnings", async () => {
  const cases = [
    ["draft.docx", "application/octet-stream", /Word-processing/u],
    ["records.xlsx", "application/octet-stream", /Spreadsheets/u],
    ["slides.pptx", "application/octet-stream", /Presentation/u],
    ["bundle.zip", "application/zip", /Archives/u],
    ["animation.gif", "image/gif", /image format/u],
    ["recording.mp3", "audio/mpeg", /audio format/u],
    ["movie.mp4", "video/mp4", /video format/u],
  ];

  for (const [name, type, warning] of cases) {
    const prepared = await prepareFileForSend(
      new File([bytes("01 02 03 04")], name, { type }),
    );
    assert.equal(prepared.coverage, "unsupported");
    assert.match(prepared.warning, warning);
  }
});

test("locally generated voice clips need only transport normalization", async () => {
  const voice = new File([bytes("1a 45 df a3")], "voice-message.webm", {
    type: "audio/webm;codecs=opus",
    lastModified: 123_456,
  });
  Object.defineProperty(
    voice,
    Symbol.for("secure-comms.locally-generated-file"),
    { value: true },
  );
  const prepared = await prepareFileForSend(voice);

  assert.equal(prepared.coverage, "transport-only");
  assert.equal(prepared.file.type, "audio/webm");
  assert.equal(prepared.file.lastModified, 0);
  assert.equal(prepared.warning, "");
});

test("the explicit privacy preference can preserve embedded bytes while normalizing transport fields", async () => {
  const source = bytes(
    "ff d8",
    "ff e1 00 06 45 58 49 46",
    "ff da 00 02 11 22",
    "ff d9",
  );
  const prepared = await prepareFileForSend(
    new File([source], "camera.jpg", {
      type: "image/jpeg",
      lastModified: 123_456,
    }),
    { removeEmbeddedMetadata: false },
  );

  assert.equal(prepared.coverage, "preserved");
  assert.equal(prepared.removedBytes, 0);
  assert.equal(prepared.metadata.cleaner, "Metadata removal disabled");
  assert.deepEqual(prepared.metadata.normalizedTransportFields, [
    "local modified time",
  ]);
  assert.equal(prepared.file.lastModified, 0);
  assert.equal(
    new TextDecoder("latin1")
      .decode(await prepared.file.arrayBuffer())
      .includes("EXIF"),
    true,
  );
  assert.match(
    metadataReportSummary(prepared),
    /left unchanged by preference/u,
  );
  assert.equal(
    sentMetadataStatus(prepared.coverage),
    "Delivered · metadata removal off",
  );
});

test("preparation rejects declared image types that do not match bytes", async () => {
  await assert.rejects(
    prepareFileForSend(
      new File([bytes("ff d8 ff d9")], "mismatch.png", {
        type: "image/png",
      }),
    ),
    /do not match its image type/u,
  );
});

test("preparation rejects empty files and streams large images without a whole-file rewrite", async () => {
  await assert.rejects(
    prepareFileForSend(new File([], "empty.jpg", { type: "image/jpeg" })),
    /file is empty/u,
  );
  class LargeImage extends File {
    get size() {
      return 8 * 1024 * 1024 + 1;
    }
    arrayBuffer() {
      throw new Error("whole-file read must not be used");
    }
  }
  const prepared = await prepareFileForSend(
    new LargeImage([bytes("ff d8 ff d9")], "big.jpg", { type: "image/jpeg" }),
  );
  assert.equal(prepared.coverage, "unsupported");
  assert.match(prepared.warning, /contain embedded metadata/u);
});

function bytes(...hexGroups) {
  return new Uint8Array(
    hexGroups
      .flatMap((group) => group.trim().split(/\s+/u))
      .map((value) => Number.parseInt(value, 16)),
  );
}

function pngChunk(type, data) {
  const output = new Uint8Array(12 + data.length);
  new DataView(output.buffer).setUint32(0, data.length, false);
  output.set(new TextEncoder().encode(type), 4);
  output.set(data, 8);
  return output;
}

function riffChunk(type, data) {
  const output = new Uint8Array(8 + data.length + (data.length & 1));
  output.set(new TextEncoder().encode(type), 0);
  new DataView(output.buffer).setUint32(4, data.length, true);
  output.set(data, 8);
  return output;
}

function webp(chunks) {
  const body = concatenate(chunks);
  const output = new Uint8Array(12 + body.length);
  output.set(new TextEncoder().encode("RIFF"), 0);
  new DataView(output.buffer).setUint32(4, output.length - 8, true);
  output.set(new TextEncoder().encode("WEBP"), 8);
  output.set(body, 12);
  return output;
}

function concatenate(parts) {
  const output = new Uint8Array(
    parts.reduce((total, part) => total + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function readU32Le(bytes, offset) {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(
    0,
    true,
  );
}
