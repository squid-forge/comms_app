import assert from "node:assert/strict";
import test from "node:test";
import {
  callStatus,
  localServiceStatus,
  peerConnectionStatus,
  storageStatus,
} from "./appPresentation.ts";

test("local service status distinguishes service and live update state", () => {
  assert.equal(
    localServiceStatus("connected", "connected"),
    "Local service connected",
  );
  assert.equal(
    localServiceStatus("connected", "disconnected"),
    "Live updates reconnecting…",
  );
  assert.equal(
    localServiceStatus("unauthorized", "connected"),
    "Session needs reopening",
  );
});

test("peer, storage, and call states use user-facing language", () => {
  assert.equal(peerConnectionStatus("", false), "Not paired");
  assert.equal(peerConnectionStatus("pair", true), "Peer identity verified");
  assert.equal(peerConnectionStatus("pair", false), "Paired · verify identity");
  assert.equal(
    peerConnectionStatus("pair", true, ["chat", "file_offer"]),
    "Peer identity verified · older app version",
  );
  assert.equal(
    peerConnectionStatus("pair", true, ["chat", "file_status_query"]),
    "Peer identity verified",
  );
  assert.equal(peerConnectionStatus("pair", true, null), "Peer identity verified");
  assert.equal(storageStatus("permanentGpg"), "Encrypted permanent storage");
  assert.equal(callStatus("streaming"), "Streaming");
  assert.equal(callStatus("future-state"), "Updating…");
});
