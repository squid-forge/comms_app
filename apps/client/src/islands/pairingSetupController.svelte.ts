import { retainSetupPairingLink } from "../lib/pairingScope.js";

export class PairingSetupController {
  open = $state(false);
  active = $state(false);
  step: 1 | 2 = $state<1 | 2>(1);
  contactName = $state("");
  peerLink = $state("");
  handshake = $state("");

  rememberHandshake(availableHandshake: string): void {
    this.handshake = retainSetupPairingLink(this.handshake, availableHandshake);
  }

  begin(availableHandshake: string): void {
    if (!this.active) {
      this.active = true;
      this.step = 1;
      this.contactName = "";
      this.peerLink = "";
      this.handshake = "";
    }
    this.rememberHandshake(availableHandshake);
    this.open = true;
  }

  reviewVerification(): void {
    this.step = 2;
    this.open = true;
  }

  paired(): void {
    this.active = true;
    this.peerLink = "";
    this.step = 2;
  }

  close(): void {
    this.open = false;
  }

  finish(): void {
    this.open = false;
    this.active = false;
    this.step = 1;
    this.contactName = "";
    this.peerLink = "";
    this.handshake = "";
  }
}
