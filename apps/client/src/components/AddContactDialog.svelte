<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { api } from "../lib/api";
  import { trapFocus } from "../lib/focusTrap";
  import { isPairingLink, MAX_SCAN_ZOOM, MIN_SCAN_ZOOM } from "../lib/qr";
  import { createQrScanner, loadImageElement } from "../lib/qrScanner";
  import Icon from "./Icon.svelte";
  import QrCodeViewer from "./QrCodeViewer.svelte";

  export let initialStep: 1 | 2 = 1;
  export let handshake = "";
  export let verificationCode = "";
  export let contactName = "";
  export let peerLink = "";
  export let onpair: (link: string) => Promise<boolean>;
  export let onverify: () => Promise<boolean>;
  export let onfinish: () => void = () => {};
  export let onclose: () => void = () => {};
  export let ondiscard: () => void = () => {};
  export let oncopy: (
    value: string,
    message?: string,
  ) => void | Promise<unknown> = () => {};

  let step: 1 | 2 = initialStep;
  let error = "";
  let busy = false;
  let qrSpan = 0;
  let qrPath = "";
  let qrBusy = false;
  let qrExpanded = false;
  let qrExpandButton: HTMLButtonElement;
  let scanning = false;
  let cameraReady = false;
  let scanBusy = false;
  let scanFeedback = "";
  let scanStream: MediaStream | null = null;
  let scanTimer = 0;
  let scanGeneration = 0;
  let imageLoadGeneration = 0;
  let scanVideo: HTMLVideoElement;
  let scanVideoWidth = 0;
  let scanVideoHeight = 0;
  let scanPanel: HTMLElement;
  let scanImage: HTMLImageElement | null = null;
  let scanImageUrl = "";
  let scanZoomPercent = 100;
  let scanFileInput: HTMLInputElement;
  let scanButton: HTMLButtonElement;
  let scanImageButton: HTMLButtonElement;
  $: scanAspect = scanImage
    ? scanImage.naturalWidth / scanImage.naturalHeight
    : scanVideoWidth && scanVideoHeight
      ? scanVideoWidth / scanVideoHeight
      : 4 / 3;
  const scanSource = createQrScanner();
  const shareAvailable =
    typeof navigator !== "undefined" && typeof navigator.share === "function";
  let dialogPanel: HTMLElement;
  let firstInput: HTMLInputElement;
  let skipButton: HTMLButtonElement;
  const priorFocus = document.activeElement as HTMLElement | null;

  focusCurrentStep();

  function focusCurrentStep() {
    void tick().then(() => {
      const focusTarget =
        step === 2
          ? skipButton
          : window.matchMedia?.("(pointer: coarse)").matches
            ? dialogPanel
            : firstInput;
      focusTarget?.focus({ preventScroll: true });
    });
  }

  function close() {
    if (!busy) onclose();
  }

  async function pasteLink() {
    if (scanning) stopScan();
    clearScanImage();
    error = "";
    scanFeedback = "";
    try {
      if (!navigator.clipboard?.readText)
        throw new Error("Clipboard access is unavailable.");
      peerLink = (await navigator.clipboard.readText()).trim();
      if (!peerLink) error = "No pairing link was found on the clipboard.";
    } catch {
      error =
        "Clipboard access is unavailable. Paste the pairing link manually.";
    }
  }

  async function shareLink() {
    if (!handshake || !shareAvailable) return;
    error = "";
    try {
      await navigator.share({
        title: "Contact link",
        text: handshake,
      });
    } catch (shareError) {
      if (
        shareError instanceof DOMException &&
        shareError.name === "AbortError"
      )
        return;
      error = "The system share menu is unavailable. Copy the link instead.";
    }
  }

  async function toggleQrCode() {
    if (qrPath) {
      qrPath = "";
      qrSpan = 0;
      qrExpanded = false;
      return;
    }
    if (!handshake || qrBusy) return;
    qrBusy = true;
    error = "";
    try {
      const code = await api.qrCode(handshake);
      qrSpan = code.span;
      qrPath = code.path;
    } catch {
      error = "The QR code could not be rendered. Copy the link instead.";
    } finally {
      qrBusy = false;
    }
  }

  function expandQrCode() {
    if (scanning) stopScan();
    qrExpanded = true;
  }

  async function closeQrCode() {
    qrExpanded = false;
    await tick();
    qrExpandButton?.focus({ preventScroll: true });
  }

  async function startScan() {
    if (scanning) return;
    error = "";
    scanFeedback = "";
    if (!navigator.mediaDevices?.getUserMedia) {
      scanFeedback =
        "Camera scanning is unavailable. Scan an image or paste the pairing link.";
      return;
    }
    clearScanImage();
    scanning = true;
    const generation = ++scanGeneration;
    await tick();
    if (generation !== scanGeneration) return;
    scanPanel?.scrollIntoView?.({ block: "nearest" });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
      });
      if (generation !== scanGeneration) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      scanStream = stream;
      await tick();
      if (generation !== scanGeneration) return;
      scanVideo.srcObject = scanStream;
      await scanVideo.play();
      if (generation !== scanGeneration) return;
      cameraReady = true;
      void captureScanFrame();
      scanTimer = window.setInterval(() => void captureScanFrame(), 700);
    } catch (cause) {
      if (generation !== scanGeneration) return;
      stopScan();
      scanFeedback =
        cause instanceof DOMException && cause.name === "NotAllowedError"
          ? "Camera permission was denied. Scan an image or paste the pairing link."
          : "The camera could not start. Scan an image or paste the pairing link.";
    }
  }

  /** Route one decoded payload into the pairing link field. */
  function applyScannedText(text: string | null): boolean {
    const scanned = text?.trim() ?? "";
    if (!scanned) return false;
    if (!isPairingLink(scanned)) {
      scanFeedback = "That QR code is not a contact pairing link.";
      return false;
    }
    if (scanned === handshake) {
      scanFeedback =
        "This is your QR code. Scan the code from your contact’s app.";
      return false;
    }
    peerLink = scanned;
    error = "";
    scanFeedback = "Contact link scanned.";
    return true;
  }

  async function captureScanFrame() {
    if (
      !scanning ||
      scanBusy ||
      !scanVideo?.videoWidth ||
      scanVideo.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
    )
      return;
    const generation = scanGeneration;
    scanBusy = true;
    try {
      const text = await scanSource(
        scanVideo,
        scanVideo.videoWidth,
        scanVideo.videoHeight,
        scanZoomPercent,
      );
      if (generation !== scanGeneration) return;
      if (applyScannedText(text)) {
        stopScan();
        scanButton?.focus({ preventScroll: true });
      }
    } catch {
      if (generation !== scanGeneration) return;
      stopScan();
      scanFeedback =
        "Camera frames could not be scanned. Try again or scan an image.";
    } finally {
      if (generation === scanGeneration) scanBusy = false;
    }
  }

  async function loadScanImage(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    stopScan();
    clearScanImage();
    if (file.type && !file.type.startsWith("image/")) {
      scanFeedback = "Choose an image file containing the QR code.";
      return;
    }
    const loadGeneration = imageLoadGeneration;
    error = "";
    scanFeedback = "Opening image…";
    let url = "";
    try {
      url = URL.createObjectURL(file);
      const image = await loadImageElement(url);
      if (loadGeneration !== imageLoadGeneration) {
        URL.revokeObjectURL(url);
        return;
      }
      scanImage = image;
      scanImageUrl = url;
      await tick();
      if (loadGeneration !== imageLoadGeneration) return;
      scanPanel?.scrollIntoView?.({ block: "nearest" });
      await scanLoadedImage(true);
    } catch {
      if (url) URL.revokeObjectURL(url);
      if (loadGeneration === imageLoadGeneration)
        scanFeedback = "That image could not be opened. Try another file.";
    }
  }

  async function scanLoadedImage(tryCenter = false) {
    const image = scanImage;
    if (!image || scanBusy) return;
    const generation = scanGeneration;
    scanBusy = true;
    scanFeedback = "Scanning image…";
    try {
      let text = await scanSource(
        image,
        image.naturalWidth,
        image.naturalHeight,
        scanZoomPercent,
      );
      // Small codes in large images rarely scan at fit size; retry once with
      // the centre magnified before giving up.
      if (generation === scanGeneration && tryCenter && !text?.trim()) {
        text = await scanSource(
          image,
          image.naturalWidth,
          image.naturalHeight,
          200,
        );
      }
      if (generation !== scanGeneration) return;
      if (text?.trim()) {
        if (applyScannedText(text)) {
          clearScanImage();
          scanImageButton?.focus({ preventScroll: true });
        }
      } else {
        scanFeedback =
          "No QR code found. Adjust the scan size or try another image.";
      }
    } catch {
      if (generation === scanGeneration)
        scanFeedback = "That image could not be scanned. Try another file.";
    } finally {
      if (generation === scanGeneration) scanBusy = false;
    }
  }

  function rescanAfterResize() {
    if (scanImage) void scanLoadedImage();
  }

  function clearScanImage() {
    imageLoadGeneration += 1;
    scanGeneration += 1;
    scanBusy = false;
    scanImage = null;
    if (scanImageUrl) URL.revokeObjectURL(scanImageUrl);
    scanImageUrl = "";
    scanZoomPercent = 100;
  }

  function stopScan() {
    scanGeneration += 1;
    scanning = false;
    cameraReady = false;
    scanBusy = false;
    if (scanTimer) window.clearInterval(scanTimer);
    scanTimer = 0;
    for (const track of scanStream?.getTracks() ?? []) track.stop();
    scanStream = null;
    if (scanVideo) scanVideo.srcObject = null;
    scanVideoWidth = 0;
    scanVideoHeight = 0;
  }

  async function pair() {
    if (busy || !contactName.trim() || !peerLink.trim()) return;
    if (peerLink.trim() === handshake) {
      error =
        "This pairing link belongs to your app. Use the link from your contact's app.";
      return;
    }
    stopScan();
    clearScanImage();
    scanFeedback = "";
    busy = true;
    error = "";
    try {
      if (await onpair(peerLink.trim())) {
        peerLink = "";
        step = 2;
        focusCurrentStep();
      } else {
        error =
          "The contact could not be paired. Check the link and try again.";
      }
    } finally {
      busy = false;
    }
  }

  async function verify() {
    if (busy) return;
    busy = true;
    error = "";
    try {
      if (await onverify()) onfinish();
      else
        error = "Verification could not be saved. Try again or skip for now.";
    } finally {
      busy = false;
    }
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      if (scanning) {
        stopScan();
        scanFeedback = "";
        scanButton?.focus({ preventScroll: true });
      } else if (scanImage) removeScanImage();
      else close();
      return;
    }
    trapFocus(event, dialogPanel);
  }

  function removeScanImage() {
    clearScanImage();
    scanFeedback = "";
    scanImageButton?.focus({ preventScroll: true });
  }

  function blockBodyScroll() {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }

  const restoreBodyScroll = blockBodyScroll();
  onMount(() => {
    const stopCamera = () => {
      if (scanning) stopScan();
    };
    const stopWhenHidden = () => {
      if (document.hidden) stopCamera();
    };
    document.addEventListener("visibilitychange", stopWhenHidden);
    window.addEventListener("secure-comms-background", stopCamera);
    return () => {
      document.removeEventListener("visibilitychange", stopWhenHidden);
      window.removeEventListener("secure-comms-background", stopCamera);
    };
  });
  onDestroy(() => {
    stopScan();
    clearScanImage();
    restoreBodyScroll();
    if (priorFocus?.isConnected) priorFocus.focus();
  });
