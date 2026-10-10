import { storeSessionProof } from "./sessionProof.ts";

export interface BootstrapGrant {
  grant: string;
  runtime: "browser" | "tauri-android";
}

export function parseBootstrapFragment(hash: string): BootstrapGrant | null {
  const params = new URLSearchParams(
    hash.startsWith("#") ? hash.slice(1) : hash,
  );
  const keys = [...params.keys()].sort();
  if (keys.join(",") !== "grant,runtime") return null;
  const grant = params.get("grant") || "";
  const runtime = params.get("runtime") || "";
  if (!/^bootstrap_[A-Za-z0-9_-]{32,256}$/.test(grant)) return null;
  if (!["browser", "tauri-android"].includes(runtime)) return null;
  return { grant, runtime: runtime as BootstrapGrant["runtime"] };
}

export async function exchangeBootstrapSession(): Promise<void> {
  if (window.location.pathname !== "/bootstrap") return;
  const bootstrap = parseBootstrapFragment(window.location.hash);
  if (!bootstrap)
    throw new Error(
      "This startup link is missing or invalid. Restart Secure Comms.",
    );

  // Remove the grant from visible history before making the exchange. URL
  // fragments are not sent to the server or in Referer headers.
  window.history.replaceState(null, "", "/bootstrap");
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch("/auth/exchange", {
      method: "POST",
      signal: controller.signal,
      credentials: "same-origin",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      headers: {
        "content-type": "application/json",
        "x-secure-comms-bootstrap": "1",
      },
      body: JSON.stringify(bootstrap),
    });
    if (!response.ok) {
      throw new Error(
        "This startup link has expired or was already used. Restart Secure Comms.",
      );
    }
    const payload: unknown = await response.json().catch(() => null);
    if (
      !payload ||
      typeof payload !== "object" ||
      !("requestProof" in payload) ||
      !storeSessionProof(payload.requestProof)
    ) {
      throw new Error(
        "Your session could not be verified. Restart Secure Comms.",
      );
    }
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(
        "The local service did not respond in time. Restart Secure Comms and try again.",
        { cause: error },
      );
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
  window.history.replaceState(null, "", "/app");
}
