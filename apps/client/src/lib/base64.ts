const BASE64_STRING_CHUNK_BYTES = 0x8000;

function bytesToBinaryString(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (
    let index = 0;
    index < bytes.length;
    index += BASE64_STRING_CHUNK_BYTES
  ) {
    chunks.push(
      String.fromCharCode(
        ...bytes.subarray(index, index + BASE64_STRING_CHUNK_BYTES),
      ),
    );
  }
  return chunks.join("");
}

export function bytesToBase64(bytes: Uint8Array): string {
  return btoa(bytesToBinaryString(bytes));
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function base64UrlToBytes(value: string): Uint8Array {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
