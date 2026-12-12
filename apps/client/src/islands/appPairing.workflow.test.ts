import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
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
  afterEach(() => vi.restoreAllMocks());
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

  it("refreshes the relay link once per draft and retains it for the reciprocal exchange", async () => {
    const app = new AppRuntime();
    const freshLink = "securecomms://connect?profile=fresh";
    app.handshake = "securecomms://connect?profile=stale";
    const handshake = vi.spyOn(api, "handshake").mockResolvedValue({
      handshakeLink: freshLink,
    });
    app.contactActions.openAddContact();
    expect(app.pairingSetup.handshake).toBe("");
    await vi.waitFor(() => expect(app.pairingSetup.handshake).toBe(freshLink));
    app.contactActions.closeAddContact();
    app.contactActions.openAddContact();
    expect(app.pairingSetup.handshake).toBe(freshLink);
    expect(handshake).toHaveBeenCalledOnce();
    app.sync.destroy();
  });

  it("discards a delivered message after switching to another contact", async () => {
    const app = new AppRuntime();
    await app.applyContext(context("pairing-casey", true));
    let finish!: (value: Awaited<ReturnType<typeof api.message>>) => void;
    vi.spyOn(api, "message").mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const sending = app.messageActions.send("Previous contact message", null);
    const pending = app.messages[0]!;
    await app.applyContext(context("pairing-new-contact", true));
    finish({
      accepted: true,
      pairingId: "pairing-casey",
      message: {
        ...pending,
        messageId: "confirmed-old-message",
        pairingId: "pairing-casey",
      },
    });
    await sending;
    expect(app.pairingId).toBe("pairing-new-contact");
    expect(app.messages).toEqual([]);
    expect(app.majorNotice).toBeNull();
    expect(app.minorNotice).toBeNull();
    app.sync.destroy();
  });

  it("waits for a usable relay link even when an older link was cached", async () => {
    const app = new AppRuntime();
    const freshLink = "securecomms://connect?profile=ready";
    app.handshake = "securecomms://connect?profile=stale";
    vi.spyOn(api, "handshake")
      .mockResolvedValueOnce({ handshakeLink: "", relayReady: false })
      .mockResolvedValueOnce({ handshakeLink: freshLink, relayReady: true });
    app.contactActions.openAddContact();
    await vi.waitFor(() =>
      expect(app.pairingSetup.handshakeError).toMatch(/relay/),
    );
    expect(app.pairingSetup.handshake).toBe("");
    await app.contactActions.refreshSetupHandshake();
    expect(app.pairingSetup.handshakeError).toBe("");
    expect(app.pairingSetup.handshake).toBe(freshLink);
    app.sync.destroy();
  });

  it("does not restore state when a settings response arrives after teardown", async () => {
    const app = new AppRuntime();
    let finish!: (value: Context) => void;
    vi.spyOn(api, "settings").mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const messages = vi.spyOn(api, "messages");
    const syncing = app.sync.resyncClientState();
    app.sync.destroy();
    finish(context("pairing-casey", true));
    await syncing;
    expect(app.context).toBeNull();
    expect(app.syncBusy).toBe(false);
    expect(messages).not.toHaveBeenCalled();
  });
  it("expires routine confirmations while keeping an important notice", async () => {
    vi.useFakeTimers();
    const app = new AppRuntime();
    try {
      app.tell("The operation could not finish.", "error");
      await app.run(() => {
        app.tell("Copied to clipboard.", "ok");
        return Promise.resolve();
      });
      expect(app.majorNotice?.message).toBe("The operation could not finish.");
      expect(app.minorNotice?.message).toBe("Copied to clipboard.");
      await vi.advanceTimersByTimeAsync(2500);
      expect(app.minorNotice).toBeNull();
      expect(app.majorNotice?.message).toBe("The operation could not finish.");
      app.dismissMajorNotice();
      expect(app.majorNotice).toBeNull();
    } finally {
      app.sync.destroy();
      vi.useRealTimers();
    }
  });
  it("does not unpair the new contact when confirmation resolves after switching", async () => {
    const app = new AppRuntime();
    await app.applyContext(context("pairing-casey", true));
    let confirm!: (approved: boolean) => void;
    vi.spyOn(app, "askConfirmation").mockReturnValueOnce(
      new Promise((resolve) => {
        confirm = resolve;
      }),
    );
    const rotate = vi.spyOn(api, "rotateInviteKey");
    const unpairing = app.contactActions.unpairPeer();
    await app.applyContext(context("pairing-new-contact", true));
    confirm(true);
    await unpairing;
    expect(rotate).not.toHaveBeenCalled();
    expect(app.pairingId).toBe("pairing-new-contact");
    app.sync.destroy();
  });
  it("cancels a file deletion whose confirmation belongs to the previous contact", async () => {
    const app = new AppRuntime();
    await app.applyContext(context("pairing-casey", true));
    app.localServiceState = "connected";
    let confirm!: (approved: boolean) => void;
    vi.spyOn(app, "askConfirmation").mockReturnValueOnce(
      new Promise((resolve) => {
        confirm = resolve;
      }),
    );
    const remove = vi.spyOn(api, "deleteFileBoth");
    const deleting = app.transferActions.deleteFileForBoth("previous-transfer");
    await app.applyContext(context("pairing-new-contact", true));
    confirm(true);
    await deleting;
    expect(remove).not.toHaveBeenCalled();
    app.sync.destroy();
  });
});
