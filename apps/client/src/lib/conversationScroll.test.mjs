import assert from "node:assert/strict";
import test from "node:test";
import {
  conversationDistanceFromBottom,
  createConversationScrollSnapshot,
  isNearConversationBottom,
  newReceivedMessageCount,
  restoredConversationScrollTop,
  shouldFollowConversationTail,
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
  const snapshot = createConversationScrollSnapshot({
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
  const atBottom = createConversationScrollSnapshot({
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
