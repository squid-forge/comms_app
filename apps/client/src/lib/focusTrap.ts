const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  "audio[controls]",
  "video[controls]",
  "[contenteditable='true']",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function isAvailable(element: HTMLElement): boolean {
  if (element.hasAttribute("tabindex") && element.tabIndex < 0) return false;

  if (
    element.closest(
      "[hidden], [inert], [aria-hidden='true'], [aria-disabled='true']",
    )
  )
    return false;

  const collapsed = element.closest<HTMLDetailsElement>("details:not([open])");
  if (
    collapsed &&
    collapsed.querySelector<HTMLElement>(":scope > summary") !== element
  )
    return false;

  return true;
}

function focusableElements(container: HTMLElement): HTMLElement[] {
  return [
    ...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ].filter(isAvailable);
}

export function trapFocus(
  event: KeyboardEvent,
  container: HTMLElement | undefined,
): boolean {
  if (event.key !== "Tab" || !container) return false;

  const focusable = focusableElements(container);
  const first = focusable[0];
  const last = focusable.at(-1);
  if (!first || !last) {
    event.preventDefault();
    container.focus();
    return true;
  }

  const active = document.activeElement;
  const focusOutside = active !== container && !container.contains(active);
  if (
    focusOutside ||
    (event.shiftKey && (active === first || active === container)) ||
    (!event.shiftKey && active === last)
  ) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return true;
  }
  return false;
}
