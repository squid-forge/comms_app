import assert from "node:assert/strict";
import test from "node:test";
import { base64UrlToBytes, bytesToBase64Url } from "./base64.ts";

test("base64url conversion round-trips a maximum-sized file chunk", () => {
  const input = Uint8Array.from({ length: 64 * 1024 }, (_, index) => index % 251);
  const encoded = bytesToBase64Url(input);
  assert.doesNotMatch(encoded, /[+/=]/);
  assert.deepEqual(base64UrlToBytes(encoded), input);
});
