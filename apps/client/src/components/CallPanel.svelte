<script lang="ts">
  import { onMount } from "svelte";
  import { shareSourcesChanged } from "../lib/mediaFlow";
  import type {
    CaptureCapabilities,
    MediaView,
    ShareOptions,
  } from "../lib/types";
  import Icon from "./Icon.svelte";

  export let state: MediaView;
  export let active = false;
  export let capabilities: Partial<CaptureCapabilities> = {};
  export let onready: (
    remote: HTMLVideoElement,
    local: HTMLVideoElement,
    remoteFrame: HTMLImageElement,
    localFrame: HTMLImageElement,
    remoteProgressiveFrame: HTMLCanvasElement,
  ) => void;
  export let onshare: (options: ShareOptions) => void | Promise<unknown>;
  export let onstopshare: () => void | Promise<unknown> = () => {};
  export let onqualitychange: (
    quality: string,
  ) => void | Promise<unknown> = () => {};
  export let canOpenPermissionSettings = false;
  export let onopenpermissions: () => void | Promise<unknown> = () => {};

  let remote: HTMLVideoElement;
  let local: HTMLVideoElement;
  let remoteFrame: HTMLImageElement;
  let localFrame: HTMLImageElement;
  let remoteProgressiveFrame: HTMLCanvasElement;
  let callStage: HTMLElement;
  let screen = false;
  let camera = false;
  let microphone = false;
  let systemAudio = false;
  let quality = "balanced";
  let busyAction = "";
  let synchronizedPublishing = "";
  let fullscreen = false;

  $: canShare =
    state.callState === "connected" || state.callState === "streaming";
  $: hasSource = screen || camera || microphone;
  $: sharingActive = Boolean(state.localStream || state.nativeScreenActive);
  $: nativeScreenSelected = Boolean(capabilities.nativeScreenFrames && screen);
  $: sourceChangesPending =
    sharingActive &&
    shareSourcesChanged(state, { screen, camera, microphone, systemAudio });
  $: permissionDenied = /notallowed|permission|denied/iu.test(
    state.lastError || "",
  );
  $: embeddedMediaFailed =
    /produced no frames|could not display a native screen frame|native screen capture ended/iu.test(
      state.lastError || "",
    );
  $: if (!screen) systemAudio = false;
  $: if (nativeScreenSelected) camera = microphone = systemAudio = false;
  $: synchronizeShareControls(
    state.localStream ?? null,
    Boolean(state.nativeScreenActive),
  );

  function synchronizeShareControls(
    stream: MediaStream | null,
    nativeScreenActive: boolean,
  ) {
    const publishing = nativeScreenActive ? "native" : stream ? "web" : "";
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

  async function toggleFullscreen() {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
      return;
    }
    if (callStage?.requestFullscreen) {
      await callStage.requestFullscreen();
      return;
    }
    const fallback = (
      state.remoteReady
        ? state.remoteScreenEnabled
          ? remoteProgressiveFrame?.hidden === false
            ? remoteProgressiveFrame
            : remoteFrame
          : remote
        : state.nativeScreenActive
          ? localFrame
          : local
    ) as HTMLElement & {
      webkitEnterFullscreen?: () => void;
    };
    fallback?.webkitEnterFullscreen?.();
  }

  async function act(name: string, action: () => void | Promise<unknown>) {
    if (busyAction) return;
    busyAction = name;
    try {
      await action();
    } finally {
      busyAction = "";
    }
  }

  onMount(() => {
    onready(remote, local, remoteFrame, localFrame, remoteProgressiveFrame);
    const updateFullscreen = () =>
      (fullscreen = document.fullscreenElement === callStage);
    document.addEventListener("fullscreenchange", updateFullscreen);
    return () =>
      document.removeEventListener("fullscreenchange", updateFullscreen);
  });
</script>

<section
  class="panel callpanel"
  hidden={!active}
  aria-label="Presentation controls"
