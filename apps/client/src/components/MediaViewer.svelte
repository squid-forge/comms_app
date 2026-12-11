<script lang="ts">
  import { onMount, tick } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import { trapFocus } from "../lib/focusTrap";
  import { previewMediaKind } from "../lib/outgoingPreview";
  import type { Transfer } from "../lib/types";
  import Icon from "./Icon.svelte";

  export let transfer: Transfer;
  export let onclose: () => void = () => {};

  const MIN_ZOOM = 0.25;
  const MAX_ZOOM = 4;
  const ZOOM_STEP = 1.25;
  const MIN_PANEL_WIDTH = 320;
  const MIN_PANEL_HEIGHT = 240;
  const SIZE_STORAGE_KEY = "sc-media-viewer-size";

  let panel: HTMLElement;
  let stage: HTMLElement;
  let resizeHandle: HTMLElement;
  let closeButton: HTMLButtonElement;
  let failedUrl = "";
  let priorFocus: HTMLElement | null = null;
  let previousOverflow = "";

  let zoom = 1;
  let panelWidth = 0;
  let panelHeight = 0;
  let resizePointerId: number | null = null;
  let panning = false;
  let resizeStartX = 0;
  let resizeStartY = 0;
  let resizeStartWidth = 0;
  let resizeStartHeight = 0;
  let panStartX = 0;
  let panStartY = 0;
  let panStartScrollLeft = 0;
  let panStartScrollTop = 0;
  const activePointers = new SvelteMap<number, { x: number; y: number }>();
  let pinching = false;
  let pinchStartDistance = 0;
  let pinchStartZoom = 1;

  $: mediaKind = previewMediaKind(transfer.mimeType || "");
  $: previewFailed = failedUrl === transfer.previewUrl;
  $: zoomable = mediaKind === "video" || mediaKind === "image";
  $: zoomed = zoomable && zoom !== 1;
  $: zoomPercent = Math.round(zoom * 100);
  $: mediaWidth = zoomed ? `${zoomPercent}%` : null;

  function markPreviewFailed() {
    failedUrl = transfer.previewUrl || "";
  }

  function setZoom(value: number): void {
    zoom = Math.min(
      MAX_ZOOM,
      Math.max(MIN_ZOOM, Math.round(value * 100) / 100),
    );
  }

  function zoomIn(): void {
    setZoom(zoom * ZOOM_STEP);
  }

  function zoomOut(): void {
    setZoom(zoom / ZOOM_STEP);
  }

  function resetZoom(): void {
    setZoom(1);
  }

  function toggleZoom(): void {
    setZoom(zoom === 1 ? 2 : 1);
  }

  function clampPanelWidth(width: number): number {
    const available = Math.max(1, window.innerWidth - 36);
    return Math.min(available, Math.max(MIN_PANEL_WIDTH, Math.round(width)));
  }

  function clampPanelHeight(height: number): number {
    const available = Math.max(1, window.innerHeight - 36);
    return Math.min(available, Math.max(MIN_PANEL_HEIGHT, Math.round(height)));
  }

  function persistPanelSize(): void {
    try {
      localStorage.setItem(
        SIZE_STORAGE_KEY,
        JSON.stringify({ width: panelWidth, height: panelHeight }),
      );
    } catch {
      return;
    }
  }

  function restorePanelSize(): void {
    try {
      const raw = localStorage.getItem(SIZE_STORAGE_KEY);
      if (!raw) return;
      const value = JSON.parse(raw) as { width?: unknown; height?: unknown };
      if (
        typeof value.width === "number" &&
        Number.isFinite(value.width) &&
        value.width > 0
      )
        panelWidth = value.width;
      if (
        typeof value.height === "number" &&
        Number.isFinite(value.height) &&
        value.height > 0
      )
        panelHeight = value.height;
    } catch {
      return;
    }
  }

  function handleWheel(event: WheelEvent): void {
    if (!zoomable || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    setZoom(zoom * (event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP));
  }

  function handleStageKeydown(event: KeyboardEvent): void {
    if (!zoomable) return;
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoomIn();
    } else if (event.key === "-") {
      event.preventDefault();
      zoomOut();
    } else if (event.key === "0") {
      event.preventDefault();
      resetZoom();
    }
  }

  function pinchPoints():
    [{ x: number; y: number }, { x: number; y: number }] | null {
    if (activePointers.size < 2) return null;
    const [first, second] = [...activePointers.values()];
    if (!first || !second) return null;
    return [first, second];
  }

  function pointerDistance(): number {
    const points = pinchPoints();
    if (!points) return 0;
    const [first, second] = points;
    return Math.hypot(first.x - second.x, first.y - second.y);
  }

  function pinchMidpoint(): { x: number; y: number } {
    const points = pinchPoints() ?? [
      { x: 0, y: 0 },
      { x: 0, y: 0 },
    ];
    const [first, second] = points;
    return { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
  }

  /** Scale the content while keeping the point under the pinch midpoint
   *  visually anchored, matching the toolbar and Ctrl-wheel behaviour. */
  function applyPinchZoom(nextZoom: number): void {
    const previous = zoom;
    setZoom(nextZoom);
    const factor = zoom / previous;
    if (factor === 1 || !stage) return;
    const rect = stage.getBoundingClientRect();
    const { x, y } = pinchMidpoint();
    const originX = x - rect.left;
    const originY = y - rect.top;
    void tick().then(() => {
      stage.scrollLeft = (stage.scrollLeft + originX) * factor - originX;
      stage.scrollTop = (stage.scrollTop + originY) * factor - originY;
    });
  }

  function trackPointer(event: PointerEvent): void {
    activePointers.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
    });
  }

  function beginPan(event: PointerEvent): void {
    if (!zoomable || event.button !== 0) return;
    if ((event.target as HTMLElement).closest("video, audio")) return;
    trackPointer(event);
    if (activePointers.size === 2) {
      // A second pointer upgrades the gesture to a pinch; any started pan
      // stops so the scroll pane is not dragged while zooming.
      panning = false;
      pinching = true;
      pinchStartDistance = pointerDistance();
      pinchStartZoom = zoom;
      stage.setPointerCapture(event.pointerId);
      return;
    }
    if (pinching || activePointers.size > 2) return;
    if (!zoomed) return;
    panning = true;
    panStartX = event.clientX;
    panStartY = event.clientY;
    panStartScrollLeft = stage.scrollLeft;
    panStartScrollTop = stage.scrollTop;
    stage.setPointerCapture(event.pointerId);
  }

  function movePan(event: PointerEvent): void {
    if (activePointers.has(event.pointerId)) trackPointer(event);
    if (pinching) {
      if (activePointers.size < 2 || pinchStartDistance <= 0) return;
      applyPinchZoom(pinchStartZoom * (pointerDistance() / pinchStartDistance));
      return;
    }
    if (!panning) return;
    stage.scrollLeft = panStartScrollLeft - (event.clientX - panStartX);
    stage.scrollTop = panStartScrollTop - (event.clientY - panStartY);
  }

  function endPan(event: PointerEvent): void {
    activePointers.delete(event.pointerId);
    if (pinching) {
      // The gesture ends with the lift of either finger; a remaining finger
      // must not fall through into a drag.
      if (activePointers.size < 2) pinching = false;
      if (stage.hasPointerCapture(event.pointerId))
        stage.releasePointerCapture(event.pointerId);
      return;
    }
    if (!panning) return;
    panning = false;
    if (stage.hasPointerCapture(event.pointerId))
      stage.releasePointerCapture(event.pointerId);
  }

  function beginResize(event: PointerEvent): void {
    if (event.button !== 0 || resizePointerId !== null) return;
    event.preventDefault();
    resizePointerId = event.pointerId;
    const rect = panel.getBoundingClientRect();
    resizeStartX = event.clientX;
    resizeStartY = event.clientY;
    resizeStartWidth = rect.width;
    resizeStartHeight = rect.height;
    resizeHandle.setPointerCapture(event.pointerId);
  }

  function moveResize(event: PointerEvent): void {
    if (resizePointerId !== event.pointerId) return;
    panelWidth = clampPanelWidth(
      resizeStartWidth + event.clientX - resizeStartX,
    );
    panelHeight = clampPanelHeight(
      resizeStartHeight + event.clientY - resizeStartY,
    );
  }

  function endResize(event: PointerEvent): void {
    if (resizePointerId !== event.pointerId) return;
    resizePointerId = null;
    if (resizeHandle.hasPointerCapture(event.pointerId))
      resizeHandle.releasePointerCapture(event.pointerId);
    persistPanelSize();
  }

  function handleResizeKeydown(event: KeyboardEvent): void {
    const step = event.shiftKey ? 64 : 24;
    if (event.key === "Home") {
      event.preventDefault();
      panelWidth = 0;
      panelHeight = 0;
      persistPanelSize();
      return;
    }
    const { width, height } = panel.getBoundingClientRect();
    if (event.key === "ArrowRight") panelWidth = clampPanelWidth(width + step);
    else if (event.key === "ArrowLeft")
      panelWidth = clampPanelWidth(width - step);
    else if (event.key === "ArrowDown")
      panelHeight = clampPanelHeight(height + step);
    else if (event.key === "ArrowUp")
      panelHeight = clampPanelHeight(height - step);
    else return;
    event.preventDefault();
    persistPanelSize();
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      onclose();
      return;
    }
    trapFocus(event, panel);
  }

  onMount(() => {
    priorFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    restorePanelSize();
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
  <section
    class="viewer-panel"
    class:resizing={resizePointerId !== null}
    bind:this={panel}
    tabindex="-1"
    style:width={panelWidth ? `${panelWidth}px` : null}
    style:height={panelHeight ? `${panelHeight}px` : null}
  >
    <header>
      <div>
        <strong id="media-viewer-title">
          <bdi>{transfer.fileName}</bdi>
        </strong><span>In-app preview</span>
      </div>
      {#if zoomable}
        <div class="viewer-toolbar" role="group" aria-label="Preview zoom">
          <button
            class="icon-button"
            aria-label="Zoom out"
            title="Zoom out"
            disabled={zoom <= MIN_ZOOM}
            onclick={zoomOut}
          >
            <Icon name="zoom-out" />
          </button>
          <button
            class="zoom-level"
            aria-label="Reset zoom to fit"
            title="Reset zoom to fit"
            onclick={resetZoom}
          >
            {zoomPercent}%
          </button>
          <button
            class="icon-button"
            aria-label="Zoom in"
            title="Zoom in"
            disabled={zoom >= MAX_ZOOM}
            onclick={zoomIn}
          >
            <Icon name="zoom-in" />
          </button>
        </div>
      {/if}
      <button
        bind:this={closeButton}
        class="icon-button"
        aria-label="Close preview"
        title="Close preview"
        onclick={onclose}
      >
        <Icon name="close" />
      </button>
    </header>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      class="viewer-content"
      class:zoomable
      class:zoomed
      class:panning
      bind:this={stage}
      tabindex={zoomable ? 0 : undefined}
      role={zoomable ? "region" : undefined}
      aria-label={zoomable
        ? "Preview media, use plus and minus keys to zoom"
        : undefined}
      onwheel={handleWheel}
      onkeydown={handleStageKeydown}
      onpointerdown={beginPan}
      onpointermove={movePan}
      onpointerup={endPan}
      onpointercancel={endPan}
    >
      {#if previewFailed}
        <div class="viewer-error" role="alert">
          <strong>Preview unavailable</strong>
          <span>Use the file’s menu to save it.</span>
        </div>
      {:else if mediaKind === "video"}
        <!-- svelte-ignore a11y_media_has_caption -->
        <video
          src={transfer.previewUrl}
          controls
          playsinline
          preload="metadata"
          aria-label={`Preview of ${transfer.fileName}`}
          style:width={mediaWidth}
          onerror={markPreviewFailed}
          ondblclick={toggleZoom}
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
          style:width={mediaWidth}
          onerror={markPreviewFailed}
          ondblclick={toggleZoom}
        />
      {:else}
        <div class="viewer-error" role="status">
          <strong>Preview unavailable for this format</strong>
          <span>Use the file’s menu to save it.</span>
        </div>
      {/if}
    </div>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="viewer-resize-handle"
      bind:this={resizeHandle}
      role="separator"
      aria-label="Resize preview (arrow keys, Home resets)"
      title="Drag to resize"
      tabindex="0"
      onpointerdown={beginResize}
      onpointermove={moveResize}
      onpointerup={endResize}
      onpointercancel={endResize}
      onlostpointercapture={endResize}
      onkeydown={handleResizeKeydown}
    ></div>
  </section>
</div>

<style>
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
    font-family: var(--font-display);
    font-size: 1rem;
    font-weight: 600;
  }

  .viewer-panel header .icon-button {
    border-color: transparent;
    background: transparent;
  }

  .viewer-toolbar {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-left: auto;
    padding-right: 6px;
  }

  .viewer-toolbar .zoom-level {
    min-width: 52px;
    padding: 6px 8px;
    border: 0;
    border-radius: 9px;
    color: var(--muted);
    font-size: 0.74rem;
    font-variant-numeric: tabular-nums;
    transition:
      color 140ms ease,
      background-color 140ms ease;
  }

  .viewer-toolbar .zoom-level:hover,
  .viewer-toolbar .zoom-level:focus-visible {
    color: var(--text);
    background: color-mix(in srgb, var(--raised) 72%, transparent);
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

  .viewer-content.zoomed {
    place-items: safe center;
    cursor: zoom-in;
  }

  /* Keep native axis scrolling for one finger but reserve the two-finger
     pinch for the in-app zoom so it matches the toolbar and keyboard. */
  .viewer-content.zoomable {
    touch-action: pan-x pan-y;
  }

  .viewer-content.panning {
    cursor: grabbing;
    user-select: none;
  }

  .viewer-content.zoomed :is(img, video) {
    max-height: none;
    height: auto;
  }

  .viewer-resize-handle {
    position: absolute;
    right: 0;
    bottom: 0;
    width: 26px;
    height: 26px;
    display: grid;
    place-items: end;
    border-end-end-radius: 22px;
    cursor: nwse-resize;
    opacity: 0.55;
    transition: opacity 140ms ease;
    touch-action: none;
  }

  .viewer-resize-handle::before {
    content: "";
    width: 12px;
    height: 12px;
    border-right: 2px solid var(--muted);
    border-bottom: 2px solid var(--muted);
    border-end-end-radius: 3px;
  }

  .viewer-resize-handle:hover,
  .viewer-resize-handle:focus-visible {
    opacity: 1;
    background: color-mix(in srgb, var(--raised) 40%, transparent);
    outline: none;
  }

  .viewer-panel.resizing {
    transition: none;
    user-select: none;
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

  @media (max-width: 620px) {
    .viewer-resize-handle {
      width: 34px;
      height: 34px;
      border-end-end-radius: 14px;
    }
  }
</style>
