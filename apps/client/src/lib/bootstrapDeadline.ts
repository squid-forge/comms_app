export type DeadlineResult<T> =
  { timedOut: false; value: T } | { timedOut: true };

/**
 * Bound one bootstrap operation so a native bridge promise that never settles
 * cannot bypass the overall startup deadline.
 */
export async function settleWithin<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<DeadlineResult<T>> {
  if (timeoutMs <= 0) return { timedOut: true };

  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  const timeout = new Promise<DeadlineResult<T>>((resolve) => {
    timer = globalThis.setTimeout(() => resolve({ timedOut: true }), timeoutMs);
  });
  try {
    return await Promise.race([
      operation.then((value): DeadlineResult<T> => ({
        timedOut: false,
        value,
      })),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) globalThis.clearTimeout(timer);
  }
}
