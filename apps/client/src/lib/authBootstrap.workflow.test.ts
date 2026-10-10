import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exchangeBootstrapSession } from "./authBootstrap";

const grant = "bootstrap_abcdefghijklmnopqrstuvwxyz123456";
const proof = "proof_abcdefghijklmnopqrstuvwxyz123456";

describe("application session startup", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.sessionStorage.clear();
    window.history.replaceState(
      null,
      "",
      `/bootstrap#grant=${grant}&runtime=browser`,
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("consumes the grant and retains the authenticated session for reload", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ requestProof: proof })));
    vi.stubGlobal("fetch", fetch);
    await exchangeBootstrapSession();
    expect(window.location.pathname).toBe("/app");
    expect(window.location.hash).toBe("");
    expect(window.sessionStorage.getItem("secure-comms-session-proof")).toBe(
      proof,
    );
    expect(fetch.mock.calls[0]?.[0]).toBe("/auth/exchange");
    expect(fetch.mock.calls[0]?.[1]?.credentials).toBe("same-origin");
    expect(fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts a stalled exchange instead of leaving the app on its loading screen", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(
        (_url, options) =>
          new Promise<Response>((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      ),
    );
    const failed = expect(exchangeBootstrapSession()).rejects.toThrow(
      "The local service did not respond in time",
    );
    await vi.advanceTimersByTimeAsync(15_000);
    await failed;
    expect(window.location.pathname).toBe("/bootstrap");
    expect(window.location.hash).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });
});
