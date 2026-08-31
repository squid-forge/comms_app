import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "../lib/types";
import { AppRuntime } from "./appRuntime.svelte.js";

function context(pairingId: string, verified: boolean): Context {
  const relationshipId = pairingId ? "relationship-casey" : "";
  return {
    settings: {
      displayName: "Local user",
      identityConfigured: true,
      peer: {
        label: pairingId ? "Casey" : "Not paired",
        relationshipId,
        pairingId,
        verified,
      },
      storage: { mode: "", gpgRecipient: "" },
      contacts: pairingId
        ? [
            {
              relationshipId,
              pairingId,
              nickname: "Casey",
              verified,
              lastSeenAt: "2026-08-31T00:00:00Z",
            },
          ]
        : [],
    },
    protocol: {
      file: { chunkBytes: 512 * 1024, batchChunks: 2 },
      media: {
        packetBytes: 64 * 1024,
        batchPackets: 2,
        recorderSliceMs: 500,
        maxPendingBlobs: 4,
        maxPartialPackets: 32,
        maxRemoteQueue: 8,
        qualities: [],
      },
    },
  };
}

describe("application pairing presentation", () => {
  beforeEach(() => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  });

  it("advances a retained draft when an authoritative peer pairing arrives", async () => {
    const app = new AppRuntime();
    await app.applyContext(context("", false));
    app.pairingSetup.begin("securecomms://connect?profile=mine", app.pairingId);

    await app.applyContext(context("pairing-casey", false));

    expect(app.pairingSetup.active).toBe(true);
    expect(app.pairingSetup.step).toBe(2);
    expect(app.pairingSetup.contactName).toBe("Casey");

    await app.applyContext(context("pairing-casey", true));
    expect(app.pairingSetup.active).toBe(false);
    expect(app.pairingSetup.open).toBe(false);
  });
});
