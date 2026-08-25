export const DRAWER_VIEWPORT_QUERY = "(max-width: 1100px)";
export const SIDEBAR_STATE_KEY = "secure-comms-conversation-sidebars";

export interface SidebarState {
  contactsOpen: boolean;
  settingsOpen: boolean;
}

export type SidebarName = "contacts" | "settings";

export function toggleSidebar(
  state: SidebarState,
  sidebar: SidebarName,
): SidebarState {
  if (sidebar === "contacts")
    return state.contactsOpen
      ? { contactsOpen: false, settingsOpen: false }
      : { contactsOpen: true, settingsOpen: false };
  return state.settingsOpen
    ? { contactsOpen: false, settingsOpen: false }
    : { contactsOpen: false, settingsOpen: true };
}

export function normalizeSidebarState(state: SidebarState): SidebarState {
  if (!state.contactsOpen || !state.settingsOpen) return state;
  return { contactsOpen: true, settingsOpen: false };
}

export function readSidebarState(raw: string | null): SidebarState {
  if (!raw) return { contactsOpen: false, settingsOpen: false };
  const saved: unknown = JSON.parse(raw);
  if (!saved || typeof saved !== "object")
    return { contactsOpen: false, settingsOpen: false };
  const candidate = saved as Record<string, unknown>;
  return normalizeSidebarState({
    contactsOpen: candidate.contactsOpen === true,
    settingsOpen:
      candidate.settingsOpen === true || candidate.logsOpen === true,
  });
}

export function persistSidebarState(state: SidebarState): void {
  localStorage.setItem(SIDEBAR_STATE_KEY, JSON.stringify(state));
}
