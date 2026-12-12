import { tick } from "svelte";
import { SvelteDate } from "svelte/reactivity";
import { api, ClientRequestError } from "../lib/api";
import * as actionError from "../lib/actionError";
import {
  ContactRoster,
  setContactLabel,
  upsertContact,
  withoutContact,
  type Contact,
} from "../lib/contacts";
import { sanitizeDisplayName } from "../lib/sanitize";
import type { AppRuntime } from "./appRuntime.svelte.js";

export class ContactsController {
  private handshakeRequest = 0;

  constructor(private readonly host: AppRuntime) {}
  rememberContact = (contactName = "") => {
    const peer = this.host.context?.settings.peer;
    if (!peer?.relationshipId || !peer.pairingId) return;
    const existing = this.host.contacts.find(
      (contact) => contact.relationshipId === peer.relationshipId,
    );
    const requestedName = sanitizeDisplayName(contactName);
    if (
      !requestedName &&
      existing?.verified === peer.verified &&
      Date.now() - Date.parse(existing.lastSeenAt) < 60000
    )
      return;
    this.contactRoster.update(
      upsertContact(this.host.contacts, {
        relationshipId: peer.relationshipId,
        pairingId: peer.pairingId,
        nickname: requestedName || existing?.nickname || peer.label || "Peer",
        verified: peer.verified,
      }),
    );
  };
  synchronizeActiveContact = () => {
    const peer = this.host.context?.settings.peer;
    if (!peer?.relationshipId || !peer.pairingId) return;
    const existing = this.host.contacts.find(
      (contact) => contact.relationshipId === peer.relationshipId,
    );
    if (!existing) {
      this.rememberContact(peer.label);
      return;
    }
    if (
      existing.pairingId === peer.pairingId &&
      existing.verified === peer.verified
    )
      return;
    this.contactRoster.update(
      upsertContact(this.host.contacts, {
        ...existing,
        pairingId: peer.pairingId,
        verified: peer.verified,
        lastSeenAt: existing.lastSeenAt,
      }),
    );
  };
  openAddContact = (initialStep: 1 | 2 = 1) => {
    const setup = this.host.pairingSetup;
    if (initialStep === 2 && (!setup.active || setup.step === 2)) {
      if (!setup.active) setup.contactName = this.host.activeContactName;
      setup.reviewVerification();
      return;
    }
    if (initialStep === 2) {
      this.host.tell(
        "Complete or discard the current contact setup first.",
        "info",
      );
    }
    setup.begin("", this.host.pairingId);
    if (!setup.handshake) void this.refreshSetupHandshake();
  };

