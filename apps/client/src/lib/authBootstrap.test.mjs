import assert from "node:assert/strict";
import test from "node:test";
import { parseBootstrapFragment } from "./authBootstrap.ts";

const grant = "bootstrap_abcdefghijklmnopqrstuvwxyz123456";

test("bootstrap fragment parser accepts one grant and supported runtime", () => {
  assert.deepEqual(
    parseBootstrapFragment(`#grant=${grant}&runtime=browser`),
    { grant, runtime: "browser" }
  );
  assert.deepEqual(
    parseBootstrapFragment(`#runtime=tauri-android&grant=${grant}`),
    { grant, runtime: "tauri-android" }
  );
});

test("bootstrap fragment parser rejects missing, duplicate, or extra values", () => {
  for (const value of [
    "",
    `#grant=${grant}`,
    `#grant=short&runtime=browser`,
    `#grant=${grant}&runtime=remote`,
    `#grant=${grant}&runtime=browser&extra=1`,
    `#grant=${grant}&grant=${grant}&runtime=browser`
  ]) {
    assert.equal(parseBootstrapFragment(value), null, value);
  }
});
