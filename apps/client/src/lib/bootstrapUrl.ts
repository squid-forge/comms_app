/**
 * Accept only the authenticated application route on a loopback HTTP origin.
 * The URL is supplied by the native bridge; validating it here prevents a
 * buggy or compromised bridge from navigating the WebView to a remote origin.
 */
export function isLoopbackBackendUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" || parsed.username || parsed.password)
    return false;
  if (parsed.pathname !== "/bootstrap" || parsed.search) return false;
  // Validate the raw authority too: URL normalisation would otherwise turn
  // alternate numeric spellings such as `127.1` into 127.0.0.1 and removes an
  // explicitly written default port from `parsed.port`.
  const authority = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([0-9]{1,5})\//.exec(
    value,
  );
  const port = Number(authority?.[1]);
  if (!authority || !Number.isInteger(port) || port < 1 || port > 65_535)
    return false;
  const fragment = new URLSearchParams(parsed.hash.slice(1));
  const fragmentKeys = [...fragment.keys()].sort();
  if (fragmentKeys.join(",") !== "grant,runtime") return false;
  const grant = fragment.get("grant");
  const runtime = fragment.get("runtime");
  if (!grant || !/^bootstrap_[A-Za-z0-9_-]{32,256}$/.test(grant)) return false;
  if (runtime !== "tauri-android") return false;
  // Use exact IP literals only; accepting a hostname would let local
  // name-resolution changes send the bearer bootstrap query elsewhere.
  return ["127.0.0.1", "[::1]"].includes(parsed.hostname);
}
