import assert from "node:assert/strict";
import test from "node:test";
import { api, isLocalApiPath, observeApiRequests } from "./api.ts";
import { userMessageForRequestFailure } from "./apiErrors.ts";
import { storeSessionProof } from "./sessionProof.ts";

test("API requests are restricted to root-relative local routes", () => {
  assert.equal(isLocalApiPath("/api/client/settings"), true);
  assert.equal(isLocalApiPath("/api/files/file-1"), true);
  for (const path of [
    "https://collector.example/api",
    "//collector.example/api",
    "api/client/settings",
    "/auth/exchange",
    "/api\\collector.example",
    "/api/client/settings\n",
    "/api/../auth/exchange",
    "/api/%2e%2e/auth/exchange",
    "/api/client/settings#ignored-fragment",
    "/api/client/settings\u0085",
    "/api/client/settings\u009f",
    "/api/client/settings\u2028",
    "/api/client/settings\u2029",
  ]) {
    assert.equal(isLocalApiPath(path), false, path);
  }
});

test("authorization failures tell the user how to recover", () => {
  assert.match(
    userMessageForRequestFailure({ path: "/api/client/settings", status: 403 }),
    /retry the connection/i,
  );
  assert.match(
    userMessageForRequestFailure({ path: "/api/client/settings", status: 401 }),
    /fresh session/i,
  );
});

test("peer timeouts warn that blind retry can duplicate an action", () => {
  const message = userMessageForRequestFailure({
    path: "/api/client/messages",
    timedOut: true,
  });
  assert.match(message, /contact did not respond/i);
  assert.match(message, /avoid a duplicate/i);
});

test("transport internals are replaced with a useful peer state", () => {
  assert.equal(
    userMessageForRequestFailure({
      path: "/api/client/messages",
      status: 503,
      serverMessage: "peer unavailable",
    }),
    "The contact is unavailable. Check that both devices are online and the contact is verified.",
  );
});

test("peer verification failures are not mistaken for browser authorization", () => {
  assert.match(
    userMessageForRequestFailure({
      path: "/api/client/messages",
      status: 403,
      serverMessage: "verify the active peer identity before sending peer data",
    }),
    /open contacts/i,
  );
});

test("file consent compatibility and approval errors explain what the sender can do", () => {
  const path = "/api/client/files/transfers/consent";
  assert.match(
    userMessageForRequestFailure({
      path,
      status: 400,
      serverMessage: "both apps must support recipient approval for file transfers",
    }),
    /update both apps and exchange fresh handshake links/i,
  );
  assert.match(
    userMessageForRequestFailure({
      path,
      status: 403,
      serverMessage: "the recipient has not approved this file",
    }),
    /wait for the recipient to approve/i,
  );
});

test("conversation clear timeouts are treated as peer actions", () => {
  assert.match(
    userMessageForRequestFailure({
      path: "/api/client/conversation/both",
      timedOut: true,
    }),
    /avoid a duplicate/i,
  );
});

test("invalid pairing details do not expose parser internals", () => {
  const message = userMessageForRequestFailure({
    path: "/api/client/peer-link",
    status: 400,
    serverMessage: "invalid z32 capsule key at byte 14",
  });
  assert.match(message, /pairing link is invalid/i);
  assert.doesNotMatch(message, /z32|capsule|byte 14/i);
});

test("pairing an instance to itself explains how to exchange links", () => {
  assert.equal(
    userMessageForRequestFailure({
      path: "/api/client/peer-link",
      status: 400,
      serverMessage: "cannot pair this instance with its own handshake link",
    }),
    "This pairing link belongs to your app. Use the link from your contact's app.",
  );
});

test("storage exhaustion provides an actionable file recovery path", () => {
  assert.match(
    userMessageForRequestFailure({
      path: "/api/client/files/chunks/batch",
      status: 507,
    }),
    /free storage space.*resume/i,
  );
});

test("received previews use an authenticated fetch before becoming media URLs", async () => {
  const originalWindow = globalThis.window;
  const originalStorage = globalThis.sessionStorage;
  const originalBroadcastChannel = globalThis.BroadcastChannel;
  const originalFetch = globalThis.fetch;
  const storage = new Map();
  let captured;
  globalThis.window = globalThis;
  globalThis.sessionStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
  };
  globalThis.BroadcastChannel = undefined;
  globalThis.fetch = async (path, init) => {
    captured = { path, init };
    return new Response(new Blob(["preview"], { type: "image/png" }));
  };

  try {
    const proof = `proof_${"p".repeat(54)}`;
    storeSessionProof(proof);
    const blob = await api.filePreview("file-1");
    assert.equal(await blob.text(), "preview");
    assert.equal(captured.path, "/api/files/preview/file-1");
    assert.equal(captured.init.headers["x-secure-comms-session-proof"], proof);
    assert.equal(captured.init.credentials, "same-origin");
  } finally {
    globalThis.window = originalWindow;
    globalThis.sessionStorage = originalStorage;
    globalThis.BroadcastChannel = originalBroadcastChannel;
    globalThis.fetch = originalFetch;
  }
});

test("binary uploads retain session proofs and report actual byte counts", async () => {
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  globalThis.window = globalThis;
  let captured;
  let metric;
  const stop = observeApiRequests((value) => (metric = value));
  globalThis.fetch = async (path, init) => {
    captured = { path, init };
    return Response.json({ staged: true });
  };
  try {
    const bytes = new Blob([new Uint8Array([0, 128, 255])]);
    const proof = `proof_${"b".repeat(54)}`;
    storeSessionProof(proof);
    await api.fileUpload("file-binary", 2, bytes);
    assert.equal(
      captured.path,
      "/api/client/files/transfers/file-binary/chunks/2",
    );
    assert.equal(captured.init.method, "PUT");
    assert.equal(captured.init.body, bytes);
    assert.equal(
      captured.init.headers["content-type"],
      "application/octet-stream",
    );
    assert.equal(captured.init.headers["x-secure-comms-session-proof"], proof);
    assert.equal(captured.init.credentials, "same-origin");
    assert.equal(metric.uploadBytes, 3);
  } finally {
    stop();
    globalThis.window = originalWindow;
    globalThis.fetch = originalFetch;
  }
});
