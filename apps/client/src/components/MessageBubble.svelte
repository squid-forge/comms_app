<script lang="ts">
  import MessageOptionsMenu from "./MessageOptionsMenu.svelte";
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
  import MessageTimestamp from "./MessageTimestamp.svelte";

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
  let optionsMenu: { close: (restoreFocus?: boolean) => void } | undefined;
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
  $: pendingConsentOffer =
    waitingForConsent &&
    onreceive &&
    message?.payload.receiveConsent !== "declined"
      ? consentOffer
      : undefined;
  $: canOpenInSession =
    pendingConsentOffer !== undefined &&
    pendingConsentOffer.commitment.size <= 8 * 1024 * 1024;
  $: messageTimestamp = message?.receivedAt || timestamp;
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

  async function act(name: string, action: () => void | Promise<unknown>) {
    if (busyAction) return;
    busyAction = name;
    try {
      return await action();
    } finally {
      busyAction = "";
    }
  }

  async function fileAction(
    name: string,
    action: () => void | Promise<unknown>,
  ) {
    optionsMenu?.close(true);
    await act(name, action);
  }

  function beginReply() {
    optionsMenu?.close();
    if (message) onreply?.(message);
  }

  function beginNote() {
    optionsMenu?.close();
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
          {/if}
          <MessageTimestamp
            value={messageTimestamp}
            separate={message.direction !== "received"}
          />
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
    <footer
      class="message-actions compact-actions"
      role="group"
      aria-label="Message actions"
    >
      {#if onreply}
        <button
          class="message-action icon-label"
          aria-label="Reply"
          title="Reply"
          disabled={!canPeerActions || messageDeliveryPending}
          onclick={beginReply}
        >
          <Icon name="reply" size={16} />
        </button>
      {/if}
      <MessageOptionsMenu bind:this={optionsMenu} label="Message options">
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
      </MessageOptionsMenu>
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
          <MessageTimestamp value={messageTimestamp} separate />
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
          <i aria-hidden="true"><Icon name="play" /></i>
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

        {#if pendingConsentOffer}
          {@const size = pendingConsentOffer.commitment.size}
          <span>{size.toLocaleString()} {size === 1 ? "byte" : "bytes"}</span>
          {#if canChooseDestination}
            <small>A saved file can be opened in other apps.</small>
          {/if}
          {#if !canOpenInSession}
            <small>Opening in memory is available for files up to 8 MiB.</small>
          {/if}
        {:else if !waitingForConsent && !transfer.removed && !transfer.complete && !transfer.awaitingConsent}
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
      {#if pendingConsentOffer}
        {@const offer = pendingConsentOffer}
        <IncomingFileConsent
          {canOpenInSession}
          {canChooseDestination}
          disabled={!canPeerActions || Boolean(busyAction)}
          onchoose={(choice: FileReceiveChoice) =>
            act(choice, () => onreceive?.({ ...offer, choice }))}
        />
      {/if}
      {#if message && onreply}
        <button
          class="message-action icon-label"
          aria-label="Reply"
          title="Reply"
          disabled={!canPeerActions}
          onclick={beginReply}
        >
          <Icon name="reply" size={16} />
        </button>
      {/if}
      {#if transfer.complete && transfer.downloadUrl && !transfer.outgoing && !transfer.removed}
        <button
          class="message-action icon-label"
          aria-label="Save file…"
          title="Save file…"
          disabled={Boolean(busyAction)}
          onclick={() => {
            optionsMenu?.close();
            return act("save", () => onsave(transfer));
          }}
        >
          <Icon name="download" />{busyAction === "save" ? "Saving…" : "Save"}
        </button>
      {/if}
      <MessageOptionsMenu bind:this={optionsMenu} label="File options">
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
      </MessageOptionsMenu>
    </footer>
  </article>
{/if}

<style>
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
</style>
