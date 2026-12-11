<script lang="ts">
  import { onMount, tick, type Snippet } from "svelte";
  import { shareSourcesChanged, stageStatusBadges } from "../lib/mediaFlow";
  import { webrtcAvailable } from "../lib/webrtcSignal";
  import type {
    CaptureCapabilities,
    MediaView,
    ShareOptions,
  } from "../lib/types";
  import Icon from "./Icon.svelte";
  import PresentationBadges from "./PresentationBadges.svelte";
  import PresentationResizeHandle from "./PresentationResizeHandle.svelte";

  const webrtcSupported = webrtcAvailable();

  export let state: MediaView;
  export let active = false;
  export let capabilities: Partial<CaptureCapabilities> = {};
  export let onready: (
    remote: HTMLVideoElement,
    local: HTMLVideoElement,
    remoteFrame: HTMLImageElement,
    remoteProgressiveFrame: HTMLCanvasElement,
  ) => void;
  export let onshare: (options: ShareOptions) => void | Promise<unknown>;
  export let onstopshare: () => void | Promise<unknown> = () => {};
  export let onqualitychange: (
    quality: string,
  ) => void | Promise<unknown> = () => {};
  export let canOpenPermissionSettings = false;
  export let onopenpermissions: () => void | Promise<unknown> = () => {};
  export let expanded = false;
  export let floatingControls = false;
  export let toolsOpen = false;
  export let onclosetools: () => void = () => {};
  export let stageControls: Snippet | undefined = undefined;
  export let onstageinteraction: (() => void) | undefined = undefined;
  /** Whether the app's own full-screen stage is filling the window. */
  export let fullscreen = false;
  /** Toggles the app's own full-screen stage; never uses the browser's. */
  export let ontogglefullscreen: () => void | Promise<unknown> = () => {};

  let remote: HTMLVideoElement;
  let local: HTMLVideoElement;
  let remoteFrame: HTMLImageElement;
  let remoteProgressiveFrame: HTMLCanvasElement;
  let screen = false;
  let camera = false;
  let microphone = false;
  let systemAudio = false;
  let quality = "balanced";
  let protocol: "app" | "webrtc" = "app";
  let busyAction = "";
  let synchronizedPublishing = "";
  /**
   * Which share owns the stage while both sides stream. Flipping it swaps the
   * big stage feed with the corner preview; it snaps back to the incoming
   * share whenever only one side is streaming.
   */
  let featuredFeed: "remote" | "local" = "remote";

  /**
   * The video window size the user chose by dragging the resize grip. Both
   * dimensions are zero while the stage fills its area; resizing turns it into
   * a floating window that can be dragged back to fill (Home, double-click, or
   * — in full screen — pulling the corner out to the edges again).
   */
  let stageWidth = 0;
  let stageHeight = 0;
  let resizePointerId: number | null = null;
  let resizeStartX = 0;
  let resizeStartY = 0;
  let resizeStartWidth = 0;
  let resizeStartHeight = 0;
  let stageEl: HTMLDivElement;
  let resizeHandle: HTMLDivElement;

  const MIN_STAGE_WIDTH = 280;
  const MIN_STAGE_HEIGHT = 180;
  const FILL_SNAP_PX = 28;
  const DOCKED_MAX_HEIGHT_RATIO = 0.6;
  const SIZE_STORAGE_KEY = "sc-call-stage-size";

  $: stageSized = !floatingControls && Boolean(stageWidth && stageHeight);
  $: if (floatingControls) resizePointerId = null;
  $: canShare =
    state.callState === "connected" || state.callState === "streaming";
  $: hasSource = screen || camera || microphone;
  $: sharingActive = Boolean(state.localStream);
  $: bothFeedsLive = sharingActive && Boolean(state.remoteReady);
  $: if (!bothFeedsLive) featuredFeed = "remote";
  $: featuredLocal = bothFeedsLive && featuredFeed === "local";
  $: badges = stageStatusBadges(state, featuredLocal ? "local" : "remote");
  $: sourceChangesPending =
    sharingActive &&
    shareSourcesChanged(state, { screen, camera, microphone, systemAudio });
  $: shareLabel =
    busyAction === "share"
      ? sharingActive
        ? "Updating sharing…"
        : "Starting sharing…"
      : !sharingActive
        ? "Start sharing"
        : sourceChangesPending
          ? "Update sharing"
          : "Sharing active";
  $: permissionDenied = /notallowed|permission|denied/iu.test(
    state.lastError || "",
  );
  $: if (!screen) systemAudio = false;
  $: synchronizeShareControls(state.localStream ?? null);

  function synchronizeShareControls(stream: MediaStream | null) {
    const publishing = stream ? "web" : "";
    if (!publishing) {
      synchronizedPublishing = "";
      return;
    }
    if (publishing === synchronizedPublishing) return;
    synchronizedPublishing = publishing;
    screen = Boolean(state.screenEnabled);
    camera = Boolean(state.cameraEnabled);
    microphone = Boolean(state.micEnabled);
    systemAudio = Boolean(state.systemAudioEnabled);
    quality = state.quality || "balanced";
  }

  async function applyQuality() {
    if (!sharingActive || quality === state.quality) return;
    await act("quality", () => onqualitychange(quality));
  }

  /** The area the video window may occupy in the current layout mode. */
  function frameBox(): { width: number; height: number } {
    const frame = stageEl?.parentElement;
    const width = frame?.clientWidth || window.innerWidth;
    const height = fullscreen
      ? frame?.clientHeight || window.innerHeight
      : Math.round(window.innerHeight * DOCKED_MAX_HEIGHT_RATIO);
    return {
      width,
      height,
    };
  }

  function clampSize(value: number, min: number, max: number): number {
    return Math.max(Math.min(min, max), Math.min(max, Math.round(value)));
  }

  function fillStage(): void {
    stageWidth = 0;
    stageHeight = 0;
    persistStageSize();
  }

  function applyStageSize(
    width: number,
    height: number,
    allowFillSnap = false,
  ): void {
    const box = frameBox();
    if (
      allowFillSnap &&
      fullscreen &&
      width >= box.width - FILL_SNAP_PX &&
      height >= box.height - FILL_SNAP_PX
    ) {
      // Pulling the floating window's corner out to the screen edges fills
      // the full-screen stage again.
      fillStage();
      return;
    }
    stageWidth = clampSize(width, MIN_STAGE_WIDTH, box.width);
    stageHeight = clampSize(height, MIN_STAGE_HEIGHT, box.height);
  }

  function persistStageSize(): void {
    try {
      localStorage.setItem(
        SIZE_STORAGE_KEY,
        JSON.stringify({ width: stageWidth, height: stageHeight }),
      );
    } catch {
      return;
    }
  }

  function restoreStageSize(): void {
    try {
      const raw = localStorage.getItem(SIZE_STORAGE_KEY);
      if (!raw) return;
      const value = JSON.parse(raw) as { width?: unknown; height?: unknown };
      if (
        typeof value.width === "number" &&
        typeof value.height === "number" &&
        Number.isFinite(value.width) &&
        Number.isFinite(value.height) &&
        value.width > 0 &&
        value.height > 0
      ) {
        stageWidth = value.width;
        stageHeight = value.height;
      }
    } catch {
      return;
    }
  }

  function beginResize(event: PointerEvent): void {
    if (event.button !== 0 || resizePointerId !== null) return;
    event.preventDefault();
    event.stopPropagation();
    resizePointerId = event.pointerId;
    const rect = stageEl.getBoundingClientRect();
    resizeStartX = event.clientX;
    resizeStartY = event.clientY;
    resizeStartWidth = rect.width;
    resizeStartHeight = rect.height;
    resizeHandle.setPointerCapture(event.pointerId);
  }

  function moveResize(event: PointerEvent): void {
    if (resizePointerId !== event.pointerId) return;
    event.stopPropagation();
    applyStageSize(
      resizeStartWidth + event.clientX - resizeStartX,
      resizeStartHeight + event.clientY - resizeStartY,
      true,
    );
  }

  function endResize(event: PointerEvent): void {
    if (resizePointerId !== event.pointerId) return;
    event.stopPropagation();
    resizePointerId = null;
    if (resizeHandle.hasPointerCapture(event.pointerId)) {
      resizeHandle.releasePointerCapture(event.pointerId);
    }
    persistStageSize();
  }

  function handleResizeKeydown(event: KeyboardEvent): void {
    const step = event.shiftKey ? 64 : 24;
    if (event.key === "Home") {
      event.preventDefault();
      fillStage();
      return;
    }
    const rect = stageEl.getBoundingClientRect();
    const { width, height } = rect;
    if (event.key === "ArrowRight") applyStageSize(width + step, height);
    else if (event.key === "ArrowLeft") applyStageSize(width - step, height);
    else if (event.key === "ArrowDown") applyStageSize(width, height + step);
    else if (event.key === "ArrowUp") applyStageSize(width, height - step);
    else return;
    event.preventDefault();
    persistStageSize();
  }

  async function applyProtocol() {
    if (!sharingActive) return;
    // Switching transports republishes the current sources on the new one.
    await act("protocol", () =>
      onshare({ screen, camera, microphone, systemAudio, quality, protocol }),
    );
  }

  async function act(name: string, action: () => void | Promise<unknown>) {
    if (busyAction) return;
    const trigger = document.activeElement;
    busyAction = name;
    try {
      await action();
    } finally {
      busyAction = "";
      // Disabling controls while busy drops keyboard focus to the body; put it
      // back on the control that started the action.
      if (
        trigger instanceof HTMLElement &&
        trigger !== document.body &&
        trigger.isConnected &&
        document.activeElement === document.body
      ) {
        await tick();
        if (!trigger.hasAttribute("disabled")) {
          trigger.focus({ preventScroll: true });
        }
      }
    }
  }

  onMount(() => {
    restoreStageSize();
    onready(remote, local, remoteFrame, remoteProgressiveFrame);
  });
