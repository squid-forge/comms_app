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
    isCurrent: () => true,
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
    isCurrent: () => true,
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
    isCurrent: () => true,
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

test("a conversation change during confirmation cancels the destructive request", async () => {
  let current = true;
  let requests = 0;
  await clearConversationData("local", {
    api: {
      clearConversationLocal: async () => {
        requests++;
        return {};
      },
      clearConversationBoth: async () => ({}),
    },
    hasPairing: true,
    canClearBoth: true,
    busy: false,
    isCurrent: () => current,
    confirmAction: async () => {
      current = false;
      return true;
    },
    setBusy: () => assert.fail("must not enter busy state"),
    clearClientState: async () =>
      assert.fail("must not clear a different conversation"),
    run: (action) => action(),
    notify: () => assert.fail("must not notify"),
  });
  assert.equal(requests, 0);
});

test("a late clear response cannot erase the newly selected conversation", async () => {
  let current = true;
  const busy = [];
  await clearConversationData("both", {
    api: {
      clearConversationLocal: async () => ({}),
      clearConversationBoth: async () => {
        current = false;
        return {};
      },
    },
    hasPairing: true,
    canClearBoth: true,
    busy: false,
    isCurrent: () => current,
    confirmAction: async () => true,
    setBusy: (scope) => busy.push(scope),
    clearClientState: async () =>
      assert.fail("must not erase a different conversation"),
    run: (action) => action(),
    notify: () => assert.fail("must not notify"),
  });
  assert.deepEqual(busy, ["both", ""]);
});
