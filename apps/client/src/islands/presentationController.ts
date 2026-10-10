import {
  persistAppearancePreferences,
  persistFilePrivacyPreference,
} from "../lib/localPreferenceWriter";
import {
  persistSidebarState,
  toggleSidebar,
  type SidebarState,
} from "../lib/uiLayout";
import type { AppRuntime } from "./appRuntime.svelte.js";

export class PresentationController {
  constructor(private readonly host: AppRuntime) {}
  saveAppearance = () => {
    persistAppearancePreferences(
      localStorage,
      {
        theme: this.host.themeMode,
        accent: this.host.accent,
        contrast: this.host.contrastMode,
        scale: this.host.uiScale,
        customBase: this.host.customBase,
        customAccent: this.host.customAccent,
      },
      this.host.recordPreferenceLog,
    );
  };
  saveFilePrivacy = () => {
    persistFilePrivacyPreference(
      localStorage,
      this.host.removeFileMetadata,
      this.host.recordPreferenceLog,
    );
  };
  applySidebarState = (state: SidebarState) => {
    ({
      contactsOpen: this.host.contactsOpen,
      settingsOpen: this.host.settingsOpen,
    } = state);
    try {
      persistSidebarState(state);
    } catch (error) {
      this.host.logUi(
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
        {
          contactsOpen: this.host.contactsOpen,
          settingsOpen: this.host.settingsOpen,
        },
        "contacts",
      ),
    );
  };
  toggleSettings = () => {
    this.applySidebarState(
      toggleSidebar(
        {
          contactsOpen: this.host.contactsOpen,
          settingsOpen: this.host.settingsOpen,
        },
        "settings",
      ),
    );
  };
  closeSidebars = () => {
    this.applySidebarState({ contactsOpen: false, settingsOpen: false });
  };
}
