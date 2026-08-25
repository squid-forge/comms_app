<script lang="ts">
  import { onMount, tick } from "svelte";
  import { previewMediaKind } from "../lib/outgoingPreview";
  import type { Transfer } from "../lib/types";
  import Icon from "./Icon.svelte";

  export let transfer: Transfer;
  export let onclose: () => void = () => {};

  let panel: HTMLElement;
  let closeButton: HTMLButtonElement;
  let failedUrl = "";
  let priorFocus: HTMLElement | null = null;
  let previousOverflow = "";

  $: mediaKind = previewMediaKind(transfer.mimeType || "");
  $: previewFailed = failedUrl === transfer.previewUrl;

  function markPreviewFailed() {
    failedUrl = transfer.previewUrl || "";
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      onclose();
      return;
    }
    if (event.key !== "Tab" || !panel) return;
    const focusable = [
      ...panel.querySelectorAll<HTMLElement>(
        "button:not([disabled]), video[controls], audio[controls], [tabindex]:not([tabindex='-1'])",
      ),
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

  onMount(() => {
    priorFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    void tick().then(() => closeButton?.focus());
    return () => {
      document.body.style.overflow = previousOverflow;
      if (priorFocus?.isConnected) priorFocus.focus();
    };
  });
</script>

<div
  class="media-viewer"
  role="dialog"
  aria-modal="true"
  aria-labelledby="media-viewer-title"
  tabindex="-1"
  onkeydown={handleKeydown}
>
  <button class="viewer-backdrop" aria-label="Close preview" onclick={onclose}
  ></button>
  <section class="viewer-panel" bind:this={panel} tabindex="-1">
    <header>
      <div>
        <strong id="media-viewer-title"><bdi>{transfer.fileName}</bdi></strong
        ><span>In-app preview</span>
      </div>
      <button
        bind:this={closeButton}
        class="icon-button"
        aria-label="Close preview"
        title="Close preview"
        onclick={onclose}><Icon name="close" /></button
      >
    </header>
    <div class="viewer-content">
      {#if previewFailed}
        <div class="viewer-error" role="alert">
          <strong>Preview could not be displayed</strong>
          <span>The file is still available through its message actions.</span>
        </div>
      {:else if mediaKind === "video"}
        <!-- svelte-ignore a11y_media_has_caption -->
        <video
          src={transfer.previewUrl}
          controls
          playsinline
          aria-label={`Preview of ${transfer.fileName}`}
          onerror={markPreviewFailed}
        ></video>
      {:else if mediaKind === "audio"}
        <audio
          src={transfer.previewUrl}
          controls
          aria-label={`Preview of ${transfer.fileName}`}
          onerror={markPreviewFailed}
        ></audio>
      {:else if mediaKind === "image"}
        <img
          src={transfer.previewUrl}
          alt={`Preview of ${transfer.fileName}`}
          onerror={markPreviewFailed}
        />
      {:else}
        <div class="viewer-error" role="status">
          <strong>Preview unavailable for this format</strong>
          <span>The file is still available through its message actions.</span>
        </div>
      {/if}
    </div>
  </section>
</div>

<style>
  .viewer-backdrop {
    background: color-mix(in srgb, #02060a 76%, transparent);
    backdrop-filter: blur(12px) saturate(80%);
  }

  .viewer-panel {
    border-color: color-mix(in srgb, var(--line) 76%, transparent);
    border-radius: 22px;
    box-shadow: 0 30px 100px rgba(0, 0, 0, 0.48);
  }

  .viewer-panel header {
    min-height: 64px;
    padding: 12px 16px;
    background: color-mix(in srgb, var(--panel) 94%, transparent);
    backdrop-filter: blur(16px);
  }

  .viewer-panel header strong {
    font-size: 0.9rem;
  }

  .viewer-panel header .icon-button {
    border-color: transparent;
    background: transparent;
  }

  .viewer-content {
    background:
      radial-gradient(
        circle at center,
        color-mix(in srgb, var(--accent) 5%, transparent),
        transparent 54%
      ),
      var(--viewer-stage);
  }

  .viewer-error {
    min-height: 180px;
    display: grid;
    place-content: center;
    gap: 6px;
    padding: 24px;
    color: var(--muted);
    text-align: center;
  }

  .viewer-error strong {
    color: var(--text);
  }
</style>
