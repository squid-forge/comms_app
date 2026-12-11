export const DRAWER_VIEWPORT_QUERY = "(max-width: 1100px)";
export const SIDEBAR_STATE_KEY = "secure-comms-conversation-sidebars";
const MAX_SIDEBAR_STATE_LENGTH = 512;

export function watchConversationViewport(
  update: (state: {
    drawer: boolean;
    phone: boolean;
    portrait: boolean;
    height: number | undefined;
    top: number;
  }) => void,
): () => void {
  const drawer = window.matchMedia(DRAWER_VIEWPORT_QUERY);
  const phone = window.matchMedia("(pointer: coarse) and (max-width: 1100px)");
  const viewport = window.visualViewport;
  const sync = () =>
    update({
      drawer: drawer.matches,
      phone: phone.matches,
      // The on-screen keyboard changes the viewport, but not the device orientation.
      portrait: phone.matches
        ? screen.width <= screen.height
        : window.innerWidth <= window.innerHeight,
      height: viewport?.height,
      top: viewport?.offsetTop ?? 0,
    });
  const listeners = [
    [drawer, "change"],
    [phone, "change"],
    [window, "resize"],
    [screen.orientation, "change"],
    [viewport, "resize"],
    [viewport, "scroll"],
  ] as const;
  for (const [target, event] of listeners)
    target?.addEventListener(event, sync);
  sync();
  return () => {
    for (const [target, event] of listeners)
      target?.removeEventListener(event, sync);
  };
}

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
  try {
    localStorage.setItem(SIDEBAR_STATE_KEY, JSON.stringify(state));
  } catch {
    // Private-browsing storage can throw; the layout still works unpersisted.
  }
}

export const CONNECTION_INDICATOR_KEY = "secure-comms-connection-indicator";

/** Whether the user hid the header's connection-speed indicator. */
export function readConnectionIndicatorHidden(raw: string | null): boolean {
  return raw === "hidden";
}

export function persistConnectionIndicatorHidden(
  hidden: boolean,
  storage: Pick<Storage, "setItem">,
): void {
  try {
    storage.setItem(CONNECTION_INDICATOR_KEY, hidden ? "hidden" : "shown");
  } catch {
    // Preference persistence is best-effort (private browsing can throw).
  }
}
