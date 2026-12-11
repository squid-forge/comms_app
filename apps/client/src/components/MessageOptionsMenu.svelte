<script lang="ts">
  import { onDestroy, type Snippet } from "svelte";
  import Icon from "./Icon.svelte";
  export let label: string;
  export let children: Snippet;
  let fileOptionsMenu: HTMLDetailsElement;
  let fileOptionsPopover: HTMLDivElement;
  let fileOptionsPositionFrame: number | null = null;
  let fileOptionsListenersAttached = false;
  export function close(restoreFocus = false) {
    if (fileOptionsPositionFrame !== null) {
      cancelAnimationFrame(fileOptionsPositionFrame);
      fileOptionsPositionFrame = null;
    }
    detachFileOptionsListeners();
    fileOptionsPopover?.removeAttribute("data-positioned");
    if (fileOptionsMenu) fileOptionsMenu.open = false;
    if (restoreFocus)
      fileOptionsMenu?.querySelector<HTMLElement>("summary")?.focus();
  }

  function closeFileOptionsOnScroll(event: Event) {
    if (!fileOptionsPopover?.contains(event.target as Node)) close();
  }

  function closeFileOptionsOnPointer(event: PointerEvent) {
    if (!fileOptionsMenu?.contains(event.target as Node)) close();
  }

  function closeFileOptionsOnKey(event: KeyboardEvent) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    close(true);
  }

  function attachFileOptionsListeners() {
    if (fileOptionsListenersAttached) return;
    document.addEventListener("scroll", closeFileOptionsOnScroll, true);
    document.addEventListener("pointerdown", closeFileOptionsOnPointer, true);
    document.addEventListener("keydown", closeFileOptionsOnKey);
    window.addEventListener("resize", closeOnResize);
    fileOptionsListenersAttached = true;
  }

  function detachFileOptionsListeners() {
    if (!fileOptionsListenersAttached) return;
    document.removeEventListener("scroll", closeFileOptionsOnScroll, true);
    document.removeEventListener(
      "pointerdown",
      closeFileOptionsOnPointer,
      true,
    );
    document.removeEventListener("keydown", closeFileOptionsOnKey);
    window.removeEventListener("resize", closeOnResize);
    fileOptionsListenersAttached = false;
  }

  function positionFileOptions() {
    if (!fileOptionsMenu?.open || !fileOptionsPopover) {
      detachFileOptionsListeners();
      fileOptionsPopover?.removeAttribute("data-positioned");
      return;
    }

    attachFileOptionsListeners();
    fileOptionsPopover.removeAttribute("data-positioned");
    if (fileOptionsPositionFrame !== null)
      cancelAnimationFrame(fileOptionsPositionFrame);
    fileOptionsPositionFrame = requestAnimationFrame(() => {
      fileOptionsPositionFrame = null;
      const trigger = fileOptionsMenu.querySelector("summary");
      if (!trigger || !fileOptionsMenu.open) return;

      const triggerRect = trigger.getBoundingClientRect();
      const popoverRect = fileOptionsPopover.getBoundingClientRect();
      const viewportMargin = 8;
      const gap = 5;
      const left = Math.max(
        viewportMargin,
        Math.min(
          triggerRect.right - popoverRect.width,
          window.innerWidth - popoverRect.width - viewportMargin,
        ),
      );
      const top =
        triggerRect.bottom + gap + popoverRect.height <=
        window.innerHeight - viewportMargin
          ? triggerRect.bottom + gap
          : Math.max(
              viewportMargin,
              triggerRect.top - popoverRect.height - gap,
            );

      fileOptionsPopover.style.left = `${left}px`;
      fileOptionsPopover.style.top = `${top}px`;
      fileOptionsPopover.dataset.positioned = "true";
    });
  }

  function closeOnResize() {
    close();
  }
  onDestroy(() => {
    detachFileOptionsListeners();
    if (fileOptionsPositionFrame !== null)
      cancelAnimationFrame(fileOptionsPositionFrame);
  });
</script>

<details
  class="message-menu"
  bind:this={fileOptionsMenu}
  ontoggle={positionFileOptions}
>
  <summary class="icon-label" aria-label={label} title={label}>
    <Icon name="more" size={16} />
  </summary>
  <div class="menu-popover file-options-popover" bind:this={fileOptionsPopover}>
    {@render children()}
  </div>
</details>

<style>
  .menu-popover {
    width: 174px;
    gap: 3px;
    padding: 6px;
    border-color: color-mix(in srgb, var(--line) 76%, transparent);
    border-radius: 6px;
    background: var(--panel);
    box-shadow: var(--shadow-popover);
  }

  .menu-popover :global(button) {
    min-height: 36px;
    border-radius: 5px;
  }

  @media (pointer: coarse) {
    .menu-popover :global(button) {
      min-height: 44px;
    }
  }
</style>
