<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { fileSizeError } from "../lib/fileLimits";
  import {
    createOutgoingPreview,
    previewMediaKind,
    type PreviewMediaKind,
  } from "../lib/outgoingPreview";
  import { replyPreview, replyReference } from "../lib/replyState";
  import type { Message } from "../lib/types";
  import { VoiceRecorder, formatClipDuration } from "../lib/voiceRecorder";
  import Icon from "./Icon.svelte";

  export let onsend: (
    body: string,
    file: File | null,
    replyTo: string,
  ) => Promise<void>;
  export let replyingTo: Message | null = null;
  export let oncancelreply: () => void = () => {};
  export let disabled = false;
  export let removeFileMetadata = true;
  export let contactsOpen = false;
  export let settingsOpen = false;
  export let ontogglecontacts: () => void = () => {};
  export let ontogglesettings: () => void = () => {};
  export let disabledReason =
    "Open Contacts and add a contact before sending messages.";

  let body = "";
  let file: File | null = null;
  let fileInput: HTMLInputElement;
  let messageInput: HTMLTextAreaElement;
  let busy = false;
  let dragActive = false;
  let fileError = "";
  let recorder: VoiceRecorder | null = null;
  let recording = false;
  let recordingMs = 0;
  let recordTimer = 0;
  let recordError = "";
  let attachmentPreviewFile: File | null = null;
  let attachmentPreviewUrl = "";
  let attachmentPreviewKind: PreviewMediaKind = "";
  let failedAttachmentPreviewUrl = "";

  $: activeReply = replyingTo ? replyPreview(replyingTo) : null;
  $: replyFileConflict = Boolean(replyingTo && file);
  $: composerError =
    recordError ||
    fileError ||
    (replyFileConflict
      ? "Remove the attachment or cancel the reply. They are sent separately."
      : "");
  $: updateAttachmentPreview(file);

  onDestroy(() => {
    recorder?.cancel();
    if (recordTimer) clearInterval(recordTimer);
    releaseAttachmentPreview();
  });

  function releaseAttachmentPreview() {
    if (attachmentPreviewUrl.startsWith("blob:"))
      URL.revokeObjectURL(attachmentPreviewUrl);
    attachmentPreviewFile = null;
    attachmentPreviewUrl = "";
    attachmentPreviewKind = "";
    failedAttachmentPreviewUrl = "";
  }

  function updateAttachmentPreview(selected: File | null) {
    if (selected === attachmentPreviewFile) return;
    releaseAttachmentPreview();
    attachmentPreviewFile = selected;
    if (!selected) return;
    try {
      const preview = createOutgoingPreview(selected);
      attachmentPreviewUrl = preview.previewUrl;
      attachmentPreviewKind = preview.previewUrl
        ? previewMediaKind(selected.type)
        : "";
    } catch {
      // The attachment remains sendable when this runtime cannot allocate a
      // local object URL; the extension badge is the safe fallback.
    }
  }

  function markAttachmentPreviewFailed() {
    failedAttachmentPreviewUrl = attachmentPreviewUrl;
  }

  function formatBytes(bytes: number) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024)
      return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
    return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MiB`;
  }

  function selectFile(selected: File | null) {
    fileError = "";
    recordError = "";
    if (!selected) {
      file = null;
      return;
    }
    if (replyingTo) {
      file = null;
      if (fileInput) fileInput.value = "";
      fileError =
        "Send the reply first, then attach a file in a separate message.";
      return;
    }
    const invalidSize = fileSizeError(selected.size);
    if (invalidSize) {
      file = null;
      if (fileInput) fileInput.value = "";
      fileError = invalidSize;
      return;
    }
    if (body.trim().length > 8_000) {
      file = null;
      if (fileInput) fileInput.value = "";
      fileError =
        "File captions are limited to 8,000 characters. Shorten the message before attaching a file.";
      return;
    }
    file = selected;
  }

  function handleDrop(event: DragEvent) {
    event.preventDefault();
    dragActive = false;
    if (busy || disabled || recording) return;
    selectFile(event.dataTransfer?.files?.[0] || null);
  }

  function handlePaste(event: ClipboardEvent) {
    if (busy || disabled || recording || file) return;
    const pastedFile = [...(event.clipboardData?.files || [])][0];
    if (!pastedFile) return;
    event.preventDefault();
    selectFile(pastedFile);
  }

  function resizeMessageInput() {
    if (!messageInput) return;
    messageInput.style.height = "auto";
    messageInput.style.height = `${Math.min(messageInput.scrollHeight, 120)}px`;
  }

  async function startRecording() {
    if (busy || disabled || recording || file) return;
    recordError = "";
    const next = new VoiceRecorder();
    try {
      await next.start();
    } catch (error) {
      recordError =
        error instanceof Error ? error.message : "Could not start recording.";
      return;
    }
    recorder = next;
    recording = true;
    recordingMs = 0;
    recordTimer = window.setInterval(() => {
      recordingMs = recorder?.elapsedMs ?? 0;
    }, 250);
  }

  async function stopRecording() {
    const active = recorder;
    if (recordTimer) {
      clearInterval(recordTimer);
      recordTimer = 0;
    }
    if (!active) {
      recording = false;
      return;
    }
    const clip = await active.stop();
    recorder = null;
    recording = false;
    recordingMs = 0;
    if (clip) selectFile(clip);
  }

  function cancelRecording() {
    recorder?.cancel();
    recorder = null;
    if (recordTimer) {
      clearInterval(recordTimer);
      recordTimer = 0;
    }
    recording = false;
    recordingMs = 0;
  }

  async function submit() {
    if (busy || disabled || (!body.trim() && !file)) return;
    if (replyFileConflict) {
      fileError =
        "Remove the attachment or cancel the reply before sending. Replies and files are sent separately.";
      return;
    }
    const submittedBody = body.trim();
    const submittedFile = file;
    busy = true;
    fileError = "";
    body = "";
    file = null;
    if (fileInput) fileInput.value = "";
    void tick().then(resizeMessageInput);

    try {
      await onsend(
        submittedBody,
        submittedFile,
        submittedFile || !replyingTo ? "" : replyReference(replyingTo),
      );
    } catch {
      body = submittedBody;
      file = submittedFile;
      void tick().then(resizeMessageInput);
    } finally {
      busy = false;
    }
  }
</script>

<section
  class="panel composer"
  class:drop-active={dragActive}
  aria-label="Compose message"
  ondragenter={(event) => {
    if (
      !busy &&
      !disabled &&
      !recording &&
      event.dataTransfer?.types.includes("Files")
    )
      dragActive = true;
  }}
  ondragover={(event) => {
    if (!busy && !disabled) event.preventDefault();
  }}
  ondragleave={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node))
      dragActive = false;
  }}
  ondrop={handleDrop}
>
  {#if activeReply}
    <div class="composer-reply-banner">
      <div>
        <span>Replying to {activeReply.author}</span>
        <strong>{activeReply.text}</strong>
      </div>
      <button
        class="icon-button ghost"
        aria-label="Cancel reply"
        title="Cancel reply"
        disabled={busy}
        onclick={oncancelreply}><Icon name="close" /></button
      >
    </div>
  {/if}

  {#if file}
    <div class="attachment-chip">
      {#if attachmentPreviewUrl && attachmentPreviewUrl !== failedAttachmentPreviewUrl && attachmentPreviewKind === "image"}
        <img
          class="attachment-thumbnail"
          src={attachmentPreviewUrl}
          alt=""
          decoding="async"
          onerror={markAttachmentPreviewFailed}
        />
      {:else}
        <span class="file-icon"
          >{file.name.split(".").pop()?.slice(0, 4).toUpperCase() ||
            "FILE"}</span
        >
      {/if}
      <div>
        <strong><bdi>{file.name}</bdi></strong><span
          >{formatBytes(file.size)} · {removeFileMetadata
            ? "Metadata cleaning on"
            : "Metadata cleaning off"}</span
        >
      </div>
      <button
        class="icon-button ghost"
        disabled={busy || disabled}
        aria-label="Remove attachment"
        title="Remove attachment"
        onclick={() => {
          selectFile(null);
          if (fileInput) fileInput.value = "";
        }}><Icon name="close" /></button
      >
      {#if attachmentPreviewUrl && attachmentPreviewUrl !== failedAttachmentPreviewUrl && attachmentPreviewKind === "video"}
        <!-- svelte-ignore a11y_media_has_caption -->
        <video
          class="attachment-player"
          src={attachmentPreviewUrl}
          controls
          preload="metadata"
          playsinline
          aria-label={`Preview of ${file.name}`}
          onerror={markAttachmentPreviewFailed}
        ></video>
      {:else if attachmentPreviewUrl && attachmentPreviewUrl !== failedAttachmentPreviewUrl && attachmentPreviewKind === "audio"}
        <audio
          class="attachment-player attachment-audio"
          src={attachmentPreviewUrl}
          controls
          preload="metadata"
          aria-label={`Preview of ${file.name}`}
          onerror={markAttachmentPreviewFailed}
        ></audio>
      {/if}
    </div>
  {/if}

  {#if recording}
    <div class="voice-record-bar" role="status" aria-live="polite">
      <span class="voice-dot" aria-hidden="true"></span>
      <span class="voice-timer">{formatClipDuration(recordingMs)}</span>
      <span class="voice-hint">Recording voice message…</span>
      <button
        type="button"
        class="primary compact icon-label"
        disabled={busy}
        onclick={stopRecording}><Icon name="paperclip" />Attach</button
      >
      <button type="button" class="ghost icon-label" onclick={cancelRecording}
        ><Icon name="close" />Cancel</button
      >
    </div>
  {:else}
    <form
      onsubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label
        class="attach-button"
        class:disabled={busy || disabled || Boolean(replyingTo)}
        title={replyingTo
          ? "Send the reply before attaching a file"
          : "Attach a file"}
        aria-label="Attach a file"
      >
        <Icon name="paperclip" />
        <input
          bind:this={fileInput}
          type="file"
          disabled={busy || disabled || Boolean(replyingTo)}
          onchange={(event) =>
            selectFile(event.currentTarget.files?.[0] || null)}
        />
      </label>

      <button
        type="button"
        class="voice-button"
        class:disabled={busy ||
          disabled ||
          Boolean(file) ||
          Boolean(replyingTo)}
        disabled={busy || disabled || Boolean(file) || Boolean(replyingTo)}
        aria-label="Record a voice message"
        title="Record a voice message"
        onclick={startRecording}><Icon name="microphone" /></button
      >

      <textarea
        bind:this={messageInput}
        id="message-composer-input"
        bind:value={body}
        disabled={busy || disabled}
        placeholder={disabled
          ? disabledReason
          : file
            ? "Add a note…"
            : replyingTo
              ? "Write a reply…"
              : "Write a message…"}
        aria-label="Message"
        aria-describedby={composerError
          ? "composer-guidance"
          : disabled
            ? "composer-disabled-reason"
            : undefined}
        title={disabled ? disabledReason : undefined}
        maxlength={file ? 8_000 : 20_000}
        rows="1"
        oninput={resizeMessageInput}
        onpaste={handlePaste}
        onkeydown={(event) => {
          if (event.key === "Escape" && replyingTo) {
            event.preventDefault();
            oncancelreply();
            return;
          }
          if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            void submit();
          }
        }}></textarea>

      <button
        id="composer-contacts-toggle"
        type="button"
        class="composer-panel-toggle"
        class:active={contactsOpen}
        aria-expanded={contactsOpen}
        aria-controls="contacts-sidebar"
        aria-label={contactsOpen ? "Close contacts" : "Open contacts"}
        title={contactsOpen ? "Close contacts" : "Open contacts"}
        onclick={ontogglecontacts}><Icon name="user-plus" /></button
      >

      <button
        id="composer-settings-toggle"
        type="button"
        class="composer-panel-toggle"
        class:active={settingsOpen}
        aria-expanded={settingsOpen}
        aria-controls="settings-sidebar"
        aria-label={settingsOpen ? "Close settings" : "Open settings"}
        title={settingsOpen ? "Close settings" : "Open settings"}
        onclick={ontogglesettings}><Icon name="settings" /></button
      >

      <button
        class="primary composer-send"
        aria-label={busy ? "Sending message" : "Send message"}
        title={busy ? "Sending message" : "Send message"}
        disabled={busy ||
          disabled ||
          replyFileConflict ||
          (!body.trim() && !file)}><Icon name="send" /></button
      >
    </form>
  {/if}
  {#if disabled}<span id="composer-disabled-reason" class="visually-hidden"
      >{disabledReason}</span
    >{/if}
  {#if composerError}<p
      id="composer-guidance"
      class="composer-error"
      role="alert"
    >
      {composerError}
    </p>{/if}
</section>

<style>
  section.composer {
    position: relative;
    padding: 12px clamp(12px, 2.4vw, 34px)
      max(14px, env(safe-area-inset-bottom));
    border-color: color-mix(in srgb, var(--line) 66%, transparent);
    background: color-mix(in srgb, var(--panel) 94%, transparent);
    box-shadow: 0 -12px 34px rgba(0, 0, 0, 0.08);
    backdrop-filter: blur(18px) saturate(125%);
  }

  section.composer > * {
    width: min(100%, 1080px);
    margin-inline: auto;
  }

  section.composer form {
    display: grid;
    grid-template-columns: 40px 40px minmax(0, 1fr) 40px 40px 40px;
    align-items: end;
    gap: 4px;
    padding: 5px;
    border: 1px solid color-mix(in srgb, var(--line) 78%, transparent);
    border-radius: 19px;
    background: color-mix(in srgb, var(--soft) 84%, transparent);
    box-shadow:
      var(--shadow-soft),
      inset 0 1px 0 color-mix(in srgb, white 5%, transparent);
    transition:
      border-color 140ms ease,
      box-shadow 140ms ease;
  }

  section.composer form:focus-within {
    border-color: color-mix(in srgb, var(--accent) 62%, var(--line));
    box-shadow:
      0 0 0 3px color-mix(in srgb, var(--accent) 10%, transparent),
      var(--shadow-soft);
  }

  section.composer .attach-button,
  section.composer .voice-button,
  section.composer .composer-panel-toggle {
    width: 40px;
    height: 40px;
    min-height: 40px;
    border: 0;
    border-radius: 13px;
    color: var(--muted);
    background: transparent !important;
  }

  section.composer .attach-button {
    color: var(--accent) !important;
  }

  section.composer .attach-button:hover,
  section.composer .voice-button:hover:not(:disabled),
  section.composer .composer-panel-toggle:hover:not(:disabled) {
    color: var(--text);
    background: color-mix(in srgb, var(--raised) 82%, transparent) !important;
  }

  section.composer .composer-panel-toggle.active {
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 12%, var(--raised)) !important;
  }

  section.composer textarea {
    min-height: 40px;
    padding: 9px 10px;
    border: 0;
    border-radius: 12px;
    background: transparent;
    box-shadow: none;
    line-height: 1.45;
  }

  section.composer textarea:focus-visible {
    outline: 0;
  }

  section.composer form > .primary {
    width: 40px;
    min-height: 40px;
    padding: 0;
    border-radius: 13px;
    box-shadow: 0 7px 18px color-mix(in srgb, var(--accent) 18%, transparent);
  }

  .attachment-chip,
  .composer-reply-banner {
    border-radius: 14px;
    background: color-mix(in srgb, var(--soft) 88%, transparent);
    box-shadow: inset 0 1px 0 color-mix(in srgb, white 4%, transparent);
  }

  .attachment-chip {
    margin-bottom: 9px;
    padding: 9px;
    border-color: color-mix(in srgb, var(--line) 72%, transparent);
  }

  .composer-reply-banner {
    border: 1px solid color-mix(in srgb, var(--accent) 24%, var(--line));
    border-left: 3px solid var(--accent);
  }

  .composer-error {
    margin: 6px 8px 0;
    font-size: 0.69rem;
  }

  .attachment-thumbnail {
    width: 42px;
    height: 42px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--surface);
    object-fit: cover;
  }

  .attachment-player {
    grid-column: 1 / -1;
    width: 100%;
    max-height: 180px;
    border-radius: 8px;
    background: #03090f;
  }

  .attachment-audio {
    height: 38px;
    background: transparent;
  }

  @media (max-width: 520px) {
    section.composer {
      padding: 8px 8px max(12px, env(safe-area-inset-bottom));
    }

    section.composer form {
      grid-template-columns: 40px 40px minmax(0, 1fr) 40px 40px 40px;
      border-radius: 17px;
    }
  }

  @media (pointer: coarse) {
    section.composer form {
      grid-template-columns: 44px 44px minmax(0, 1fr) 44px 44px 44px;
    }

    section.composer .attach-button,
    section.composer .voice-button,
    section.composer .composer-panel-toggle {
      width: 44px;
      height: 44px;
      min-height: 44px;
    }

    section.composer textarea {
      min-height: 44px;
    }

    section.composer form > .primary {
      width: 44px;
      min-height: 44px;
    }
  }
</style>