</script>

<section
  class="panel callpanel"
  class:expanded
  class:sharing-controls-open={expanded && toolsOpen}
  hidden={!active}
  aria-label="Presentation controls"
>
  <div class="call-stage-frame" class:sized={stageSized}>
    <div
      class="call-stage"
      class:sized={stageSized}
      bind:this={stageEl}
      role="group"
      aria-label="Presentation video"
      class:ready={state.remoteReady || sharingActive}
      class:featured-local={featuredLocal}
      class:resizing={resizePointerId !== null}
      onpointerup={onstageinteraction}
      onpointermove={onstageinteraction}
      style:width={stageSized ? `${stageWidth}px` : null}
      style:height={stageSized ? `${stageHeight}px` : null}
    >
      {#if !floatingControls}
        <button
          class="call-stage__fullscreen icon-button"
          disabled={!state.remoteReady && !sharingActive && !fullscreen}
          aria-label={fullscreen ? "Exit full screen" : "Enter full screen"}
          title={fullscreen ? "Exit full screen" : "Enter full screen"}
          onclick={() => act("fullscreen", ontogglefullscreen)}
        >
          <Icon name={fullscreen ? "minimize" : "maximize"} size={16} />
        </button>
      {/if}
      <video
        bind:this={remote}
        autoplay
        playsinline
        hidden={!state.remoteReady}
        aria-label="Incoming presentation stream"
      ></video>
      <img
        bind:this={remoteFrame}
        class="screen-frame"
        hidden
        alt="Incoming screen presentation"
      />
      <canvas
        bind:this={remoteProgressiveFrame}
        class="screen-frame progressive-frame"
        hidden
        aria-label="Incoming adaptive screen presentation"
      >
        Incoming adaptive screen presentation
      </canvas>
      <video
        bind:this={local}
        class="local-preview"
        autoplay
        muted
        playsinline
        hidden={!state.localStream}
        class:full={!state.remoteReady || featuredLocal}
        aria-label={featuredLocal
          ? "Your sharing stream"
          : "Your sharing preview"}
      ></video>
      {#if bothFeedsLive}
        <button
          class="call-stage__swap icon-button"
          aria-label={featuredLocal ? "Show their stream" : "Show my stream"}
          title={featuredLocal
            ? "Show their stream on the stage"
            : "Show my stream on the stage"}
          onclick={() => (featuredFeed = featuredLocal ? "remote" : "local")}
        >
          <Icon name="switch-feed" size={16} />
        </button>
      {/if}
      <p>
        {state.callState === "inviting"
          ? "Waiting for your contact to accept…"
          : "Ready · choose what to share"}
      </p>
      <PresentationBadges
        {badges}
        withPreview={sharingActive && Boolean(state.remoteReady)}
      />
      {#if !floatingControls}
        <PresentationResizeHandle
          bind:handle={resizeHandle}
          {beginResize}
          {moveResize}
          {endResize}
          {fillStage}
          {handleResizeKeydown}
        />
      {/if}
      {@render stageControls?.()}
    </div>
  </div>

  <div
    id="presentation-sharing-controls"
    class="call-tools"
    hidden={expanded && !toolsOpen}
    role={expanded ? "complementary" : undefined}
    aria-label={expanded ? "Sharing controls" : undefined}
  >
    {#if expanded && toolsOpen}
      <header class="sidebar-head">
        <h2>Sharing controls</h2>
        <button
          id="close-sharing-controls"
          class="sidebar-close ghost"
          aria-label="Close sharing controls"
          title="Close sharing controls"
          onclick={onclosetools}
        >
          <Icon name="close" />
        </button>
      </header>
    {/if}
    {#if permissionDenied}
      <div class="recovery-banner" role="alert">
        <div>
          <strong>Sharing permission is blocked</strong>
          <span>
            Allow the required screen, camera, or microphone access in your
            device or browser settings, then try again.
          </span>
        </div>
        {#if canOpenPermissionSettings}
          <button
            class="icon-label"
            aria-label="Open app settings"
            title="Open app settings"
            disabled={Boolean(busyAction)}
            onclick={() => act("permissions", onopenpermissions)}
          >
            <Icon name="settings" />{busyAction === "permissions"
              ? "Opening…"
              : "Settings"}
          </button>
        {/if}
      </div>
    {/if}
    <div class="call-summary">
      <strong>
        {state.remoteReady
          ? "Receiving a presentation"
          : sharingActive
            ? "Sharing"
            : "Choose what to share"}
      </strong>
    </div>

    <div class="call-row call-sources" role="group" aria-label="Share sources">
      <label class="compact-toggle">
        <input
          type="checkbox"
          disabled={!canShare || !capabilities.screen || Boolean(busyAction)}
          bind:checked={screen}
        /> Screen
      </label>
      <label class="compact-toggle">
        <input
          type="checkbox"
          disabled={!canShare || !capabilities.camera || Boolean(busyAction)}
          bind:checked={camera}
        /> Camera
      </label>
      <label class="compact-toggle">
        <input
          type="checkbox"
          disabled={!canShare ||
            !capabilities.microphone ||
            Boolean(busyAction)}
          bind:checked={microphone}
        /> Mic
      </label>
      <label class="compact-toggle">
        <input
          type="checkbox"
          disabled={!canShare ||
            !capabilities.systemAudio ||
            !screen ||
            Boolean(busyAction)}
          bind:checked={systemAudio}
        /> System audio
      </label>
    </div>
    <div class="call-row call-options" role="group" aria-label="Stream options">
      <select
        class="compact-quality"
        aria-label="Stream protocol"
        title="Stream protocol"
        disabled={!canShare || Boolean(busyAction)}
        bind:value={protocol}
        onchange={() => void applyProtocol()}
      >
        <option value="app">App stream · default</option>
        <option value="webrtc" disabled={!webrtcSupported}>
          WebRTC · shares network addresses
        </option>
      </select>
      <select
        class="compact-quality"
        aria-label="Stream quality"
        title="Stream quality"
        disabled={!canShare || Boolean(busyAction)}
        bind:value={quality}
        onchange={() => void applyQuality()}
      >
        <option value="low">Low · 480p / 10 fps</option><option
          value="balanced"
        >
          Balanced · 480p / 15 fps
        </option><option value="high">High · 720p / 24 fps</option>
      </select>
      <button
        class="primary compact-share icon-label"
        disabled={!canShare ||
          !hasSource ||
          Boolean(busyAction) ||
          (sharingActive && !sourceChangesPending)}
        title={!hasSource
          ? "Select at least one source"
          : sharingActive && !sourceChangesPending
            ? "These sources are already shared. Quality changes apply automatically."
            : sharingActive
              ? "Share the selected sources instead"
              : "Start sharing the selected sources"}
        onclick={() =>
          act("share", () =>
            onshare({
              screen,
              camera,
              microphone,
              systemAudio,
              quality,
              protocol,
            }),
          )}
      >
        <Icon name="monitor" />{shareLabel}
      </button>
      {#if sharingActive}
        <button
          class="icon-label"
          aria-label="Stop sharing"
          title="Stop sharing"
          disabled={Boolean(busyAction)}
          onclick={() => act("stop-share", onstopshare)}
        >
          <Icon name="stop" />{busyAction === "stop-share"
            ? "Stopping…"
            : "Stop"}
        </button>
      {/if}
    </div>
  </div>
</section>

<style>
  section.callpanel.expanded {
    position: relative;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    gap: 0;
    min-height: 0;
    max-height: none;
    margin: 0;
    padding: 0;
    overflow: hidden;
    border: 0;
    border-radius: 0;
  }

  .call-stage-frame {
    position: relative;
    min-width: 0;
    display: grid;
  }

  /* The frame hugs a resized window instead of keeping the default slot. */
  .call-stage-frame.sized,
  .expanded .call-stage-frame {
    min-height: 0;
  }

  .expanded .call-stage-frame {
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
  }

  .expanded .call-stage {
    border: 0;
    border-radius: 0;
  }

  /* A resized stage is a floating video window centered in its area. */
  .call-stage.sized {
    justify-self: center;
    align-self: center;
    max-width: 100%;
    max-height: 60dvh;
    box-shadow: 0 18px 60px rgba(0, 0, 0, 0.42);
  }

  .expanded .call-stage.sized {
    max-height: 100%;
    border: 1px solid color-mix(in srgb, var(--line) 72%, transparent);
    border-radius: 15px;
    box-shadow: 0 24px 90px rgba(0, 0, 0, 0.5);
  }

  .call-stage.resizing {
    user-select: none;
  }

  .expanded .call-tools {
    min-width: 0;
    min-height: 0;
    align-content: start;
    overflow: auto;
    overscroll-behavior: contain;
    padding: 0 8px 8px;
    border-inline-start: 1px solid var(--line-subtle);
    background: var(--panel);
  }

  :global(.portrait-presentation) .expanded .call-tools {
    position: absolute;
    z-index: 5;
    inset: 0 0 0 auto;
    width: min(76vw, 360px);
  }

  .call-tools[hidden] {
    display: none;
  }

  section.callpanel {
    gap: 12px;
    padding: 12px;
    border-color: color-mix(in srgb, var(--line) 72%, transparent);
    border-radius: 18px;
    background: color-mix(in srgb, var(--panel) 92%, transparent);
    box-shadow: var(--shadow-soft);
  }

  .call-stage {
    border-color: color-mix(in srgb, var(--line) 72%, transparent);
    border-radius: 15px;
    box-shadow: inset 0 1px 0 color-mix(in srgb, white 5%, transparent);
  }

  .call-stage__fullscreen {
    position: absolute;
    z-index: 4;
    top: 8px;
    right: 8px;
    border-color: rgba(255, 255, 255, 0.14);
    border-radius: 11px;
    color: #fff;
    background: rgba(5, 10, 16, 0.76);
  }

  .call-stage__swap {
    position: absolute;
    z-index: 4;
    top: 8px;
    left: 8px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 11px;
    color: #fff;
    background: rgba(5, 10, 16, 0.76);
    cursor: pointer;
  }
  .call-sources {
    flex-wrap: wrap;
    justify-content: flex-start;
    gap: 7px;
  }

  .call-options {
    flex-wrap: wrap;
    justify-content: flex-start;
    gap: 7px;
    padding-top: 7px;
    border-top: 1px solid color-mix(in srgb, var(--line) 66%, transparent);
  }

  /* Compact windows trade chrome density for picture area. */
  @container stage ((max-width: 460px) or (max-height: 280px)) {
    .call-stage__fullscreen,
    .call-stage__swap {
      width: 32px;
      min-height: 32px;
      top: 6px;
    }

    .call-stage__fullscreen {
      right: 6px;
    }

    .call-stage__swap {
      left: 6px;
    }
  }

  @container stage ((max-width: 320px) or (max-height: 200px)) {
    .call-stage__fullscreen,
    .call-stage__swap {
      width: 28px;
      min-height: 28px;
    }
  }

  @media (pointer: coarse) {
    .call-stage__fullscreen,
    .call-stage__swap {
      width: 44px;
      min-height: 44px;
    }
  }

  .call-tools {
    padding: 2px;
    border-radius: 12px;
  }

  .call-summary {
    min-height: 36px;
    display: flex;
    align-items: center;
    padding: 0 2px 8px;
    border-bottom: 1px solid color-mix(in srgb, var(--line) 66%, transparent);
  }

  .compact-toggle {
    min-height: 36px;
    padding: 7px 10px;
    border: 1px solid color-mix(in srgb, var(--line) 72%, transparent);
    border-radius: 11px;
    background: color-mix(in srgb, var(--soft) 82%, transparent);
    cursor: pointer;
    transition:
      border-color 140ms ease,
      background-color 140ms ease;
  }

  .compact-toggle:has(input:checked) {
    border-color: color-mix(in srgb, var(--accent) 48%, var(--line));
    color: var(--text);
    background: color-mix(in srgb, var(--accent) 10%, var(--soft));
  }

  .compact-toggle:has(input:disabled) {
    cursor: not-allowed;
    opacity: 0.58;
  }

  .compact-toggle input {
    width: 14px;
    height: 14px;
    margin: 0 3px 0 0;
  }

  .compact-quality {
    min-height: 36px;
    border-radius: 11px;
    background: color-mix(in srgb, var(--soft) 82%, transparent);
  }

  .compact-share {
    min-height: 36px;
    border-radius: 11px;
  }
</style>
