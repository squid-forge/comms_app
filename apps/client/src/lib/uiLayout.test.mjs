import assert from "node:assert/strict";
import test from "node:test";
import {
  CONNECTION_INDICATOR_KEY,
  DRAWER_VIEWPORT_QUERY,
  normalizeSidebarState,
  persistConnectionIndicatorHidden,
  readConnectionIndicatorHidden,
  readSidebarState,
  toggleSidebar,
} from "./uiLayout.ts";

test("the responsive drawer breakpoint covers tablet-sized layouts", () => {
  assert.equal(DRAWER_VIEWPORT_QUERY, "(max-width: 1100px)");
});

test("right-side panels are mutually exclusive on constrained viewports", () => {
  assert.deepEqual(
    toggleSidebar({ contactsOpen: true, settingsOpen: false }, "settings"),
    { contactsOpen: false, settingsOpen: true },
  );
});

test("wide layouts also expose only one right-side panel", () => {
  assert.deepEqual(
    toggleSidebar({ contactsOpen: true, settingsOpen: false }, "settings"),
    { contactsOpen: false, settingsOpen: true },
  );
});

test("an existing two-panel state is normalized at every viewport", () => {
  assert.deepEqual(
    normalizeSidebarState({ contactsOpen: true, settingsOpen: true }),
    { contactsOpen: true, settingsOpen: false },
  );
});

test("stored wide-screen state is normalized when restored", () => {
  assert.deepEqual(
    readSidebarState(
      JSON.stringify({ contactsOpen: true, settingsOpen: true }),
    ),
    { contactsOpen: true, settingsOpen: false },
  );
});

test("legacy log-panel state restores as Settings", () => {
  assert.deepEqual(
    readSidebarState(JSON.stringify({ contactsOpen: false, logsOpen: true })),
    { contactsOpen: false, settingsOpen: true },
  );
});

test("malformed or oversized stored state fails closed", () => {
  assert.deepEqual(readSidebarState("{broken"), {
    contactsOpen: false,
    settingsOpen: false,
  });
  assert.deepEqual(
    readSidebarState(JSON.stringify({ contactsOpen: true, padding: "x".repeat(600) })),
    { contactsOpen: false, settingsOpen: false },
  );
  assert.deepEqual(readSidebarState("[]"), {
    contactsOpen: false,
    settingsOpen: false,
  });
});

test("connection indicator visibility preference round-trips", () => {
  assert.equal(readConnectionIndicatorHidden(null), false);
  assert.equal(readConnectionIndicatorHidden("shown"), false);
  assert.equal(readConnectionIndicatorHidden("hidden"), true);
  const values = new Map();
  persistConnectionIndicatorHidden(true, {
    setItem: (key, value) => values.set(key, value),
  });
  assert.equal(values.get(CONNECTION_INDICATOR_KEY), "hidden");
  persistConnectionIndicatorHidden(false, {
    setItem: (key, value) => values.set(key, value),
  });
  assert.equal(values.get(CONNECTION_INDICATOR_KEY), "shown");
});

test("indicator preference persistence tolerates full or hostile storage", () => {
  persistConnectionIndicatorHidden(true, {
    setItem() {
      throw new Error("QuotaExceededError");
    },
  });
});
