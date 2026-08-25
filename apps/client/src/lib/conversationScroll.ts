export const CONVERSATION_SCROLL_STORAGE_KEY =
  "secure-comms-conversation-scroll-v1";
const CONVERSATION_BOTTOM_THRESHOLD_PX = 80;

const MAX_SCOPE_LENGTH = 256;
const MAX_STORED_SCROLL_PX = 1_000_000_000;
const MAX_STORED_VALUE_LENGTH = 2_048;

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface ConversationScrollSnapshot {
  version: 1;
  scope: string;
  scrollTop: number;
  distanceFromBottom: number;
  atBottom: boolean;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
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
  scope: string,
  metrics: ScrollMetrics,
): ConversationScrollSnapshot | null {
  if (!scope || scope.length > MAX_SCOPE_LENGTH) return null;
  const { scrollTop } = normalizedMetrics(metrics);
  const distanceFromBottom = conversationDistanceFromBottom(metrics);
  return {
    version: 1,
    scope,
    scrollTop,
    distanceFromBottom,
    atBottom: distanceFromBottom <= CONVERSATION_BOTTOM_THRESHOLD_PX,
  };
}

export function parseConversationScrollSnapshot(
  raw: string | null,
  expectedScope: string,
): ConversationScrollSnapshot | null {
  if (
    !raw ||
    raw.length > MAX_STORED_VALUE_LENGTH ||
    !expectedScope ||
    expectedScope.length > MAX_SCOPE_LENGTH
  )
    return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return null;
    const candidate = value as Record<string, unknown>;
    if (
      candidate.version !== 1 ||
      candidate.scope !== expectedScope ||
      !boundedNumber(candidate.scrollTop) ||
      !boundedNumber(candidate.distanceFromBottom) ||
      typeof candidate.atBottom !== "boolean"
    )
      return null;
    return {
      version: 1,
      scope: expectedScope,
      scrollTop: candidate.scrollTop,
      distanceFromBottom: candidate.distanceFromBottom,
      atBottom: candidate.atBottom,
    };
  } catch {
    return null;
  }
}

export function readConversationScrollSnapshot(
  storage: StorageLike,
  scope: string,
): ConversationScrollSnapshot | null {
  try {
    return parseConversationScrollSnapshot(
      storage.getItem(CONVERSATION_SCROLL_STORAGE_KEY),
      scope,
    );
  } catch {
    return null;
  }
}

export function writeConversationScrollSnapshot(
  storage: StorageLike,
  snapshot: ConversationScrollSnapshot | null,
): boolean {
  if (!snapshot) return false;
  try {
    storage.setItem(CONVERSATION_SCROLL_STORAGE_KEY, JSON.stringify(snapshot));
    return true;
  } catch {
    return false;
  }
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
