import { trapFocus } from "./focusTrap";

export function focusWhenActive(node: HTMLElement, active: boolean) {
  let wasActive = false;

  function update(nextActive: boolean) {
    if (nextActive && !wasActive) {
      queueMicrotask(() => {
        if (node.isConnected) node.focus();
      });
    }
    wasActive = nextActive;
  }

  update(active);
  return { update };
}

export function handleDrawerKeydown(
  event: KeyboardEvent,
  drawerMode: boolean,
  container: HTMLElement | undefined,
  close: () => void,
): void {
  if (!drawerMode) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    close();
    return;
  }
  trapFocus(event, container);
}