  refreshSetupHandshake = async () => {
    const setup = this.host.pairingSetup;
    const request = ++this.handshakeRequest;
    setup.handshakeError = "";
    let link = this.host.handshake;
    let error = "Could not load your pairing link.";
    try {
      const result = await api.handshake();
      link = result.handshakeLink;
      if (result.relayReady === false) {
        error =
          "Waiting for the pairing relay. Check this device’s internet connection and retry.";
      }
    } catch {
      // Retain a previously issued link if refreshing the relay route fails.
    }
    if (
      request === this.handshakeRequest &&
      setup.active &&
      setup.step === 1 &&
      !this.host.sessionEnded
    ) {
      setup.rememberHandshake(link);
      if (!link) setup.handshakeError = error;
    }
  };
  closeAddContact = () => {
    this.host.pairingSetup.close();
  };
  discardAddContact = () => {
    this.handshakeRequest += 1;
    this.host.pairingSetup.finish();
  };
  selectContact = async (contact: Contact) => {
    if (contact.relationshipId === this.host.relationshipId) {
      this.contactRoster.update(
        upsertContact(this.host.contacts, {
          ...contact,
          verified: this.host.peerVerified,
        }),
      );
      if (!this.host.peerVerified) this.openAddContact(2);
      else {
        this.host.presentation.applySidebarState({
          contactsOpen: false,
          settingsOpen: this.host.settingsOpen,
        });
        void tick().then(this.host.messageActions.focusComposer);
      }
      return;
    }
    await this.host.run(async () => {
      try {
        await this.host.applyContext(
          await api.activePeer(contact.relationshipId),
        );
      } catch (error) {
        if (!actionError.isUnavailableRetainedRelationship(error)) throw error;
        this.host.tell(
          "This contact needs to be paired again. Ask them for a new pairing link.",
          "info",
          undefined,
          "major",
        );
        this.openAddContact(1);
        return;
      }
      await this.host.sync.resyncAfterContextMutation();
      this.contactRoster.update(
        upsertContact(this.host.contacts, {
          ...contact,
          lastSeenAt: new SvelteDate().toISOString(),
        }),
      );
      this.host.presentation.applySidebarState({
        contactsOpen: false,
        settingsOpen: this.host.settingsOpen,
      });
      if (!this.host.context?.settings.peer.verified) this.openAddContact(2);
      else void tick().then(this.host.messageActions.focusComposer);
    });
  };
  removeContact = async (contact: Contact) => {
    if (contact.relationshipId === this.host.relationshipId) {
      await this.host.contactActions.unpairPeer();
      return;
    }
    if (
      !(await this.host.askConfirmation(
        `Remove ${contact.nickname} from this device's contacts? The contact's device and your current conversation will not be changed.`,
      ))
    )
      return;
    await this.host.run(async () => {
      await this.host.applyContext(
        await api.removeRelationship(contact.relationshipId),
      );
      this.contactRoster.update(
        withoutContact(this.host.contacts, contact.relationshipId),
      );
      this.host.tell(`${contact.nickname} removed from this device`, "ok");
    });
  };
  updateContactLabel = (contact: Contact, label: string) => {
    this.contactRoster.update(
      setContactLabel(this.host.contacts, contact.relationshipId, label),
    );
    this.host.tell(
      label
        ? `${contact.nickname} filed under ${label}`
        : `${contact.nickname} is no longer filed under a label`,
      "ok",
    );
  };
  finishAddContact = () => {
    this.rememberContact(this.host.pairingSetup.contactName);
    this.host.pairingSetup.finish();
    this.host.presentation.applySidebarState({
      contactsOpen: false,
      settingsOpen: this.host.settingsOpen,
    });
    void tick().then(this.host.messageActions.focusComposer);
  };
  saveIdentity = async () => {
    if (this.host.identityBusy || !this.host.identityName.trim()) return false;
    this.host.identityBusy = true;
    let saved = false;
    try {
      await this.host.run(async () => {
        await this.host.applyContext(
          await api.identity(this.host.identityName.trim()),
        );
        saved = true;
        this.host.logUi("info", "contacts", "Display name saved.");
        try {
          this.host.handshake = (await api.handshake()).handshakeLink;
        } catch (error) {
          this.host.logUi(
            "warning",
            "contacts",
            "Could not refresh the pairing link after saving the display name.",
            error,
          );
        }
      });
    } finally {
      this.host.identityBusy = false;
    }
    return saved;
  };
  pairContact = async (link: string) => {
    if (this.host.pairingBusy || !link.trim()) return false;
    this.host.pairingBusy = true;
    try {
      await this.host.applyContext(await api.peer(link.trim()));
      this.rememberContact(
        this.host.pairingSetup.contactName ||
          this.host.context?.settings.peer.label,
      );
      try {
        this.host.handshake = (await api.handshake()).handshakeLink || "";
      } catch (error) {
        // The relationship is already committed. Keep the original retained
        // sharing link available and refresh the next-contact link later.
        this.host.logUi(
          "warning",
          "contacts",
          "The next pairing link could not be refreshed",
          error,
        );
      }
      this.host.tell(
        "Contact paired. Compare the identity code before sending.",
        "ok",
        undefined,
        "major",
      );
      return true;
    } catch (error) {
      this.host.tell(
        actionError.formatUnexpectedActionMessage(
          error,
          this.host.platform?.os,
        ),
        "error",
        error instanceof ClientRequestError ? error.diagnosticDetail : error,
      );
      return false;
    } finally {
      this.host.pairingBusy = false;
    }
  };
  markPeerVerified = async (): Promise<boolean> => {
    const pairingId = this.host.context?.settings?.peer?.pairingId;
    if (!pairingId) return false;
    try {
      await this.host.applyContext(await api.peerVerification(pairingId, true));
      this.rememberContact();
      this.host.tell("Contact identity verified.", "ok");
      return true;
    } catch (error) {
      this.host.tell(
        actionError.formatUnexpectedActionMessage(
          error,
          this.host.platform?.os,
        ),
        "error",
        error instanceof ClientRequestError ? error.diagnosticDetail : error,
      );
      return false;
    }
  };
  contactRoster = new ContactRoster({
    persist: async (next) => (await api.contacts(next)).contacts,
    onChange: (next) => (this.host.contacts = next),
    onError: (error) =>
      this.host.logUi(
        "warning",
        "contacts",
        "Contacts could not be saved",
        error,
      ),
  });
  unpairPeer = async () => {
    const pairingId = this.host.pairingId;
    if (this.host.unpairBusy || !this.host.context?.settings?.peer?.pairingId)
      return;
    if (
      !(await this.host.askConfirmation(
        "Remove this contact’s keys and session from this device? This revokes the current invitation and removes local conversation data. The other device and exported files will remain unchanged. To clear both devices, choose “Clear data on both devices” first.",
      ))
    )
      return;
    if (
      this.host.stopped ||
      this.host.pairingId !== pairingId ||
      this.host.unpairBusy
    )
      return;
    this.host.unpairBusy = true;
    try {
      await this.host.run(async () => {
        const removedRelationshipId =
          this.host.context?.settings.peer.relationshipId || "";
        await this.host.applyContext(await api.rotateInviteKey());
        if (removedRelationshipId)
          this.host.contactActions.contactRoster.update(
            withoutContact(this.host.contacts, removedRelationshipId),
          );
        this.host.handshake = (await api.handshake()).handshakeLink || "";
        this.host.tell(
          "Contact keys and session removed from this device.",
          "ok",
        );
      });
    } finally {
      this.host.unpairBusy = false;
    }
  };
}
