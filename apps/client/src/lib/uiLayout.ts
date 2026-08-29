export const DRAWER_VIEWPORT_QUERY = "(max-width: 1100px)";
export const SIDEBAR_STATE_KEY = "secure-comms-conversation-sidebars";
const MAX_SIDEBAR_STATE_LENGTH = 512;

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
  const closed = { contactsOpen: false, settingsOpen: false };
  if (!raw || raw.length > MAX_SIDEBAR_STATE_LENGTH) return closed;
  try {
    const saved: unknown = JSON.parse(raw);
    if (!saved || typeof saved !== "object") return closed;
    const candidate = saved as Record<string, unknown>;
    return normalizeSidebarState({
      contactsOpen: candidate.contactsOpen === true,
      settingsOpen:
        candidate.settingsOpen === true || candidate.logsOpen === true,
    });
  } catch {
    return { contactsOpen: false, settingsOpen: false };
  }
}

export function persistSidebarState(state: SidebarState): void {
  localStorage.setItem(SIDEBAR_STATE_KEY, JSON.stringify(state));
}
