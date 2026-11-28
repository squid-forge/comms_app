<script lang="ts">
  import { onDestroy } from "svelte";
  import {
    messageDomId,
    replyPreview,
    type ReplyPreview,
  } from "../lib/replyState";
  import type { Message, Transfer } from "../lib/types";
  import {
    incomingConsentOffer,
    type FileReceiveChoice,
    type FileReceiveDecision,
  } from "../lib/fileConsent";
  import { transferEtaLabel } from "../lib/transferEta";
  import { authoritativeTransferProgress } from "../lib/transferProgress";
  import { previewMediaKind } from "../lib/outgoingPreview";
  import { formatClipDuration } from "../lib/voiceRecorder";
  import Icon from "./Icon.svelte";
  import IncomingFileConsent from "./IncomingFileConsent.svelte";

  export let message: Message | null = null;
  export let transfer: Transfer | null = null;
  export let onsave: (transfer: Transfer) => void | Promise<unknown> = () => {};
  export let onremove: (id: string) => void | Promise<unknown> = () => {};
  export let onpause: (
    transfer: Transfer,
    paused: boolean,
  ) => void | Promise<unknown> = () => {};
  export let onview: (transfer: Transfer) => void = () => {};
  export let onreceive:
    ((decision: FileReceiveDecision) => void | Promise<unknown>) | null = null;
  export let oncopy: (
    value: string,
    message?: string,
  ) => void | Promise<unknown> = () => {};
  export let ondelete: ((messageId: string) => void | Promise<unknown>) | null =
    null;
  export let ondeletefile:
    ((transferId: string) => void | Promise<unknown>) | null = null;
  export let onnote:
    ((transferId: string, note: string) => void | Promise<unknown>) | null =
    null;
  export let onreply: ((message: Message) => void) | null = null;
  export let onjumptoreply: ((messageId: string) => void) | null = null;
  export let replyTarget: Message | null = null;
  export let authorLabel = "";
  export let replyAuthorLabel = "";
  export let canPeerActions = true;
  export let canChooseDestination = false;
  export let timestamp = "";
  let busyAction = "";
  let noteEditing = false;
  let noteDraft = "";
  let fileOptionsMenu: HTMLDetailsElement;
  let fileOptionsPopover: HTMLDivElement;
  let fileOptionsPositionFrame: number | null = null;
  let fileOptionsListenersAttached = false;
  let failedPreviewUrl = "";

  $: transferProgress = authoritativeTransferProgress(transfer);
  $: progress = transferProgress.percent;
  $: etaLabel = transferEtaLabel(transfer);
  $: currentPreviewUrl = transfer?.previewUrl || "";
  $: if (failedPreviewUrl && failedPreviewUrl !== currentPreviewUrl)
    failedPreviewUrl = "";
  $: previewFailed = Boolean(
    currentPreviewUrl && failedPreviewUrl === currentPreviewUrl,
  );
  $: canPreview = Boolean(
    transfer &&
    !transfer.removed &&
    !previewFailed &&
    (transfer.previewUrl || transfer.previewAvailable),
  );
  $: transferMediaKind = previewMediaKind(transfer?.mimeType || "");
  $: consentOffer =
    !transfer?.removed && !transfer?.complete
      ? incomingConsentOffer(message)
      : undefined;
  $: waitingForConsent = Boolean(
    consentOffer && message?.payload.receiveConsent !== "accepted",
  );
  $: timestampDetails = formatTimestamp(message?.receivedAt || timestamp);
  $: messageDeliveryPending =
    message?.deliveryStatus === "sending" ||
    message?.deliveryStatus === "failed" ||
    message?.deliveryStatus === "unconfirmed";
  $: quotedReply = message?.payload.replyTo
    ? replyPreview(replyTarget, message.payload.replyTo)
    : null;
  $: visibleAuthor = authorLabel.trim() || message?.fromDisplayName || "";
  $: visibleReplyAuthor = replyAuthorLabel.trim() || quotedReply?.author || "";
  $: if (!noteEditing) noteDraft = transfer?.caption || "";
  let voiceClipDuration = 0;

  function captureVoiceClipDuration(event: Event) {
    const audio = event.target as HTMLAudioElement;
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      voiceClipDuration = audio.duration * 1000;
    }
  }

  function copy(value: string, message?: string): void | Promise<unknown> {
    if (!value) return;
    return oncopy(value, message);
  }

  function formatTimestamp(value: string) {
    if (!value) return null;
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return null;
    return {
      iso: date.toISOString(),
      short: date.toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
      }),
      full: date.toLocaleString([], {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    };
  }

  async function act(name: string, action: () => void | Promise<unknown>) {
    if (busyAction) return;
    busyAction = name;
    try {
      return await action();
    } finally {
      busyAction = "";
    }
  }

  function closeFileOptions() {
    if (fileOptionsPositionFrame !== null) {
      cancelAnimationFrame(fileOptionsPositionFrame);
      fileOptionsPositionFrame = null;
    }
    detachFileOptionsListeners();
    fileOptionsPopover?.removeAttribute("data-positioned");
    if (fileOptionsMenu) fileOptionsMenu.open = false;
  }

  function closeFileOptionsOnScroll(event: Event) {
    if (!fileOptionsPopover?.contains(event.target as Node)) closeFileOptions();
  }

  function closeFileOptionsOnPointer(event: PointerEvent) {
    if (!fileOptionsMenu?.contains(event.target as Node)) closeFileOptions();
  }

  function closeFileOptionsOnKey(event: KeyboardEvent) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    closeFileOptions();
    fileOptionsMenu?.querySelector<HTMLElement>("summary")?.focus();
  }

  function attachFileOptionsListeners() {
    if (fileOptionsListenersAttached) return;
    document.addEventListener("scroll", closeFileOptionsOnScroll, true);
    document.addEventListener("pointerdown", closeFileOptionsOnPointer, true);
    document.addEventListener("keydown", closeFileOptionsOnKey);
    window.addEventListener("resize", closeFileOptions);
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
    window.removeEventListener("resize", closeFileOptions);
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

  async function fileAction(
    name: string,
    action: () => void | Promise<unknown>,
  ) {
    const trigger = fileOptionsMenu?.querySelector<HTMLElement>("summary");
    closeFileOptions();
    trigger?.focus();
    await act(name, action);
  }

  function beginReply() {
    closeFileOptions();
    if (message) onreply?.(message);
  }

  function beginNote() {
    closeFileOptions();
    noteDraft = transfer?.caption || "";
    noteEditing = true;
  }

  async function saveNote() {
    const note = noteDraft.trim();
    if (!transfer || !note || !onnote) return;
    const saved = await act("note", () => onnote(transfer.transferId, note));
    if (saved !== false) noteEditing = false;
  }

  function jumpToReply(preview: ReplyPreview) {
    if (preview.available && preview.messageId)
      onjumptoreply?.(preview.messageId);
  }

  function previewFile() {
    if (!transfer || !canPreview) return;
    onview(transfer);
  }

  function markPreviewFailed() {
    failedPreviewUrl = transfer?.previewUrl || "";
  }

  function voiceClipAriaLabel(
    transfer: Transfer | null,
    durationMs: number,
  ): string {
    if (
      previewMediaKind(transfer?.mimeType || "") !== "audio" ||
      !transfer?.previewUrl
    )
      return "";
    const durationLabel =
      durationMs > 0 ? `, ${formatClipDuration(durationMs)}` : "";
    return `Voice message${durationLabel}`;
  }

  onDestroy(() => {
    detachFileOptionsListeners();
    if (fileOptionsPositionFrame !== null)
      cancelAnimationFrame(fileOptionsPositionFrame);
  });
</script>

{#if message?.payload.kind === "chat"}
  <article
    id={messageDomId(message.messageId)}
    tabindex="-1"
    class:out={message.direction === "sent"}
    class="message-card"
  >
    <header class="message-head">
      <div>
        <strong><bdi>{visibleAuthor}</bdi></strong>
        <span>
          {#if message.direction !== "received"}
            {message.deliveryStatus === "sending"
              ? "Sending…"
              : message.deliveryStatus === "unconfirmed"
                ? "Delivery unconfirmed"
                : message.deliveryStatus === "failed"
                  ? "Not sent"
                  : "Delivered"}
            {#if timestampDetails}
              ·
            {/if}
          {/if}
          {#if timestampDetails}<time
              datetime={timestampDetails.iso}
              title={timestampDetails.full}
            >
              {timestampDetails.short}
            </time>{/if}
        </span>
      </div>
    </header>

    <div class="message-body">
      {#if quotedReply}
        <button
          class="reply-quote"
          class:reply-unavailable={!quotedReply.available}
          disabled={!quotedReply.available}
          onclick={() => jumpToReply(quotedReply)}
        >
          <strong><bdi>{visibleReplyAuthor}</bdi></strong>
          <span><bdi>{quotedReply.text}</bdi></span>
        </button>
      {/if}
      <p><bdi>{message.payload.body}</bdi></p>
    </div>
    <footer class="message-actions" role="group" aria-label="Message actions">
      {#if onreply}
        <button
          class="message-action icon-label"
          disabled={!canPeerActions || messageDeliveryPending}
          onclick={beginReply}
        >
          <Icon name="reply" />Reply
        </button>
      {/if}
      <details
        class="message-menu"
        bind:this={fileOptionsMenu}
        ontoggle={positionFileOptions}
      >
        <summary
          class="icon-label"
          aria-label="Message options"
          title="Message options"
        >
          <Icon name="more" />Options
        </summary>
        <div
          class="menu-popover file-options-popover"
          bind:this={fileOptionsPopover}
        >
          <button
            class="icon-label"
            disabled={Boolean(busyAction)}
            onclick={() =>
              fileAction("copy", () => copy(message.payload.body || ""))}
          >
            <Icon name="copy" />Copy text
          </button>
          {#if ondelete}
            <button
              class="danger-menu-item icon-label"
              disabled={!canPeerActions ||
                messageDeliveryPending ||
                Boolean(busyAction)}
              onclick={() =>
                fileAction("delete", () => ondelete?.(message.messageId))}
            >
              <Icon name="trash" />{busyAction === "delete"
                ? "Deleting…"
                : "Delete for both"}
            </button>
          {/if}
        </div>
      </details>
    </footer>
  </article>
{:else if transfer}
  <article
    id={message ? messageDomId(message.messageId) : undefined}
    tabindex="-1"
    class="message-card"
    class:out={transfer.outgoing}
  >
    <header class="message-head">
      <div>
        <strong>
          {visibleAuthor || (transfer.outgoing ? "You" : "Contact")}
        </strong>
        <span>
          {transfer.removed
            ? "Removed file"
            : waitingForConsent
              ? message?.payload.receiveConsent === "declined"
                ? "Declined"
                : "Waiting for your approval"
              : transfer.status ||
                (transfer.savedPath
                  ? "Saved file"
                  : transfer.complete
                    ? transfer.outgoing
                      ? "Sent file"
                      : "Received file"
                    : `${transfer.receivedChunks}/${transfer.totalChunks}`)}
          {#if timestampDetails}
            · <time
              datetime={timestampDetails.iso}
              title={timestampDetails.full}
            >
              {timestampDetails.short}
            </time>{/if}
        </span>
      </div>
    </header>

    {#if noteEditing}
      <form
        class="file-note-editor"
        onsubmit={(event) => {
          event.preventDefault();
          void saveNote();
        }}
      >
        <label>
          <span>File note</span>
          <textarea
            bind:value={noteDraft}
            maxlength="8000"
            rows="3"
            disabled={busyAction === "note"}></textarea>
        </label>
        <div>
          <button
            type="button"
            class="ghost icon-label"
            disabled={busyAction === "note"}
            onclick={() => (noteEditing = false)}
          >
            <Icon name="close" />Cancel
          </button>
          <button
            class="primary icon-label"
            disabled={busyAction === "note" || !noteDraft.trim()}
          >
            <Icon name="save" />{busyAction === "note"
              ? "Saving…"
              : "Save note"}
          </button>
        </div>
      </form>
    {/if}

    <div
      class="file-preview"
      class:file-preview-action={canPreview}
      class:removed-transfer={transfer.removed}
    >
      {#if canPreview && !(transfer.previewUrl && transferMediaKind === "audio")}
        <button
          class="file-preview-hitbox"
          aria-label={`Preview ${transfer.fileName}`}
          title="Open preview"
          onclick={previewFile}
        ></button>
      {/if}

      {#if transfer.removed}
        <i aria-hidden="true">FILE</i>
      {:else if transferMediaKind === "audio" && transfer.previewUrl && !previewFailed}
        <audio
          class="audio-clip"
          controls
          preload="metadata"
          src={transfer.previewUrl}
          aria-label={voiceClipAriaLabel(transfer, voiceClipDuration) ||
            `Voice message ${transfer.fileName}`}
          onloadedmetadata={captureVoiceClipDuration}
          onerror={markPreviewFailed}
        ></audio>
      {:else if transfer.previewUrl && !previewFailed}
        {#if transferMediaKind === "image"}
          <img
            src={transfer.previewUrl}
            alt=""
            loading="lazy"
            decoding="async"
            onerror={markPreviewFailed}
          />
        {:else}
          <i class="play-icon" aria-hidden="true">▶</i>
        {/if}
      {:else}
        <i aria-hidden="true">
          {transfer.fileName.split(".").pop()?.slice(0, 5).toUpperCase() ||
            "FILE"}
        </i>
      {/if}

      <div class="file-copy">
        <b><bdi>{transfer.fileName}</bdi></b>
        {#if transfer.caption}<p class="file-caption">
            <bdi>{transfer.caption}</bdi>
          </p>{/if}
        {#if transfer.savedPath}
          <span>Saved with encrypted storage</span>
        {:else if !transfer.removed && !transfer.complete && !waitingForConsent && !transfer.awaitingConsent}
          <span>Transfer in progress</span>
        {:else if transfer.complete && !transfer.outgoing}
          <span>
            {transfer.storageMode === "sessionMemory"
              ? "Available for this session"
              : "Ready to save"}
          </span>
        {/if}

        {#if waitingForConsent}
          {#if consentOffer && onreceive && message?.payload.receiveConsent !== "declined"}
            <IncomingFileConsent
              offer={consentOffer}
              {canChooseDestination}
              disabled={!canPeerActions || Boolean(busyAction)}
              onchoose={(choice: FileReceiveChoice) =>
                act(choice, () => onreceive?.({ ...consentOffer, choice }))}
            />
          {/if}
        {:else if !transfer.removed && !transfer.complete && !transfer.awaitingConsent}
          <div class="transfer-stats">
            <span>
              {transfer.complete
                ? "Complete"
                : transfer.outgoing
                  ? `${progress}% confirmed by contact`
                  : `${progress}% received`}
            </span>
            <span>
              {transferProgress.acknowledgedChunks} of {transferProgress.totalChunks}
              chunks
            </span>
            {#if etaLabel}<span class="transfer-eta">{etaLabel}</span>{/if}
          </div>
          <progress
            class="progress-track"
            aria-label={transfer.outgoing
              ? `Peer acknowledged ${progress}% of transfer`
              : `${progress}% of transfer received`}
            value={progress}
            max="100"
          ></progress>
          {#if !transfer.complete && !transfer.transferId.startsWith("pending-")}
            {@const localPause = transfer.pauseReasons
              ? transfer.pauseReasons.includes(
                  transfer.outgoing ? "sender" : "receiver",
                )
              : transfer.pausedBy ===
                (transfer.outgoing ? "sender" : "receiver")}
            {@const remotePause = transfer.pauseReasons
              ? transfer.pauseReasons.includes(
                  transfer.outgoing ? "receiver" : "sender",
                )
              : transfer.pausedBy ===
                (transfer.outgoing ? "receiver" : "sender")}
            {@const errorPause = transfer.pauseReasons
              ? transfer.pauseReasons.includes("error")
              : transfer.pausedBy === "error"}
            {@const canResume = localPause || errorPause}
            <button
              class="transfer-pause ghost icon-label"
              disabled={Boolean(busyAction) || (remotePause && !canResume)}
              aria-label={canResume
                ? "Resume file transfer"
                : "Pause file transfer"}
              aria-pressed={canResume}
              title={remotePause && !canResume
                ? transfer.status
                : canResume
                  ? "Resume this file transfer"
                  : "Pause this file transfer"}
              onclick={() => act("pause", () => onpause(transfer, !canResume))}
            >
              <Icon name={canResume ? "play" : "pause"} />{remotePause &&
              !canResume
                ? transfer.status
                : canResume
                  ? "Resume"
                  : "Pause"}
            </button>
          {/if}
        {/if}
      </div>
    </div>
    <footer class="message-actions" role="group" aria-label="File actions">
      {#if message && onreply}
        <button
          class="message-action icon-label"
          disabled={!canPeerActions}
          onclick={beginReply}
        >
          <Icon name="reply" />Reply
        </button>
      {/if}
      {#if transfer.complete && transfer.downloadUrl && !transfer.outgoing && !transfer.removed}
        <button
          class="message-action icon-label"
          disabled={Boolean(busyAction)}
          onclick={() => {
            closeFileOptions();
            return act("save", () => onsave(transfer));
          }}
        >
          <Icon name="save" />{busyAction === "save" ? "Saving…" : "Save file…"}
        </button>
      {/if}
      <details
        class="message-menu"
        bind:this={fileOptionsMenu}
        ontoggle={positionFileOptions}
      >
        <summary
          class="icon-label"
          aria-label="File options"
          title="File options"
        >
          <Icon name="more" />Options
        </summary>
        <div
          class="menu-popover file-options-popover"
          bind:this={fileOptionsPopover}
        >
          <button
            class="icon-label"
            disabled={Boolean(busyAction)}
            onclick={() =>
              fileAction("copy", () =>
                copy(transfer?.fileName || "", "File name copied."),
              )}
          >
            <Icon name="copy" />Copy filename
          </button>
          {#if message && transfer.outgoing && transfer.complete && !transfer.removed && onnote}
            <button
              class="icon-label"
              disabled={!canPeerActions || Boolean(busyAction)}
              onclick={beginNote}
            >
              <Icon name="edit" />{transfer.caption ? "Edit note" : "Add note"}
            </button>
          {/if}
          {#if transfer.complete && !transfer.outgoing && !transfer.removed}
            <button
              class="danger-menu-item icon-label"
              disabled={Boolean(busyAction)}
              onclick={() =>
                fileAction("remove", () => onremove(transfer.transferId))}
            >
              <Icon name="trash" />{busyAction === "remove"
                ? "Removing…"
                : "Remove local copy"}
            </button>
          {/if}
          {#if message && ondeletefile}
            <button
              class="danger-menu-item icon-label"
              disabled={!canPeerActions || Boolean(busyAction)}
              onclick={() =>
                fileAction("delete", () =>
                  ondeletefile?.(
                    message.payload.transferId || transfer.transferId,
                  ),
                )}
            >
              <Icon name="trash" />{busyAction === "delete"
                ? "Deleting…"
                : "Delete for both"}
            </button>
          {/if}
        </div>
      </details>
    </footer>
  </article>
{/if}

<style>
  .message-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 2px 4px;
    margin-top: 8px;
    padding-top: 4px;
    border-top: 1px solid var(--line);
  }

  .message-action,
  .message-menu summary {
    min-width: 32px;
    min-height: 30px;
    gap: 5px;
    padding: 4px 7px;
    border: 0;
    border-radius: 5px;
    color: var(--muted);
    background: transparent;
    font: inherit;
    font-size: 0.73rem;
    font-weight: 600;
  }

  .message-menu summary {
    cursor: pointer;
    list-style: none;
  }

  .message-menu summary::-webkit-details-marker {
    display: none;
  }

  .message-action:hover:not(:disabled),
  .message-menu summary:hover,
  .message-menu[open] summary {
    color: var(--text);
    background: var(--surface-hover);
  }

  .menu-popover {
    width: 174px;
    gap: 3px;
    padding: 6px;
    border-color: color-mix(in srgb, var(--line) 76%, transparent);
    border-radius: 6px;
    background: var(--panel);
    box-shadow: var(--shadow-popover);
  }

  .menu-popover button {
    min-height: 36px;
    border-radius: 5px;
  }

  .reply-quote {
    border-radius: 5px;
  }

  .file-preview {
    grid-template-columns: 64px minmax(0, 1fr);
    gap: 12px;
  }

  .file-preview img,
  .file-preview i,
  .file-preview-hitbox {
    width: 64px;
    height: 58px;
    border-radius: 6px;
  }

  .file-preview i {
    border-color: color-mix(in srgb, var(--line) 70%, transparent);
    background: color-mix(in srgb, var(--soft) 82%, transparent);
  }

  .file-copy {
    gap: 5px;
  }

  .file-copy b {
    font-size: 0.82rem;
  }

  .file-caption {
    line-height: 1.45;
  }

  .file-note-editor {
    border-radius: 6px;
  }

  @media (max-width: 620px) {
    article.message-card {
      max-width: 92%;
    }
  }

  @media (max-width: 440px) {
    article.message-card {
      max-width: 96%;
      padding: 9px 11px 10px;
    }

    .file-preview img,
    .file-preview i,
    .file-preview-hitbox {
      width: 52px;
      height: 50px;
    }

    .file-preview {
      grid-template-columns: 52px minmax(0, 1fr);
    }
  }

  @media (pointer: coarse) {
    .message-action,
    .message-menu summary {
      min-width: 44px;
      min-height: 44px;
    }

    .menu-popover button {
      min-height: 44px;
    }
  }
</style>
