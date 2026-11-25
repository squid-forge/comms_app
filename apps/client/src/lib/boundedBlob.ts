/** Read a response without buffering more than the caller's byte budget. */
export async function readBoundedBlob(
  response: Response,
  maxBytes: number,
): Promise<Blob> {
  const type = response.headers.get("content-type") || "";
  const reader = response.body?.getReader();
  if (!reader) return new Blob([], { type });
  const chunks: BlobPart[] = [];
  let bytes = 0;
  try {
    if (Number(response.headers.get("content-length")) > maxBytes)
      throw new RangeError("File response exceeds its byte limit");
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new Blob(chunks, { type });
      bytes += value.byteLength;
      if (bytes > maxBytes)
        throw new RangeError("File response exceeds its byte limit");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}
