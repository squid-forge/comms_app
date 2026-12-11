import assert from "node:assert/strict";
import test from "node:test";
import {
  attachDrawerGestures,
  detectSwipe,
  isInteractiveTouchTarget,
} from "./touchGestures.ts";

const point = (x, y, at) => ({ x, y, at });

test("edge swipes are classified by zone and direction", () => {
  const open = detectSwipe(point(10, 300, 0), point(180, 310, 200), 390);
  assert.deepEqual(open, {
    direction: "right",
    zone: "left-edge",
    distance: 170,
  });
  const settings = detectSwipe(
    point(385, 300, 0),
    point(220, 305, 180),
    390,
  );
  assert.deepEqual(settings, {
    direction: "left",
    zone: "right-edge",
    distance: 165,
  });
  const body = detectSwipe(point(200, 220, 0), point(60, 230, 250), 390);
  assert.deepEqual(body, {
    direction: "left",
    zone: "body",
    distance: 140,
  });
});

test("scrolls, taps, and slow gestures are not swipes", () => {
  // Vertical scrolling drifts further vertically than horizontally.
  assert.equal(
    detectSwipe(point(200, 50, 0), point(230, 260, 200), 390),
    null,
  );
  // Too short to be intentional.
  assert.equal(
    detectSwipe(point(10, 300, 0), point(40, 302, 200), 390),
    null,
  );
  // Slow drags are not flicks.
  assert.equal(
    detectSwipe(point(10, 300, 0), point(180, 300, 2_000), 390),
    null,
  );
  // Non-finite coordinates never produce a gesture.
  assert.equal(
    detectSwipe(
      point(Number.NaN, 300, 0),
      point(180, 300, 200),
      390,
    ),
    null,
  );
});

test("interactive targets are detected by ancestry", () => {
  const insideButton = {
    closest: (selector) => (selector.includes("button") ? {} : null),
  };
  const resizeGrip = {
    closest: (selector) => (selector.includes("separator") ? {} : null),
  };
  const plainPanel = { closest: () => null };
  assert.equal(isInteractiveTouchTarget(insideButton), true);
  // Drag grips own their horizontal drags and must not start drawer swipes.
  assert.equal(isInteractiveTouchTarget(resizeGrip), true);
  assert.equal(isInteractiveTouchTarget(plainPanel), false);
  assert.equal(isInteractiveTouchTarget(null), false);
  assert.equal(isInteractiveTouchTarget({}), false);
});

test("attached drawer gestures open and close side panels", () => {
  const calls = [];
  let contactsOpen = false;
  let settingsOpen = false;
  const target = new EventTarget();
  const detach = attachDrawerGestures(target, {
    enabled: () => true,
    viewportWidth: () => 390,
    contactsOpen: () => contactsOpen,
    settingsOpen: () => settingsOpen,
    drawerOpen: () => contactsOpen || settingsOpen,
    onOpenContacts: () => {
      contactsOpen = true;
      calls.push("open-contacts");
    },
    onOpenSettings: () => {
      settingsOpen = true;
      calls.push("open-settings");
    },
    onCloseDrawers: () => {
      contactsOpen = false;
      settingsOpen = false;
      calls.push("close");
    },
  });
  const swipe = (type, touches, changedTouches) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { touches, changedTouches });
    target.dispatchEvent(event);
  };

  // A left-edge swipe opens Contacts.
  swipe("touchstart", [{ clientX: 8, clientY: 300 }], []);
  swipe("touchend", [], [{ clientX: 220, clientY: 308 }]);
  assert.deepEqual(calls, ["open-contacts"]);

  // Swiping the open drawer toward its edge closes it.
  swipe("touchstart", [{ clientX: 220, clientY: 300 }], []);
  swipe("touchend", [], [{ clientX: 60, clientY: 304 }]);
  assert.deepEqual(calls, ["open-contacts", "close"]);

  // A right-edge swipe opens Settings.
  swipe("touchstart", [{ clientX: 382, clientY: 300 }], []);
  swipe("touchend", [], [{ clientX: 180, clientY: 295 }]);
  assert.deepEqual(calls, ["open-contacts", "close", "open-settings"]);

  // Swiping the settings drawer closed works from the body as well.
  swipe("touchstart", [{ clientX: 60, clientY: 300 }], []);
  swipe("touchend", [], [{ clientX: 220, clientY: 304 }]);
  assert.deepEqual(calls, ["open-contacts", "close", "open-settings", "close"]);

  // Detaching stops all further gestures.
  detach();
  swipe("touchstart", [{ clientX: 8, clientY: 300 }], []);
  swipe("touchend", [], [{ clientX: 220, clientY: 308 }]);
  assert.deepEqual(calls, ["open-contacts", "close", "open-settings", "close"]);
});