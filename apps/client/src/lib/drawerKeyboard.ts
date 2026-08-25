const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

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
  if (event.key !== "Tab" || !container) return;

  const focusable = [
    ...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ].filter((element) => element.getAttribute("aria-hidden") !== "true");
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!first || !last) {
    event.preventDefault();
    container.focus();
    return;
  }
  if (
    event.shiftKey &&
    (document.activeElement === first || document.activeElement === container)
  ) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}
