import { api } from "./api.ts";
import { storeSessionProof } from "./sessionProof.ts";

const INITIAL_ROTATION_DELAY_MS = 60_000;
const RETRY_DELAY_MS = 5 * 60_000;
const MIN_ROTATION_DELAY_MS = 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Rotate both local auth factors without changing the logical session owner. */
export function rotateSessionPeriodically({
  rotateSession = api.rotateSession,
  setTimeoutFn = (callback, delay) => window.setTimeout(callback, delay),
  clearTimeoutFn = (timer) => window.clearTimeout(timer),
}: {
  rotateSession?: typeof api.rotateSession;
  setTimeoutFn?: (callback: () => void, delay: number) => number;
  clearTimeoutFn?: (timer: number) => void;
} = {}): () => void {
  let stopped = false;
  let timer = 0;
  const schedule = (delay: number) => {
    if (stopped) return;
    clearTimeoutFn(timer);
    timer = setTimeoutFn(
      () => {
        void rotate();
      },
      Math.max(MIN_ROTATION_DELAY_MS, delay),
    );
  };
  const rotate = async () => {
    try {
      const response = await rotateSession();
      if (stopped) return;
      const rotationDelay = secondsToTimerDelay(response.rotateAfterSeconds);
      if (
        !isPositiveSafeInteger(response.absoluteLifetimeSeconds) ||
        rotationDelay === null ||
        !storeSessionProof(response.requestProof)
      ) {
        throw new Error(
          "local service returned invalid rotated session credentials",
        );
      }
      schedule(rotationDelay);
    } catch {
      schedule(RETRY_DELAY_MS);
    }
  };
  schedule(INITIAL_ROTATION_DELAY_MS);
  return () => {
    stopped = true;
    clearTimeoutFn(timer);
  };
}

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function secondsToTimerDelay(value: number): number | null {
  if (
    !isPositiveSafeInteger(value) ||
    value > Math.floor(MAX_TIMER_DELAY_MS / 1_000)
  ) {
    return null;
  }
  return value * 1_000;
}
