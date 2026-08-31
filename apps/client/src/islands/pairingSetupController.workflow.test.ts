import { describe, expect, it } from "vitest";
import { PairingSetupController } from "./pairingSetupController.svelte.js";

describe("PairingSetupController", () => {
  it("retains a named pairing draft when its dialog closes", () => {
    const setup = new PairingSetupController();
    setup.begin("securecomms://connect?profile=mine");
    setup.contactName = "Casey";
    setup.peerLink = "securecomms://connect?profile=theirs";

    setup.close();
    setup.begin("securecomms://connect?profile=new-link");

    expect(setup.active).toBe(true);
    expect(setup.contactName).toBe("Casey");
    expect(setup.peerLink).toBe("securecomms://connect?profile=theirs");
    expect(setup.handshake).toBe("securecomms://connect?profile=mine");
  });

  it("keeps the original sharing link through pairing and clears on finish", () => {
    const setup = new PairingSetupController();
    setup.begin("securecomms://connect?profile=original");
    setup.contactName = "Casey";
    setup.peerLink = "securecomms://connect?profile=theirs";

    setup.paired();

    expect(setup.step).toBe(2);
    expect(setup.peerLink).toBe("");
    expect(setup.handshake).toContain("profile=original");

    setup.finish();
    expect(setup.active).toBe(false);
    expect(setup.contactName).toBe("");
    expect(setup.handshake).toBe("");
  });

  it("reconciles an externally completed pairing instead of retaining step one", () => {
    const setup = new PairingSetupController();
    setup.begin("securecomms://connect?profile=mine", "current-pairing");

    setup.synchronizePeer("current-pairing", false, "Current contact");
    expect(setup.step).toBe(1);
    expect(setup.contactName).toBe("");

    setup.synchronizePeer("pairing-from-peer", false, "Casey");
    expect(setup.active).toBe(true);
    expect(setup.step).toBe(2);
    expect(setup.contactName).toBe("Casey");

    setup.synchronizePeer("pairing-from-peer", true, "Casey");
    expect(setup.active).toBe(false);
    expect(setup.open).toBe(false);
  });
});
