import assert from "node:assert/strict";
import test from "node:test";
import {
  CONVERSATION_SCROLL_STORAGE_KEY,
  conversationDistanceFromBottom,
  createConversationScrollSnapshot,
  isNearConversationBottom,
  newReceivedMessageCount,
  parseConversationScrollSnapshot,
  readConversationScrollSnapshot,
  restoredConversationScrollTop,
  shouldFollowConversationTail,
  writeConversationScrollSnapshot,
} from "./conversationScroll.ts";

test("measures and recognizes the tail with bounded scroll metrics", () => {
  assert.equal(
    conversationDistanceFromBottom({
      scrollTop: 700,
      scrollHeight: 1_000,
      clientHeight: 220,
    }),
    80,
  );
  assert.equal(
    isNearConversationBottom({
      scrollTop: 700,
      scrollHeight: 1_000,
      clientHeight: 220,
    }),
    true,
  );
  assert.equal(
    conversationDistanceFromBottom({
      scrollTop: Number.NaN,
      scrollHeight: -1,
      clientHeight: Number.POSITIVE_INFINITY,
    }),
    0,
  );
});

test("restores the saved reading offset when newer content arrived", () => {
  const snapshot = createConversationScrollSnapshot("pair-a", {
    scrollTop: 1_000,
    scrollHeight: 2_200,
    clientHeight: 300,
  });
  assert.ok(snapshot);
  assert.equal(snapshot.atBottom, false);
  assert.equal(snapshot.distanceFromBottom, 900);
  assert.equal(
    restoredConversationScrollTop(
      { scrollTop: 0, scrollHeight: 2_700, clientHeight: 300 },
      snapshot,
    ),
    1_000,
  );
});

test("restoration follows the latest message or falls back safely", () => {
  const atBottom = createConversationScrollSnapshot("pair-a", {
    scrollTop: 1_820,
    scrollHeight: 2_000,
    clientHeight: 200,
  });
  assert.ok(atBottom);
  assert.equal(
    restoredConversationScrollTop(
      { scrollTop: 0, scrollHeight: 2_500, clientHeight: 200 },
      atBottom,
    ),
    2_300,
  );

  const shortened = {
    version: 1,
    scope: "pair-a",
    scrollTop: 1_000,
    distanceFromBottom: 900,
    atBottom: false,
  };
  assert.equal(
    restoredConversationScrollTop(
      { scrollTop: 0, scrollHeight: 500, clientHeight: 200 },
      shortened,
    ),
    300,
  );
});

test("stored positions are scoped and malformed restored state fails closed", () => {
  const raw = JSON.stringify({
    version: 1,
    scope: "pair-a",
    scrollTop: 120,
    distanceFromBottom: 400,
    atBottom: false,
  });
  assert.deepEqual(parseConversationScrollSnapshot(raw, "pair-a"), {
    version: 1,
    scope: "pair-a",
    scrollTop: 120,
    distanceFromBottom: 400,
    atBottom: false,
  });
  assert.equal(parseConversationScrollSnapshot(raw, "pair-b"), null);
  assert.equal(parseConversationScrollSnapshot("{broken", "pair-a"), null);
  assert.equal(
    parseConversationScrollSnapshot(
      JSON.stringify({
        version: 1,
        scope: "pair-a",
        scrollTop: -1,
        distanceFromBottom: 0,
        atBottom: true,
      }),
      "pair-a",
    ),
    null,
  );
});

test("storage failures do not break the conversation UI", () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  const snapshot = createConversationScrollSnapshot("pair-a", {
    scrollTop: 100,
    scrollHeight: 1_000,
    clientHeight: 300,
  });
  assert.equal(writeConversationScrollSnapshot(storage, snapshot), true);
  assert.equal(values.has(CONVERSATION_SCROLL_STORAGE_KEY), true);
  assert.deepEqual(readConversationScrollSnapshot(storage, "pair-a"), snapshot);

  const blocked = {
    getItem() {
      throw new Error("blocked");
    },
    setItem() {
      throw new Error("blocked");
    },
  };
  assert.equal(readConversationScrollSnapshot(blocked, "pair-a"), null);
  assert.equal(writeConversationScrollSnapshot(blocked, snapshot), false);
});

test("new-message policy follows sent messages and counts received messages", () => {
  const received = [{ direction: "received" }, { direction: "received" }];
  assert.equal(shouldFollowConversationTail(false, received), false);
  assert.equal(shouldFollowConversationTail(true, received), true);
  assert.equal(
    shouldFollowConversationTail(false, [...received, { direction: "sent" }]),
    true,
  );
  assert.equal(newReceivedMessageCount(received), 2);
});