</script>

<div
  class="contact-dialog"
  role="dialog"
  tabindex="-1"
  aria-modal={!qrExpanded}
  aria-labelledby="add-contact-title"
  onkeydown={handleKeydown}
>
  <button
    type="button"
    class="contact-dialog-backdrop"
    inert={qrExpanded}
    tabindex="-1"
    aria-label="Close add contact"
    onclick={close}
  ></button>
  <section
    class="contact-dialog-panel panel"
    bind:this={dialogPanel}
    tabindex="-1"
    inert={qrExpanded}
  >
    <header class="contact-dialog-head">
      <div>
        <p class="eyebrow">
          {initialStep === 2 ? "Verification" : `Step ${step} of 2`}
        </p>
        <h2 id="add-contact-title">
          {step === 1 ? "Exchange secure links" : "Compare identities"}
        </h2>
      </div>
      <button
        class="icon-button ghost"
        aria-label="Close"
        title="Close"
        disabled={busy}
        onclick={close}
      >
        <Icon name="close" />
      </button>
    </header>

    {#if step === 1}
      <form
        class="contact-dialog-body"
        onsubmit={(event) => {
          event.preventDefault();
          void pair();
        }}
      >
        <p>
          Send your pairing link to your contact and paste theirs below. Each
          link works once.
        </p>
        <label>
          <span>Contact name</span>
          <input
            bind:this={firstInput}
            bind:value={contactName}
            type="text"
            autocomplete="off"
            maxlength="80"
            placeholder="For example, Casey"
            disabled={busy}
            required
          />
        </label>
        <div class="contact-link-box">
          <span>{handshake ? "Your pairing link" : "Generating link…"}</span>
          <div class="contact-link-actions">
            <button
              type="button"
              class="icon-button"
              aria-label="Copy link"
              title="Copy link"
              disabled={!handshake}
              onclick={() =>
                oncopy(
                  handshake,
                  "Pairing link copied. Clear your clipboard after sharing.",
                )}
            >
              <Icon name="copy" />
            </button>
            {#if shareAvailable}
              <button
                type="button"
                class="icon-button"
                aria-label="Share link"
                title="Share link"
                disabled={!handshake}
                onclick={shareLink}
              >
                <Icon name="share" />
              </button>
            {/if}
            <button
              type="button"
              class="icon-button"
              aria-label={qrPath ? "Hide QR" : "Show QR"}
              title={qrPath ? "Hide QR" : "Show QR"}
              aria-expanded={Boolean(qrPath)}
              disabled={!handshake || qrBusy}
              onclick={toggleQrCode}
            >
              <Icon name="qr" />
            </button>
          </div>
        </div>
        {#if qrPath}
          <div class="qr-share-panel">
            <svg
              viewBox={`0 0 ${qrSpan} ${qrSpan}`}
              role="img"
              aria-label="Pairing QR code"
              shape-rendering="crispEdges"
            >
              <rect width={qrSpan} height={qrSpan} fill="#ffffff" />
              <path d={qrPath} fill="#000000" />
            </svg>
            <div class="qr-share-footer">
              <p>Have your contact scan this code with their app.</p>
              <button
                bind:this={qrExpandButton}
                type="button"
                class="icon-button"
                aria-label="Expand QR code"
                title="Expand QR code"
                aria-haspopup="dialog"
                onclick={expandQrCode}
              >
                <Icon name="maximize" />
              </button>
            </div>
          </div>
        {/if}
        <label>
          <span>Contact’s pairing link</span>
          <input
            bind:value={peerLink}
            oninput={() => (scanFeedback = "")}
            type="password"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            placeholder="Paste your contact’s pairing link"
            disabled={busy}
          />
        </label>
        <div class="contact-dialog-actions contact-scan-actions">
          <button
            bind:this={scanButton}
            type="button"
            class="ghost icon-label"
            aria-label={scanning ? "Stop scanning" : "Scan QR"}
            title={scanning ? "Stop scanning" : "Scan QR"}
            onclick={() => {
              if (scanning) {
                stopScan();
                scanFeedback = "";
              } else void startScan();
            }}
            disabled={busy}
          >
            <Icon name="camera" />{scanning ? "Stop" : "Scan QR"}
          </button>
          <button
            bind:this={scanImageButton}
            type="button"
            class="ghost icon-label"
            aria-label="Scan image"
            title="Scan a QR code from an image file"
            disabled={busy}
            onclick={() => scanFileInput?.click()}
          >
            <Icon name="folder" />Scan image
          </button>
          <button
            type="button"
            class="icon-label"
            aria-label="Paste"
            title="Paste"
            disabled={busy}
            onclick={pasteLink}
          >
            <Icon name="paste" />Paste
          </button>
          <input
            bind:this={scanFileInput}
            type="file"
            accept="image/*"
            hidden
            onchange={loadScanImage}
          />
        </div>
        <p class="qr-scan-feedback" role="status">{scanFeedback}</p>
        {#if scanning || scanImage}
          <div class="qr-scan-panel" bind:this={scanPanel}>
            {#if scanning}
              <p class="qr-scan-hint">
                {cameraReady
                  ? "Center your contact’s QR code in the preview."
                  : "Starting camera…"}
              </p>
            {/if}
            <div class="qr-scan-preview" style:--scan-aspect={scanAspect}>
              {#if scanning && !scanImage}
                <video
                  bind:this={scanVideo}
                  bind:videoWidth={scanVideoWidth}
                  bind:videoHeight={scanVideoHeight}
                  class="qr-scan-video"
                  autoplay
                  playsinline
                  muted
                  style:transform={`scale(${scanZoomPercent / 100})`}
                ></video>
              {/if}
              {#if scanImage}
                <img
                  class="qr-scan-image"
                  src={scanImageUrl}
                  alt="QR code chosen for scanning"
                  style:transform={`scale(${scanZoomPercent / 100})`}
                />
              {/if}
            </div>
            <div class="qr-scan-zoom">
              <label for="qr-scan-size">Scan size</label>
              <input
                id="qr-scan-size"
                type="range"
                min={MIN_SCAN_ZOOM * 100}
                max={MAX_SCAN_ZOOM * 100}
                step="10"
                bind:value={scanZoomPercent}
                disabled={busy || (scanImage !== null && scanBusy)}
                onchange={rescanAfterResize}
              />
              <span>{scanZoomPercent}%</span>
            </div>
            {#if scanImage}
              <div class="qr-scan-image-actions">
                <button
                  type="button"
                  class="ghost icon-label"
                  aria-label="Rescan image"
                  title="Rescan image"
                  disabled={busy || scanBusy}
                  onclick={() => void scanLoadedImage()}
                >
                  <Icon name="refresh" />Rescan
                </button>
                <button
                  type="button"
                  class="ghost icon-label"
                  aria-label="Remove image"
                  title="Remove image"
                  disabled={busy}
                  onclick={removeScanImage}
                >
                  <Icon name="close" />Remove
                </button>
              </div>
            {/if}
          </div>
        {/if}
        <div class="contact-dialog-secondary">
          <button
            type="button"
            class="ghost icon-label"
            aria-label="Discard setup"
            title="Discard setup"
            disabled={busy}
            onclick={ondiscard}
          >
            <Icon name="trash" />Discard
          </button>
          <button
            type="submit"
            class="primary icon-label"
            disabled={busy || !contactName.trim() || !peerLink.trim()}
          >
            <Icon name="user-plus" />{busy ? "Pairing…" : "Pair contact"}
          </button>
        </div>
      </form>
    {:else}
      <div class="contact-dialog-body">
        <p>
          Compare the full code, including uppercase and lowercase letters,
          through a separate trusted channel. Messaging stays locked until you
          verify the contact.
        </p>
        {#if contactName && contactName !== "Not paired"}
          <p class="contact-name-summary">
            Saved as <strong><bdi>{contactName}</bdi></strong>
          </p>
        {/if}
        {#if handshake}
          <div class="setup-link-reminder">
            <div>
              <strong>Your pairing link is still available</strong>
              <span>
                Send it if your contact still needs to finish pairing.
              </span>
            </div>
            <button
              type="button"
              class="icon-button"
              aria-label="Copy my link"
              title="Copy my link"
              onclick={() =>
                oncopy(
                  handshake,
                  "Pairing link copied. Clear your clipboard after sharing.",
                )}
            >
              <Icon name="copy" />
            </button>
          </div>
        {/if}
        <div class="verification-code">
          <span>Identity verification code</span>
          <code>{verificationCode || "Unavailable"}</code>
          <button
            class="icon-button"
            aria-label="Copy code"
            title="Copy code"
            disabled={!verificationCode}
            onclick={() => oncopy(verificationCode, "Verification code copied")}
          >
            <Icon name="copy" />
          </button>
        </div>
        <div class="contact-dialog-actions">
          <button
            bind:this={skipButton}
            class="ghost icon-label"
            aria-label={initialStep === 2 ? "Close" : "Skip for now"}
            title={initialStep === 2 ? "Close" : "Skip for now"}
            disabled={busy}
            onclick={onfinish}
          >
            <Icon name="close" />{initialStep === 2 ? "Close" : "Skip"}
          </button>
          <button
            class="primary icon-label"
            aria-label="Verify matching codes"
            title="Verify matching codes"
            disabled={busy || !verificationCode}
            onclick={verify}
          >
            <Icon name="shield" />{busy ? "Saving…" : "Verify"}
          </button>
        </div>
      </div>
    {/if}

    {#if error}<p class="contact-dialog-error" role="alert">{error}</p>{/if}
  </section>
  {#if qrExpanded && qrPath}
    <QrCodeViewer span={qrSpan} path={qrPath} onclose={closeQrCode} />
  {/if}
</div>
