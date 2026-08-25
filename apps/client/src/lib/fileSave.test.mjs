import assert from "node:assert/strict";
import test from "node:test";
import {
  chooseBrowserSaveFile,
  encryptedFileName,
  normalizeGpgFingerprint,
  safeBrowserFileName,
} from "./fileSave.ts";

test("normalizes only full OpenPGP fingerprints", () => {
  assert.equal(
    normalizeGpgFingerprint(
      "0123 4567 89ab cdef 0123 4567 89ab cdef 0123 4567",
    ),
    "0123456789ABCDEF0123456789ABCDEF01234567",
  );
  assert.equal(normalizeGpgFingerprint("recipient@example.test"), "");
  assert.equal(normalizeGpgFingerprint("0123456789ABCDEF"), "");
});

test("encrypted export names preserve the original name", () => {
  assert.equal(encryptedFileName("photo.jpg"), "photo.jpg.gpg");
  assert.equal(encryptedFileName(""), "received-file.gpg");
});

test("browser save names cannot escape the chosen directory", () => {
  assert.equal(safeBrowserFileName("../folder/a:b.txt"), "_folder_a_b.txt");
  assert.equal(safeBrowserFileName("..."), "secure-comms-file");
});

test("browser Save As streams lazily and closes the chosen file", async () => {
  const calls = [];
  const selected = await chooseBrowserSaveFile(
    "report.pdf",
    "application/pdf",
    async (options) => {
      calls.push(["pick", options]);
      return {
        createWritable: async () => {
          calls.push(["open"]);
          return {
            write: async (chunk) => calls.push(["write", [...chunk]]),
            close: async () => calls.push(["close"]),
            abort: async () => calls.push(["abort"]),
          };
        },
      };
    },
  );
  assert.equal(selected.status, "selected");
  assert.equal(calls.length, 1);
  await selected.sink.write(new Uint8Array([1, 2, 3]));
  await selected.sink.finish();
  assert.deepEqual(
    calls.map(([name]) => name),
    ["pick", "open", "write", "close"],
  );
  assert.deepEqual(calls[0][1].types[0].accept, {
    "application/pdf": [".pdf"],
  });
});

test("closing the browser Save As dialog is a cancellation", async () => {
  const error = new Error("closed");
  error.name = "AbortError";
  assert.deepEqual(
    await chooseBrowserSaveFile("x", "text/plain", async () => {
      throw error;
    }),
    { status: "cancelled" },
  );
});
