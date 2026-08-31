export function monotonicNow(): number {
  const clock = globalThis.performance;
  return clock && typeof clock.now === "function" ? clock.now() : Date.now();
}
