<script lang="ts">
  import { onMount } from "svelte";
  import { trapFocus } from "../lib/focusTrap";
  import Icon from "./Icon.svelte";

  export let span = 0;
  export let path = "";
  export let onclose: () => void = () => {};

  let panel: HTMLElement;
  let closeButton: HTMLButtonElement;

  onMount(() => closeButton.focus({ preventScroll: true }));

  function handleKeydown(event: KeyboardEvent) {
    // Keep the dialog below this viewer open while the viewer handles keys.
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      onclose();
      return;
    }
    trapFocus(event, panel);
  }
</script>

<div
  class="qr-viewer"
  role="dialog"
  aria-modal="true"
  aria-label="Pairing QR code"
  tabindex="-1"
  onkeydown={handleKeydown}
>
  <button
    class="qr-viewer-backdrop"
    tabindex="-1"
    aria-label="Close QR viewer"
    onclick={onclose}
  ></button>
  <section class="qr-viewer-panel panel" bind:this={panel}>
    <header class="qr-viewer-head">
      <h2>Scan to pair</h2>
      <button
        bind:this={closeButton}
        type="button"
        class="icon-button ghost"
        aria-label="Close"
        title="Close"
        onclick={onclose}
      >
        <Icon name="close" />
      </button>
    </header>
    <div class="qr-viewer-stage">
      <svg
        viewBox={`0 0 ${span} ${span}`}
        role="img"
        aria-label="Pairing QR code"
        shape-rendering="crispEdges"
      >
        <rect width={span} height={span} fill="#ffffff" />
        <path d={path} fill="#000000" />
      </svg>
    </div>
  </section>
</div>

<style>
  .qr-viewer {
    position: fixed;
    z-index: 60;
    inset: 0;
    display: grid;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    place-items: center;
    padding: max(8px, env(safe-area-inset-top))
      max(8px, env(safe-area-inset-right)) max(8px, env(safe-area-inset-bottom))
      max(8px, env(safe-area-inset-left));
  }

  .qr-viewer-backdrop {
    position: absolute;
    inset: 0;
    border: 0;
    background: color-mix(in srgb, var(--backdrop, #000) 55%, transparent);
    cursor: default;
  }

  .qr-viewer-panel {
    position: relative;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    gap: 6px;
    inline-size: min(720px, 100%);
    block-size: min(780px, calc(100vw + 40px));
    max-block-size: 100%;
    padding: 8px;
  }

  .qr-viewer-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-inline-start: 8px;
  }

  .qr-viewer-head h2 {
    margin: 0;
    font-size: 1.05rem;
  }

  .qr-viewer-head button {
    flex: 0 0 auto;
  }

  .qr-viewer-stage {
    min-block-size: 0;
  }

  .qr-viewer-stage svg {
    display: block;
    inline-size: 100%;
    block-size: 100%;
  }
</style>