>
  <div
    class="call-stage"
    class:ready={state.remoteReady || sharingActive}
    bind:this={callStage}
  >
    <button
      class="call-stage__fullscreen icon-button"
      disabled={!state.remoteReady && !sharingActive}
      aria-label={fullscreen ? "Exit full screen" : "View media full screen"}
      title={fullscreen ? "Exit full screen" : "Full screen"}
      onclick={() => act("fullscreen", toggleFullscreen)}
      ><Icon name={fullscreen ? "minimize" : "maximize"} size={16} /></button
    >
    <video
      bind:this={remote}
      autoplay
      playsinline
      hidden={!state.remoteReady}
      aria-label="Incoming presentation stream"
    ></video>
    <img
      bind:this={remoteFrame}
      class="native-frame"
      hidden
      alt="Incoming screen presentation"
    />
    <canvas
      bind:this={remoteProgressiveFrame}
      class="native-frame progressive-frame"
      hidden
      aria-label="Incoming adaptive screen presentation"
      >Incoming adaptive screen presentation</canvas
    >
    <video
      bind:this={local}
      class="local-preview"
      autoplay
      muted
      playsinline
      hidden={!state.localStream}
      class:full={!state.remoteReady}
      aria-label="Your presentation preview"
    ></video>
    <img
      bind:this={localFrame}
      class="native-frame local-preview"
      class:full={!state.remoteReady}
      hidden
      alt="Your screen presentation preview"
    />
    <p>
      {state.callState === "inviting"
        ? "Waiting for the peer to accept…"
        : "Ready · choose what to present"}
    </p>
  </div>

  <div class="call-tools">
    {#if embeddedMediaFailed}
      <div class="recovery-banner" role="alert">
        <div>
          <strong>Built-in screen capture stopped</strong>
          <span
            >Stop the presentation, check diagnostics, and start it again. The
            app remains on its native encrypted capture path.</span
          >
        </div>
      </div>
    {:else if permissionDenied}
      <div class="recovery-banner" role="alert">
        <div>
          <strong>Media permission is blocked</strong>
          <span
            >Allow screen, camera, or microphone access in the system and
            app/site settings, then start the stream again.</span
          >
        </div>
        {#if canOpenPermissionSettings}
          <button
            class="icon-label"
            disabled={Boolean(busyAction)}
            onclick={() => act("permissions", onopenpermissions)}
            ><Icon name="settings" />{busyAction === "permissions"
              ? "Opening…"
              : "Open app settings"}</button
          >
        {/if}
      </div>
    {/if}
    <div class="call-summary">
      <strong
        >{state.remoteReady
          ? "Receiving presentation"
          : sharingActive
            ? "Presenting now"
            : "Choose sources"}</strong
      >
    </div>

    <div class="call-row call-sources">
      <label class="compact-toggle"
        ><input
          type="checkbox"
          disabled={!canShare || !capabilities.screen || Boolean(busyAction)}
          bind:checked={screen}
        /> Screen</label
      >
      <label class="compact-toggle"
        ><input
          type="checkbox"
          disabled={!canShare ||
            !capabilities.camera ||
            nativeScreenSelected ||
            Boolean(busyAction)}
          bind:checked={camera}
        /> Camera</label
      >
      <label class="compact-toggle"
        ><input
          type="checkbox"
          disabled={!canShare ||
            !capabilities.microphone ||
            nativeScreenSelected ||
            Boolean(busyAction)}
          bind:checked={microphone}
        /> Mic</label
      >
      <label class="compact-toggle"
        ><input
          type="checkbox"
          disabled={!canShare ||
            !capabilities.systemAudio ||
            !screen ||
            nativeScreenSelected ||
            Boolean(busyAction)}
          bind:checked={systemAudio}
        /> System audio</label
      >
      <select
        class="compact-quality"
        aria-label="Stream quality"
        disabled={!canShare || state.nativeScreenActive || Boolean(busyAction)}
        bind:value={quality}
        onchange={() => void applyQuality()}
      >
        <option value="low">Low · 480p / 10 fps</option><option value="balanced"
          >Balanced · 480p / 15 fps</option
        ><option value="high">High · 720p / 24 fps</option>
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
            ? "These sources are already active; quality changes apply automatically"
            : sharingActive
              ? "Replace the current stream with these sources"
              : "Start streaming the selected sources"}
        onclick={() =>
          act("share", () =>
            onshare({ screen, camera, microphone, systemAudio, quality }),
          )}
        ><Icon name="monitor" />{busyAction === "share"
          ? sharingActive
            ? "Updating…"
            : "Starting…"
          : sharingActive
            ? sourceChangesPending
              ? "Update stream"
              : "Stream active"
            : "Start stream"}</button
      >
      {#if sharingActive}
        <button
          class="icon-label"
          disabled={Boolean(busyAction)}
          onclick={() => act("stop-share", onstopshare)}
          ><Icon name="close" />{busyAction === "stop-share"
            ? "Stopping…"
            : "Stop stream"}</button
        >
      {/if}
    </div>
  </div>
</section>

<style>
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
    backdrop-filter: blur(10px);
  }
  .call-stage:fullscreen {
    width: 100vw;
    height: 100vh;
    min-height: 100vh;
    border: 0;
    border-radius: 0;
    background: #000;
  }
  .call-stage:fullscreen :is(video, .native-frame) {
    background: #000;
  }
  .call-sources {
    flex-wrap: wrap;
    justify-content: flex-start;
    gap: 7px;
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
