import { tick } from "svelte";
import { SvelteDate } from "svelte/reactivity";
import { api, ClientRequestError } from "../lib/api";
import * as actionError from "../lib/actionError";
import { peerConnectionStatus } from "../lib/appPresentation";
import { resolveTheme } from "../lib/appearance";
import {
  ContactRoster,
  formatVerificationCode,
  upsertContact,
  withoutContact,
  type Contact,
} from "../lib/contacts";
import {
  persistAppearancePreferences,
  persistFilePrivacyPreference,
} from "../lib/localPreferenceWriter";
import { sanitizeDisplayName } from "../lib/sanitize";
import {
  persistSidebarState,
  toggleSidebar,
  type SidebarState,
} from "../lib/uiLayout";
import { AppState } from "./appState.svelte.js";

export abstract class AppContacts extends AppState {
  saveAppearance = () => {
    persistAppearancePreferences(
      localStorage,
      {
        theme: this.themeMode,
        accent: this.accent,
        contrast: this.contrastMode,
        scale: this.uiScale,
      },
      this.recordPreferenceLog,
    );
  };
  saveFilePrivacy = () => {
    persistFilePrivacyPreference(
      localStorage,
      this.removeFileMetadata,
      this.recordPreferenceLog,
    );
  };
  applySidebarState = (state: SidebarState) => {
    ({ contactsOpen: this.contactsOpen, settingsOpen: this.settingsOpen } =
      state);
    try {
      persistSidebarState(state);
    } catch (error) {
      this.logUi(
        "warning",
        "contacts",
        "Sidebar state could not be saved",
        error,
      );
    }
  };
  toggleContacts = () => {
    this.applySidebarState(
      toggleSidebar(
        { contactsOpen: this.contactsOpen, settingsOpen: this.settingsOpen },
        "contacts",
      ),
    );
  };
  toggleSettings = () => {
    this.applySidebarState(
      toggleSidebar(
        { contactsOpen: this.contactsOpen, settingsOpen: this.settingsOpen },
        "settings",
      ),
    );
  };
  closeSidebars = () => {
    this.applySidebarState({ contactsOpen: false, settingsOpen: false });
  };
  rememberContact = (contactName = "") => {
    const peer = this.context?.settings.peer;
    if (!peer?.relationshipId || !peer.pairingId) return;
    const existing = this.contacts.find(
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
      upsertContact(this.contacts, {
        relationshipId: peer.relationshipId,
        pairingId: peer.pairingId,
        nickname: requestedName || existing?.nickname || peer.label || "Peer",
        verified: peer.verified,
      }),
    );
  };
  synchronizeActiveContact = () => {
    const peer = this.context?.settings.peer;
    if (!peer?.relationshipId || !peer.pairingId) return;
    const existing = this.contacts.find(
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
      upsertContact(this.contacts, {
        ...existing,
        pairingId: peer.pairingId,
        verified: peer.verified,
        lastSeenAt: existing.lastSeenAt,
      }),
    );
  };
  openAddContact = (initialStep: 1 | 2 = 1) => {
    if (
      initialStep === 2 &&
      this.pairingSetup.active &&
      this.pairingSetup.step === 1
    ) {
      this.tell("Finish or discard the pending contact setup first", "info");
      this.pairingSetup.begin(this.handshake, this.pairingId);
    } else if (initialStep === 2) {
      if (!this.pairingSetup.active)
        this.pairingSetup.contactName = this.activeContactName;
      this.pairingSetup.reviewVerification();
    } else this.pairingSetup.begin(this.handshake, this.pairingId);
  };
  closeAddContact = () => {
    this.pairingSetup.close();
  };
  discardAddContact = () => {
    this.pairingSetup.finish();
  };
  selectContact = async (contact: Contact) => {
    if (contact.relationshipId === this.relationshipId) {
      this.contactRoster.update(
        upsertContact(this.contacts, {
          ...contact,
          verified: this.peerVerified,
        }),
      );
      if (!this.peerVerified) this.openAddContact(2);
      else {
        this.applySidebarState({
          contactsOpen: false,
          settingsOpen: this.settingsOpen,
        });
        void tick().then(this.focusComposer);
      }
      return;
    }
    await this.run(async () => {
      try {
        await this.applyContext(await api.activePeer(contact.relationshipId));
      } catch (error) {
        if (!actionError.isUnavailableRetainedRelationship(error)) throw error;
        this.tell(
          "This contact was saved without retained connection keys. Ask the contact for a fresh one-use link to reconnect.",
          "info",
        );
        this.openAddContact(1);
        return;
      }
      await this.resyncAfterContextMutation();
      this.contactRoster.update(
        upsertContact(this.contacts, {
          ...contact,
          lastSeenAt: new SvelteDate().toISOString(),
        }),
      );
      this.applySidebarState({
        contactsOpen: false,
        settingsOpen: this.settingsOpen,
      });
      if (!this.context?.settings.peer.verified) this.openAddContact(2);
      else void tick().then(this.focusComposer);
    });
  };
  removeContact = async (contact: Contact) => {
    if (contact.relationshipId === this.relationshipId) {
      await this.unpairPeer();
      return;
    }
    if (
      !(await this.askConfirmation(
        `Remove ${contact.nickname} from this device's contacts? This does not contact the peer or erase the active conversation.`,
      ))
    )
      return;
    await this.run(async () => {
      await this.applyContext(
        await api.removeRelationship(contact.relationshipId),
      );
      this.contactRoster.update(
        withoutContact(this.contacts, contact.relationshipId),
      );
      this.tell(`${contact.nickname} removed from this device`, "ok");
    });
  };
  finishAddContact = () => {
    this.rememberContact(this.pairingSetup.contactName);
    this.pairingSetup.finish();
    this.applySidebarState({
      contactsOpen: false,
      settingsOpen: this.settingsOpen,
    });
    void tick().then(this.focusComposer);
  };
  saveIdentity = async () => {
    if (this.identityBusy || !this.identityName.trim()) return false;
    this.identityBusy = true;
    let saved = false;
    try {
      await this.run(async () => {
        await this.applyContext(await api.identity(this.identityName.trim()));
        saved = true;
        this.tell("Your name was saved", "ok");
        this.handshake = (await api.handshake()).handshakeLink;
      });
    } finally {
      this.identityBusy = false;
    }
    return saved;
  };
  pairContact = async (link: string) => {
    if (this.pairingBusy || !link.trim()) return false;
    this.pairingBusy = true;
    try {
      await this.applyContext(await api.peer(link.trim()));
      this.rememberContact(
        this.pairingSetup.contactName || this.context?.settings.peer.label,
      );
      try {
        this.handshake = (await api.handshake()).handshakeLink || "";
      } catch (error) {
        // The relationship is already committed. Keep the original retained
        // sharing link available and refresh the next-contact link later.
        this.logUi(
          "warning",
          "contacts",
          "The next pairing link could not be refreshed",
          error,
        );
      }
      this.tell(
        "Contact paired. Compare the identity code before sending.",
        "ok",
      );
      return true;
    } catch (error) {
      this.tell(
        actionError.formatUnexpectedActionMessage(error, this.platform?.os),
        "error",
        error instanceof ClientRequestError ? error.diagnosticDetail : error,
      );
      return false;
    } finally {
      this.pairingBusy = false;
    }
  };
  markPeerVerified = async (): Promise<boolean> => {
    const pairingId = this.context?.settings?.peer?.pairingId;
    if (!pairingId) return false;
    try {
      await this.applyContext(await api.peerVerification(pairingId, true));
      this.rememberContact();
      this.tell("Peer identity verified for this pairing", "ok");
      return true;
    } catch (error) {
      this.tell(
        actionError.formatUnexpectedActionMessage(error, this.platform?.os),
        "error",
        error instanceof ClientRequestError ? error.diagnosticDetail : error,
      );
      return false;
    }
  };
  contactRoster = new ContactRoster({
    persist: async (next) => (await api.contacts(next)).contacts,
    onChange: (next) => (this.contacts = next),
    onError: (error) =>
      this.logUi("warning", "contacts", "Contacts could not be saved", error),
  });
  get peerLabel() {
    return this.context?.settings?.peer?.label || "Not paired";
  }
  get relationshipId() {
    return this.context?.settings?.peer?.relationshipId || "";
  }
  get activeContactName() {
    return (
      this.contacts.find(
        (contact) => contact.relationshipId === this.relationshipId,
      )?.nickname || this.peerLabel
    );
  }
  get pairingId() {
    return this.context?.settings?.peer?.pairingId || "";
  }
  get peerVerified() {
    return Boolean(this.pairingId && this.context?.settings?.peer?.verified);
  }
  get peerStatus() {
    return peerConnectionStatus(
      this.pairingId,
      this.peerVerified,
      this.context?.settings?.peer?.peerCapabilities,
    );
  }
  get peerVerificationCode() {
    return this.pairingId ? formatVerificationCode(this.pairingId) : "";
  }
  get resolvedTheme() {
    return resolveTheme(this.themeMode, this.systemPrefersDark);
  }
}
