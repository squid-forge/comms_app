export async function trackAppBlobUrls(context) {
  await context.addInitScript(() => {
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    const sizes = new Map();
    let bytes = 0;
    URL.createObjectURL = (object) => {
      const url = create(object);
      if (object instanceof Blob) {
        sizes.set(url, object.size);
        bytes += object.size;
      }
      return url;
    };
    URL.revokeObjectURL = (url) => {
      const key = String(url);
      revoke(key);
      bytes -= sizes.get(key) ?? 0;
      sizes.delete(key);
    };
    Object.defineProperty(globalThis, "readMeasuredAppBlobBytes", {
      value: () => bytes,
    });
  });
}

export async function sampleAppPages(pages) {
  const measurements = await Promise.all(
    pages.map(async (page) => {
      const session = await page.context().newCDPSession(page);
      try {
        const [{ id }, usage, blobBytes] = await Promise.all([
          session.send("Runtime.getIsolateId"),
          session.send("Runtime.getHeapUsage"),
          page.evaluate(() => globalThis.readMeasuredAppBlobBytes()),
        ]);
        const heapBytes = [
          usage.usedSize,
          usage.embedderHeapUsedSize,
          usage.backingStorageSize,
        ];
        if (
          !id ||
          ![...heapBytes, blobBytes].every(
            (value) => Number.isSafeInteger(value) && value >= 0,
          )
        ) {
          throw new Error("Chromium returned incomplete app memory counters.");
        }
        return {
          id,
          heapBytes: heapBytes.reduce((a, b) => a + b, 0),
          blobBytes,
        };
      } finally {
        await session.detach();
      }
    }),
  );
  const isolates = new Map();
  let blobBytes = 0;
  for (const page of measurements) {
    isolates.set(page.id, Math.max(isolates.get(page.id) ?? 0, page.heapBytes));
    blobBytes += page.blobBytes;
  }
  const heapBytes = [...isolates.values()].reduce((a, b) => a + b, 0);
  return { heapBytes, blobBytes, totalBytes: heapBytes + blobBytes };
}

export async function startAppPageMemorySampling(groups, intervalMs = 500) {
  const read = () => Promise.all(groups.map(sampleAppPages));
  const samples = [await read()];
  let pending;
  let failure;
  const timer = setInterval(() => {
    if (pending || failure) return;
    pending = read()
      .then((sample) => samples.push(sample))
      .catch((error) => {
        failure = error;
      })
      .finally(() => {
        pending = null;
      });
  }, intervalMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await pending;
    if (failure) throw failure;
    samples.push(await read());
    return {
      intervalMs,
      samples: samples.length,
      peaks: groups.map((_, index) =>
        samples
          .map((sample) => sample[index])
          .reduce((peak, value) =>
            value.totalBytes > peak.totalBytes ? value : peak,
          ),
      ),
    };
  };
}
