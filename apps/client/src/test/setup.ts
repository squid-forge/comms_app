import { cleanup } from "@testing-library/svelte";
import { afterEach, vi } from "vitest";

// Node 26 exposes a warning-only global localStorage unless a backing file is
// configured. Component code should exercise jsdom's origin-scoped storage.
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: window.localStorage,
});

afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
  window.localStorage?.clear();
});

Object.defineProperty(HTMLMediaElement.prototype, "play", {
  configurable: true,
  value: vi.fn(() => Promise.resolve()),
});
