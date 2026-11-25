const CONVERSATION_BOTTOM_THRESHOLD_PX = 80;

const MAX_STORED_SCROLL_PX = 1_000_000_000;

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface ConversationScrollSnapshot {
  scrollTop: number;
  distanceFromBottom: number;
  atBottom: boolean;
}

type MessageDirection = { direction: "sent" | "received" };

function boundedNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_STORED_SCROLL_PX
  );
}

function normalizedMetrics(metrics: ScrollMetrics) {
  const scrollHeight = boundedNumber(metrics.scrollHeight)
    ? metrics.scrollHeight
    : 0;
  const clientHeight = boundedNumber(metrics.clientHeight)
    ? metrics.clientHeight
    : 0;
  const maximum = Math.max(0, scrollHeight - clientHeight);
  const scrollTop = boundedNumber(metrics.scrollTop)
    ? Math.min(metrics.scrollTop, maximum)
    : 0;
  return { maximum, scrollTop };
}

export function conversationDistanceFromBottom(metrics: ScrollMetrics): number {
  const { maximum, scrollTop } = normalizedMetrics(metrics);
  return Math.max(0, maximum - scrollTop);
}

export function isNearConversationBottom(
  metrics: ScrollMetrics,
  threshold = CONVERSATION_BOTTOM_THRESHOLD_PX,
): boolean {
  const safeThreshold = Number.isFinite(threshold)
    ? Math.max(0, threshold)
    : CONVERSATION_BOTTOM_THRESHOLD_PX;
  return conversationDistanceFromBottom(metrics) <= safeThreshold;
}

export function createConversationScrollSnapshot(
  metrics: ScrollMetrics,
): ConversationScrollSnapshot {
  const { scrollTop } = normalizedMetrics(metrics);
  const distanceFromBottom = conversationDistanceFromBottom(metrics);
  return {
    scrollTop,
    distanceFromBottom,
    atBottom: distanceFromBottom <= CONVERSATION_BOTTOM_THRESHOLD_PX,
  };
}

export function restoredConversationScrollTop(
  metrics: ScrollMetrics,
  snapshot: ConversationScrollSnapshot,
): number {
  const { maximum } = normalizedMetrics(metrics);
  if (snapshot.atBottom) return maximum;
  if (snapshot.scrollTop <= maximum) return snapshot.scrollTop;
  if (snapshot.distanceFromBottom <= maximum)
    return maximum - snapshot.distanceFromBottom;
  return maximum;
}

export function shouldFollowConversationTail(
  wasNearBottom: boolean,
  addedMessages: MessageDirection[],
): boolean {
  return (
    wasNearBottom ||
    addedMessages.some((message) => message.direction === "sent")
  );
}

export function newReceivedMessageCount(
  addedMessages: MessageDirection[],
): number {
  return addedMessages.filter((message) => message.direction === "received")
    .length;
}
