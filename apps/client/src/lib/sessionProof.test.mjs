import assert from "node:assert/strict";
import test from "node:test";
import { sessionProof, storeSessionProof } from "./sessionProof.ts";

test("session proof accepts only the bounded server token", () => {
  const proof = `proof_${"a".repeat(54)}`;
  assert.equal(storeSessionProof(proof), true);
  assert.equal(sessionProof(), proof);
  assert.equal(storeSessionProof("invalid"), false);
  assert.equal(sessionProof(), proof);
});
