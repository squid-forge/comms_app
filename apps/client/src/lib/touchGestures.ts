/**
 * Touch swipe recognition for drawer navigation on phones. The rules are pure
 * and unit-testable so the gesture thresholds stay honest outside the DOM.
 */

export interface TouchPoint {
  x: number;
  y: number;
  /** Timestamp in milliseconds; monotonic within one gesture. */
  at: number;
}

export interface SwipeOptions {
  /** How close to a screen edge a swipe must start to count as an edge swipe. */
  edgeWidth?: number;
  /** Minimum horizontal travel in CSS pixels. */
  minDistance?: number;
  /** Slower gestures are scrolling, not swiping. */
  maxDurationMs?: number;
  /** Horizontal dominance: travel must exceed vertical drift times this. */
  horizontalRatio?: number;
}

type SwipeZone = "left-edge" | "right-edge" | "body";

export interface SwipeGesture {
  direction: "left" | "right";
  zone: SwipeZone;
  distance: number;
}

const DEFAULTS: Required<SwipeOptions> = {
  edgeWidth: 28,
  minDistance: 56,
  maxDurationMs: 700,
  horizontalRatio: 1.5,
};

/** Classify one horizontal touch swipe, or return null for everything else. */
export function detectSwipe(
  start: TouchPoint,
  end: TouchPoint,
  viewportWidth: number,
  options: SwipeOptions = {},
): SwipeGesture | null {
  const { edgeWidth, minDistance, maxDurationMs, horizontalRatio } = {
    ...DEFAULTS,
    ...options,
  };
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const duration = end.at - start.at;
  if (![dx, dy, duration].every(Number.isFinite)) return null;
  if (duration < 0 || duration > maxDurationMs) return null;
  const distance = Math.abs(dx);
  if (distance < minDistance) return null;
  if (distance < Math.abs(dy) * horizontalRatio) return null;
  const zone: SwipeZone =
    start.x <= edgeWidth
      ? "left-edge"
      : start.x >= viewportWidth - edgeWidth
        ? "right-edge"
        : "body";
  return { direction: dx > 0 ? "right" : "left", zone, distance };
}

const INTERACTIVE_SELECTOR =
  'button, a, input, textarea, select, summary, label, audio, video, [role="separator"]';

/**
 * Whether a touch started on a control that owns horizontal gestures of its
 * own. Duck-typed so this stays usable in non-DOM unit tests.
 */
export function isInteractiveTouchTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as { closest?: (selector: string) => unknown };
  return typeof element.closest === "function"
    ? Boolean(element.closest(INTERACTIVE_SELECTOR))
    : false;
}

export interface DrawerGestureConfig {
  /** Gestures apply only on drawer viewports outside modals and the stage. */
  enabled: () => boolean;
  /** Current window width for edge detection. */
  viewportWidth: () => number;
  contactsOpen: () => boolean;
  settingsOpen: () => boolean;
  drawerOpen: () => boolean;
  onOpenContacts: () => void;
  onOpenSettings: () => void;
  onCloseDrawers: () => void;
}

const MODAL_SELECTOR =
  "dialog, .contact-dialog, .media-viewer, .welcome-dialog, .message-menu";

/**
 * Attach drawer-navigation swipes to a target: edge swipes open the matching
 * side panel and swiping an open drawer toward its edge closes it. Returns the
 * detach function.
 */
export function attachDrawerGestures(
  target: EventTarget,
  config: DrawerGestureConfig,
): () => void {
  let start: (TouchPoint & { interactive: boolean }) | null = null;
  const clear = () => {
    start = null;
  };
  const onTouchStart = (event: Event) => {
    const touchEvent = event as TouchEvent;
    start = null;
    if (!config.enabled()) return;
    if (touchEvent.touches.length !== 1) return;
    const origin = touchEvent.target;
    if (
      typeof Element !== "undefined" &&
      origin instanceof Element &&
      origin.closest(MODAL_SELECTOR)
    )
      return;
    const touch = touchEvent.touches[0];
    if (!touch) return;
    start = {
      x: touch.clientX,
      y: touch.clientY,
      at: touchEvent.timeStamp || Date.now(),
      interactive: isInteractiveTouchTarget(origin),
    };
  };
  const onTouchEnd = (event: Event) => {
    const touchEvent = event as TouchEvent;
    const began = start;
    start = null;
    if (!began) return;
    const touch = touchEvent.changedTouches[0];
    if (!touch) return;
    const gesture = detectSwipe(
      { x: began.x, y: began.y, at: began.at },
      {
        x: touch.clientX,
        y: touch.clientY,
        at: touchEvent.timeStamp || Date.now(),
      },
      config.viewportWidth(),
    );
    if (!gesture) return;
    // Swiping an open drawer toward its edge closes it.
    const closeContacts =
      config.drawerOpen() &&
      config.contactsOpen() &&
      gesture.direction === "left";
    const closeSettings =
      config.drawerOpen() &&
      config.settingsOpen() &&
      gesture.direction === "right";
    if (closeContacts || closeSettings) {
      config.onCloseDrawers();
      return;
    }
    if (config.drawerOpen() || began.interactive) return;
    // Edge swipes open the matching side panel.
    if (gesture.zone === "left-edge" && gesture.direction === "right") {
      config.onOpenContacts();
    } else if (gesture.zone === "right-edge" && gesture.direction === "left") {
      config.onOpenSettings();
    }
  };
  target.addEventListener("touchstart", onTouchStart, { passive: true });
  target.addEventListener("touchend", onTouchEnd, { passive: true });
  target.addEventListener("touchcancel", clear, { passive: true });
  return () => {
    target.removeEventListener("touchstart", onTouchStart);
    target.removeEventListener("touchend", onTouchEnd);
    target.removeEventListener("touchcancel", clear);
  };
}
