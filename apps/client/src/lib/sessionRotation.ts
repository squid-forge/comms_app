import { api } from "./api.ts";
import { storeSessionProof } from "./sessionProof.ts";

const INITIAL_ROTATION_DELAY_MS = 60_000;
const RETRY_DELAY_MS = 5 * 60_000;
const MIN_ROTATION_DELAY_MS = 60_000;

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
      if (
        !Number.isFinite(response.absoluteLifetimeSeconds) ||
        response.absoluteLifetimeSeconds <= 0 ||
        !Number.isFinite(response.rotateAfterSeconds) ||
        response.rotateAfterSeconds <= 0 ||
        !storeSessionProof(response.requestProof)
      ) {
        throw new Error(
          "local service returned invalid rotated session credentials",
        );
      }
      schedule(response.rotateAfterSeconds * 1_000);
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
