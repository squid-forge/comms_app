import assert from "node:assert/strict";
import test from "node:test";
import {
  eventMatchesPairing,
  parseClientEvent,
  sanitizeClientSettings,
  sanitizeMessage,
  sanitizeTransfer,
} from "./clientEvents.ts";

test("rejects state changes queued for a replaced pairing", () => {
  const scoped = {
    type: "conversation_cleared",
    pairingId: "pairing-old",
  };
  assert.equal(eventMatchesPairing(scoped, "pairing-old"), true);
  assert.equal(eventMatchesPairing(scoped, "pairing-new"), false);
  assert.equal(
    eventMatchesPairing({ type: "resync_required" }, "pairing-new"),
    true,
  );
});

test("validates supported client event payloads", () => {
  const settings = {
    displayName: "Alice",
    identityConfigured: true,
    peer: {
      label: "Bob",
      relationshipId: "rel_peer",
      pairingId: "pairing",
      verified: false,
    },
    storage: { mode: "ephemeralEncrypted", gpgRecipient: "" },
    contacts: [],
  };
  const event = parseClientEvent({ type: "settings", settings, ignored: true });
  const deleted = {
    messageId: "message-1",
    pairingId: "pairing",
    direction: "received",
    receivedAt: "2026-07-27T10:00:00Z",
    fromDisplayName: "Peer",
    payload: { kind: "chat", body: "remove me" },
  };

  assert.deepEqual(event, { type: "settings", settings });
  assert.deepEqual(
    parseClientEvent({
      type: "message_deleted",
      pairingId: "pairing",
      message: deleted,
    }),
    {
      type: "message_deleted",
      pairingId: "pairing",
      message: deleted,
    },
  );
  assert.deepEqual(
    parseClientEvent({ type: "conversation_cleared", pairingId: "pairing" }),
    { type: "conversation_cleared", pairingId: "pairing" },
  );
});

test("rejects incomplete and unknown client events", () => {
  assert.equal(
    parseClientEvent({
      type: "settings",
      settings: {
        displayName: "Alice",
        identityConfigured: true,
        peer: { label: "Bob", pairingId: "pairing", verified: false },
        storage: { mode: "ephemeralEncrypted", gpgRecipient: "" },
        contacts: [],
      },
    }),
    null,
  );
  assert.equal(parseClientEvent({ type: "peer_message", message: {} }), null);
  assert.equal(
    parseClientEvent({
      type: "message_deleted",
      pairingId: "new-pairing",
      message: {
        messageId: "message-1",
        pairingId: "old-pairing",
        direction: "received",
        receivedAt: "2026-08-10T00:00:00Z",
        fromDisplayName: "Peer",
        payload: { kind: "chat", body: "stale" },
      },
    }),
    null,
  );
  assert.equal(
    parseClientEvent({ type: "message_deleted", message: {} }),
    null,
  );
  assert.equal(
    parseClientEvent({
      type: "file_transfer",
      pairingId: "pairing",
      transfer: { transferId: "file" },
    }),
    null,
  );
  assert.equal(
    parseClientEvent({
      type: "file_transfer",
      pairingId: "pairing",
      direction: "outgoing",
      transfer: {
        transferId: "file",
        fileName: "a.bin",
        totalChunks: 1,
        receivedChunks: 1,
        complete: true,
      },
    }),
    null,
    "only explicitly incoming transfer events are accepted",
  );
  assert.deepEqual(
    parseClientEvent({
      type: "file_transfer",
      pairingId: "pairing",
      direction: "incoming",
      transfer: {
        transferId: "file",
        fileName: "a.bin",
        totalChunks: 1,
        receivedChunks: 1,
        complete: true,
      },
    }),
    {
      type: "file_transfer",
      pairingId: "pairing",
      direction: "incoming",
      transfer: {
        transferId: "file",
        fileName: "a.bin",
        totalChunks: 1,
        receivedChunks: 1,
        complete: true,
      },
    },
  );
  assert.equal(parseClientEvent({ type: "unsupported" }), null);
  assert.equal(parseClientEvent(null), null);
});

test("sanitizes every REST and event display model consistently", () => {
  const settings = sanitizeClientSettings({
    displayName: "Alice\u202eevil",
    identityConfigured: true,
    peer: {
      label: "Bob\u2066hidden\u2069",
      relationshipId: "rel_peer",
      pairingId: "pairing",
      verified: true,
    },
    storage: { mode: "ephemeralEncrypted", gpgRecipient: "" },
    contacts: [],
  });
  assert.equal(settings.displayName, "Aliceevil");
  assert.equal(settings.peer.label, "Bobhidden");

  const message = sanitizeMessage({
    messageId: "message-1",
    direction: "received",
    receivedAt: "2026-08-04T10:00:00Z",
    fromDisplayName: "Peer\u202espoof",
    payload: { kind: "file_offer", fileName: "report\u200b.pdf" },
  });
  assert.equal(message.fromDisplayName, "Peerspoof");
  assert.equal(message.payload.fileName, "report.pdf");

  assert.equal(
    sanitizeTransfer({
      transferId: "file-1",
      fileName: "photo\u202egnp.exe",
      totalChunks: 1,
      receivedChunks: 1,
      complete: true,
    }).fileName,
    "photognp.exe",
  );
});

test("sanitizes peer-controlled message body, caption, and note text", () => {
  const chat = sanitizeMessage({
    messageId: "message-2",
    direction: "received",
    receivedAt: "2026-08-04T10:00:00Z",
    fromDisplayName: "Peer",
    payload: {
      kind: "chat",
      body: "safe\u202eevil tail\nsecond line\ttabbed",
    },
  });
  assert.equal(chat.payload.body, "safeevil tail\nsecond line\ttabbed");

  const fileOffer = sanitizeMessage({
    messageId: "message-3",
    direction: "received",
    receivedAt: "2026-08-04T10:00:00Z",
    fromDisplayName: "Peer",
    payload: {
      kind: "file_offer",
      fileName: "doc.pdf",
      caption: "notes\u2066spoofed\u2069\r\nmore",
    },
  });
  assert.equal(fileOffer.payload.caption, "notesspoofed\r\nmore");

  const maximumChat = "x".repeat(20_000);
  assert.equal(
    sanitizeMessage({
      messageId: "message-maximum",
      direction: "received",
      receivedAt: "2026-08-10T00:00:00Z",
      fromDisplayName: "Peer",
      payload: { kind: "chat", body: `${maximumChat}truncated` },
    }).payload.body,
    maximumChat,
  );

  assert.equal(
    sanitizeTransfer({
      transferId: "file-2",
      fileName: "doc.pdf",
      caption: "transfer\u200bnote",
      totalChunks: 1,
      receivedChunks: 1,
      complete: true,
    }).caption,
    "transfernote",
  );
});
