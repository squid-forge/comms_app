<script lang="ts">
  import { onDestroy, tick } from "svelte";

  let active = false;
  let message = "";
  let resolver: ((confirmed: boolean) => void) | null = null;
  let panel: HTMLElement;
  let cancelButton: HTMLButtonElement;
  let priorFocus: HTMLElement | null = null;
  let previousOverflow = "";

  export function ask(nextMessage: string): Promise<boolean> {
    if (active) return Promise.resolve(false);
    active = true;
    message = nextMessage;
    priorFocus = document.activeElement as HTMLElement | null;
    previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    void tick().then(() => cancelButton?.focus());
    return new Promise((resolve) => (resolver = resolve));
  }

  function resolve(confirmed: boolean) {
    const pending = resolver;
    resolver = null;
    active = false;
    document.body.style.overflow = previousOverflow;
    if (priorFocus?.isConnected) priorFocus.focus();
    pending?.(confirmed);
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      resolve(false);
      return;
    }
    if (event.key !== "Tab" || !panel) return;
    const focusable = [
      ...panel.querySelectorAll<HTMLButtonElement>("button:not([disabled])"),
    ];
    const first = focusable[0];
    const last = focusable.at(-1);
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  onDestroy(() => {
    resolver?.(false);
    document.body.style.overflow = previousOverflow;
  });
</script>

{#if active}
  <div
    class="contact-dialog"
    role="dialog"
    tabindex="-1"
    aria-modal="true"
    aria-labelledby="confirm-action-title"
    aria-describedby="confirm-action-message"
    onkeydown={handleKeydown}
  >
    <button
      class="contact-dialog-backdrop"
      aria-label="Cancel action"
      onclick={() => resolve(false)}
    ></button>
    <section class="contact-dialog-panel panel" bind:this={panel}>
      <header class="contact-dialog-head">
        <div>
          <p class="eyebrow">Confirmation</p>
          <h2 id="confirm-action-title">Confirm action</h2>
        </div>
      </header>
      <div class="contact-dialog-body">
        <p id="confirm-action-message">{message}</p>
        <div class="contact-dialog-actions">
          <button
            bind:this={cancelButton}
            type="button"
            class="ghost"
            onclick={() => resolve(false)}>Cancel</button
          >
          <button
            type="button"
            class="danger-button"
            onclick={() => resolve(true)}>Confirm</button
          >
        </div>
      </div>
    </section>
  </div>
{/if}
