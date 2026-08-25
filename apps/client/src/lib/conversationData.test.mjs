import assert from "node:assert/strict";
import test from "node:test";
import { clearConversationData } from "./conversationData.ts";

test("clears the selected scope while retaining UI authority", async () => {
  const calls = [];
  const options = {
    api: {
      clearConversationLocal: async () => calls.push("api:local"),
      clearConversationBoth: async () => calls.push("api:both"),
    },
    hasPairing: true,
    canClearBoth: true,
    busy: false,
    confirmAction: async () => true,
    setBusy: (scope) => calls.push(`busy:${scope || "idle"}`),
    clearClientState: async () => calls.push("client:clear"),
    run: (action) => action(),
    notify: () => calls.push("notify"),
  };

  await clearConversationData("both", options);

  assert.deepEqual(calls, [
    "busy:both",
    "api:both",
    "client:clear",
    "notify",
    "busy:idle",
  ]);
});

test("does not offer a two-sided clear without a verified peer", async () => {
  let confirmed = false;
  await clearConversationData("both", {
    api: {
      clearConversationLocal: async () =>
        assert.fail("must not make a local request"),
      clearConversationBoth: async () =>
        assert.fail("must not make a peer request"),
    },
    hasPairing: true,
    canClearBoth: false,
    busy: false,
    confirmAction: async () => (confirmed = true),
    setBusy: () => assert.fail("must not enter busy state"),
    clearClientState: async () => assert.fail("must not clear client state"),
    run: async () => assert.fail("must not make a request"),
    notify: () => assert.fail("must not notify success"),
  });
  assert.equal(confirmed, false);
});

test("surfaces a peer-only clear without erasing the unchanged local view", async () => {
  const calls = [];
  await clearConversationData("both", {
    api: {
      clearConversationLocal: async () => ({}),
      clearConversationBoth: async () => ({
        persistenceWarning:
          "peer cleared the conversation, but local persistence failed",
      }),
    },
    hasPairing: true,
    canClearBoth: true,
    busy: false,
    confirmAction: async () => true,
    setBusy: (scope) => calls.push(`busy:${scope || "idle"}`),
    clearClientState: async () => calls.push("client:clear"),
    run: (action) => action(),
    notify: (message, level) => calls.push(`notify:${level}:${message}`),
  });

  assert.deepEqual(calls, [
    "busy:both",
    "notify:error:peer cleared the conversation, but local persistence failed",
    "busy:idle",
  ]);
});
