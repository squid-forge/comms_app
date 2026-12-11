<script lang="ts">
  import { onMount, tick } from "svelte";
  import { api } from "../lib/api";
  import { bytesToBase64 } from "../lib/base64";
  import type { Contact } from "../lib/contacts";
  import { avatarHue, contactInitials } from "../lib/contacts";
  import {
    labelCreationError,
    labelOptions,
    resolveNewLabel,
  } from "../lib/contactManagement";
  import { prepareFileForSend } from "../lib/fileMetadata";
  import Icon from "./Icon.svelte";

  export let contact: Contact | null = null;
  export let contacts: Contact[] = [];
  export let removeFileMetadata = true;
  export let onupdatelabel: (
    contact: Contact,
    label: string,
  ) => void = () => {};
  export let onclose: () => void;

  const NEW_LABEL = "__new__";
  const supportedTypes =
    "image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm";
  let dialog: HTMLDialogElement;
  let file: File | null = null;
  let audience = "all";
  let selected: string[] = [];
  let url = "";
  let mimeType = "";
  let expiresAt = 0;
  let expiryTimer: ReturnType<typeof setTimeout>;
  let busy = true;
  let error = "";
  let destroyed = false;
  let segment: "status" | "details" = "status";
  let labelChoice = contact?.label ?? "";
  let newLabel = "";
  let labelError = "";
  let labelInput: HTMLInputElement;

  $: verifiedContacts = contacts.filter((entry) => entry.verified);
  $: contactLabels = labelOptions(contacts);

  function setExpiry(timestamp: number | null) {
    clearTimeout(expiryTimer);
    expiresAt = timestamp ?? 0;
    if (!expiresAt) return;
    expiryTimer = setTimeout(
      () => {
        expiresAt = 0;
        if (url) URL.revokeObjectURL(url);
        url = "";
      },
      Math.max(0, expiresAt * 1000 - Date.now()),
    );
  }

  async function load() {
    if (contact && !contact.verified) {
      busy = false;
      return;
    }
    busy = true;
    error = "";
    try {
      if (!contact) {
        const result = await api.ownStatus();
        if (!destroyed) setExpiry(result.expiresAt);
        return;
      }
      const { status } = await api.contactStatus(contact.relationshipId);
      if (destroyed || !status || status.expiresAt * 1000 <= Date.now()) return;
      if (!supportedTypes.split(",").includes(status.mimeType)) return;
      const bytes = Uint8Array.from(atob(status.data), (character) =>
        character.charCodeAt(0),
      );
      mimeType = status.mimeType;
      url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
      setExpiry(status.expiresAt);
    } catch {
      if (!destroyed)
        error = contact
          ? "Status unavailable. Your contact may be offline or need an update."
          : "Could not check your status.";
    } finally {
      if (!destroyed) busy = false;
    }
  }

  function duration(file: File): Promise<number> {
    const video = document.createElement("video");
    const source = URL.createObjectURL(file);
    return new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(() => finish(), 5000);
      function finish(value?: number) {
        clearTimeout(timeout);
        video.removeAttribute("src");
        URL.revokeObjectURL(source);
        if (value !== undefined) resolve(value);
        else reject(new Error("This video could not be opened."));
      }
      video.preload = "metadata";
      video.onloadedmetadata = () => finish(video.duration);
      video.onerror = () => finish();
      video.src = source;
    });
  }

  async function publish() {
    if (!file || busy) return;
    busy = true;
    error = "";
    try {
      if (
        !supportedTypes.split(",").includes(file.type) ||
        !file.size ||
        file.size > 1024 * 1024
      ) {
        throw new Error("Choose a supported image or video up to 1 MiB.");
      }
      if (file.type.startsWith("video/")) {
        const seconds = await duration(file);
        if (!Number.isFinite(seconds) || seconds > 30) {
          throw new Error("Choose a video that is 30 seconds or shorter.");
        }
      }
      const prepared = await prepareFileForSend(file, {
        removeEmbeddedMetadata: removeFileMetadata,
      });
      const bytes = new Uint8Array(await prepared.file.arrayBuffer());
      if (destroyed) return;
      const result = await api.publishStatus(
        prepared.file.type,
        bytesToBase64(bytes),
        audience === "all" ? null : selected,
      );
      if (destroyed) return;
      setExpiry(result.expiresAt);
      file = null;
      dialog.querySelector("form")?.reset();
      audience = "all";
      selected = [];
    } catch (reason) {
      if (!destroyed)
        error =
          reason instanceof Error
            ? reason.message
            : "Could not share your status.";
    } finally {
      if (!destroyed) busy = false;
    }
  }

  async function remove() {
    busy = true;
    error = "";
    try {
      await api.removeStatus();
      if (!destroyed) setExpiry(null);
    } catch {
      if (!destroyed) error = "Could not remove your status.";
    } finally {
      if (!destroyed) busy = false;
    }
  }

  function chooseLabel() {
    if (!contact) return;
    labelError = "";
    if (labelChoice === NEW_LABEL) {
      void tick().then(() => labelInput?.focus());
      return;
    }
    onupdatelabel(contact, labelChoice);
  }

  // Creating a label is explicit: only Create (or Enter) applies a name, and
  // Cancel (or Escape) restores the previous choice without writing.
  function cancelNewLabel() {
    newLabel = "";
    labelError = "";
    labelChoice = contact?.label ?? "";
  }

  function createLabel() {
    if (!contact || labelChoice !== NEW_LABEL) return;
    const name = resolveNewLabel(newLabel, contactLabels);
    if (!name) {
      labelError = labelCreationError(newLabel);
      return;
    }
    onupdatelabel(contact, name);
    labelChoice = name;
    newLabel = "";
    labelError = "";
  }

  onMount(() => {
    dialog.showModal();
    void load();
    return () => {
      destroyed = true;
      clearTimeout(expiryTimer);
      if (url) URL.revokeObjectURL(url);
    };
  });
</script>

<dialog
  bind:this={dialog}
  class="panel status-dialog"
  aria-labelledby="status-title"
  {onclose}
>
  <header class="status-head">
    <button
      class="icon-button status-close"
      aria-label="Close status"
      onclick={() => dialog.close()}
    >
      <Icon name="close" />
    </button>
    {#if contact}
      <span
        class="status-avatar"
        style:--avatar-hue={avatarHue(contact.nickname)}
        aria-hidden="true"
      >
        {contactInitials(contact.nickname)}
      </span>
    {:else}
      <span class="status-avatar own" aria-hidden="true">
        <Icon name="activity" size={22} />
      </span>
    {/if}
    <h2 id="status-title">{contact?.nickname ?? "My status"}</h2>
    {#if contact}
      <p class="trust-chip" class:verified={contact.verified}>
        <Icon name="shield" size={13} />{contact.verified
          ? "Verified contact"
          : "Unverified contact"}
      </p>
    {/if}
    {#if contact?.lastSeenAt && !Number.isNaN(Date.parse(contact.lastSeenAt))}
      <p class="status-meta">
        Conversation last opened {new Date(
          contact.lastSeenAt,
        ).toLocaleDateString()}
      </p>
    {/if}
  </header>

  {#if contact}
    <div
      class="status-segments"
      role="tablist"
      aria-label="Contact status and details"
    >
      <button
        type="button"
        role="tab"
        class="status-segment-tab"
        class:active={segment === "status"}
        aria-selected={segment === "status"}
        onclick={() => (segment = "status")}
      >
        Status
      </button>
      <button
        type="button"
        role="tab"
        class="status-segment-tab"
        class:active={segment === "details"}
        aria-selected={segment === "details"}
        onclick={() => (segment = "details")}
      >
        Details
      </button>
    </div>
  {/if}

  {#if contact}
    {#if segment === "status"}
      {#if url}
        {#if mimeType.startsWith("video/")}
          <video
            src={url}
            controls
            playsinline
            aria-label="Contact video status"
          >
            <track kind="captions" />
          </video>
        {:else}
          <img src={url} alt="Contact’s status" />
        {/if}
      {:else if !contact.verified}
        <p class="status-empty">
          Verify this contact to see their shared status.
        </p>
      {:else if !busy && !error}
        <p class="status-empty">No status shared with you.</p>
      {/if}
    {:else}
      <div class="status-detail-list">
        <div class="status-management">
          <strong>Contact management</strong>
          <label>
            <span>Contact label</span>
            <select
              aria-label="Contact label"
              disabled={busy}
              bind:value={labelChoice}
              onchange={chooseLabel}
            >
              <option value="">Unlabeled</option>
              {#each contactLabels as name (name)}
                <option value={name}>{name}</option>
              {/each}
              <option value={NEW_LABEL}>New label…</option>
            </select>
          </label>
          {#if labelChoice === NEW_LABEL}
            <label>
              <span>Label name</span>
              <input
                bind:this={labelInput}
                bind:value={newLabel}
                type="text"
                maxlength="40"
                placeholder="For example, Work"
                disabled={busy}
                aria-invalid={labelError ? "true" : undefined}
                oninput={() => (labelError = "")}
                onkeydown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    createLabel();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    cancelNewLabel();
                  }
                }}
              />
            </label>
            <div class="label-actions">
              <button
                type="button"
                class="ghost"
                disabled={busy}
                onclick={cancelNewLabel}
              >
                Cancel
              </button>
              <button
                type="button"
                class="primary"
                disabled={busy || Boolean(labelCreationError(newLabel))}
                onclick={createLabel}
              >
                Create
              </button>
            </div>
            {#if labelError}
              <div class="label-error" role="alert">
                {labelError}
              </div>
            {/if}
          {/if}
          <p class="status-note">
            Labels organize contacts on this device. They never sync to your
            contacts and stay inside the encrypted app state.
          </p>
        </div>
        <div class="status-detail-field">
          <span>Pairing identifier</span>
          <code>{contact.pairingId}</code>
        </div>
        <p class="status-note">
          {contact.verified
            ? "Verified contact. Identifiers change only when this contact re-pairs."
            : "Not verified yet — verify this contact before exchanging sensitive files."}
        </p>
      </div>
    {/if}
  {:else}
    <p>
      Post a photo or a short video. Contacts can see it while you’re online,
      for up to 24 hours.
    </p>
    {#if expiresAt}
      <button
        type="button"
        class="danger-button ghost"
        aria-label="Remove current status"
        title="Remove current status"
        disabled={busy}
        onclick={remove}
      >
        Remove
      </button>
    {/if}
    {#if verifiedContacts.length}
      <form
        onsubmit={(event) => {
          event.preventDefault();
          void publish();
        }}
      >
        <label>
          Photo or video
          <input
            type="file"
            accept={supportedTypes}
            disabled={busy}
            onchange={(event) =>
              (file = event.currentTarget.files?.[0] ?? null)}
          />
          <small>Up to 1 MiB. Videos can be up to 30 seconds.</small>
        </label>
        <label>
          Share with
          <select bind:value={audience} disabled={busy}>
            <option value="all">All verified contacts</option>
            <option value="selected">Selected contacts</option>
          </select>
        </label>
        {#if audience === "selected"}
          <fieldset>
            <legend>Choose contacts</legend>
            {#each verifiedContacts as entry (entry.relationshipId)}
              <label>
                <input
                  type="checkbox"
                  value={entry.relationshipId}
                  bind:group={selected}
                  disabled={busy}
                /> <bdi>{entry.nickname}</bdi>
              </label>
            {/each}
          </fieldset>
        {/if}
        <button
          class="primary"
          aria-label={expiresAt ? "Replace status" : "Share status"}
          title={expiresAt ? "Replace status" : "Share status"}
          disabled={busy ||
            !file ||
            (audience === "selected" && !selected.length)}
        >
          {expiresAt ? "Replace" : "Share"}
        </button>
      </form>
    {:else}
      <p>Verify a contact before sharing a status.</p>
    {/if}
  {/if}
  {#if expiresAt}
    <p>Expires {new Date(expiresAt * 1000).toLocaleString()}</p>
  {/if}
  {#if busy}
    <p role="status">{contact ? "Loading status…" : "Please wait…"}</p>
  {/if}
  {#if error}
    <p role="alert">{error}</p>
  {/if}
</dialog>

<style>
  .status-dialog {
    width: min(440px, calc(100% - 24px));
    max-height: calc(100dvh - 24px);
    overflow: auto;
    padding: 18px;
    border-radius: var(--radius-xl);
    color: var(--text);
    box-shadow: var(--shadow-popover);
  }

  .status-dialog::backdrop {
    background: var(--drawer-backdrop);
  }

  .status-head {
    position: relative;
    display: grid;
    justify-items: center;
    gap: 5px;
    padding: 4px 30px 0;
    text-align: center;
  }

  .status-close {
    position: absolute;
    top: 0;
    right: 0;
  }

  .status-avatar {
    width: 56px;
    height: 56px;
    display: grid;
    place-items: center;
    border-radius: 50%;
    color: color-mix(
      in srgb,
      hsl(var(--avatar-hue, 215) 52% 62%) 62%,
      var(--text)
    );
    background: color-mix(
      in srgb,
      hsl(var(--avatar-hue, 215) 52% 62%) 18%,
      var(--surface-2)
    );
    box-shadow: inset 0 0 0 1px
      color-mix(in srgb, hsl(var(--avatar-hue, 215) 52% 62%) 30%, transparent);
    font-size: 1.05rem;
    font-weight: 700;
  }

  .status-avatar.own {
    color: color-mix(in srgb, var(--accent) 80%, var(--text));
    background: color-mix(in srgb, var(--accent) 15%, var(--surface-2));
    box-shadow: inset 0 0 0 1px
      color-mix(in srgb, var(--accent) 30%, transparent);
  }

  .trust-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 9px;
    border-radius: 999px;
    color: var(--warning);
    background: color-mix(in srgb, var(--warning) 12%, transparent);
    font-size: 0.66rem;
    font-weight: 640;
  }

  .trust-chip.verified {
    color: var(--ok-text);
    background: color-mix(in srgb, var(--ok) 12%, transparent);
  }

  .status-meta {
    margin: 0;
    font-size: 0.66rem;
  }

  .status-segments {
    display: flex;
    gap: 4px;
    margin: 12px 0 2px;
    padding: 3px;
    border: 1px solid var(--line);
    border-radius: var(--radius-lg);
    background: var(--soft);
  }

  .status-segment-tab {
    flex: 1;
    min-height: 34px;
    border-radius: calc(var(--radius-lg) - 3px);
    color: var(--muted);
    background: transparent;
    font-size: 0.76rem;
    font-weight: 650;
    cursor: pointer;
  }

  .status-segment-tab.active {
    color: var(--text);
    background: var(--surface-1);
    box-shadow: inset 0 0 0 1px
      color-mix(in srgb, var(--accent) 22%, transparent);
  }

  .status-empty {
    display: grid;
    place-items: center;
    min-height: 88px;
    margin: 10px 0 0;
    padding: 14px;
    border: 1px solid var(--line);
    border-radius: var(--radius-lg);
    background: var(--soft);
    text-align: center;
  }

  .status-detail-list {
    display: grid;
    gap: 10px;
    margin-top: 10px;
  }

  .status-management {
    display: grid;
    gap: 8px;
    padding: 10px;
    border: 1px solid var(--line);
    border-radius: calc(var(--radius-lg) - 2px);
    background: var(--soft);
    font-size: 0.78rem;
    font-weight: 650;
  }

  .status-management label {
    display: grid;
    gap: 6px;
  }

  .status-management select,
  .status-management input {
    min-height: 38px;
    padding: 6px 8px;
    border: 1px solid var(--line);
    border-radius: calc(var(--radius-lg) - 2px);
    background: var(--panel);
    font-size: 0.82rem;
    font-weight: 450;
  }

  .label-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
  }

  .label-actions button {
    min-height: 32px;
    padding: 6px 10px;
    font-size: 0.74rem;
    white-space: nowrap;
  }

  .label-error {
    margin: 0;
    color: var(--danger-text);
    font-size: 0.72rem;
  }

  .status-detail-field {
    display: grid;
    gap: 6px;
    font-size: 0.78rem;
    font-weight: 650;
  }

  .status-detail-field code {
    padding: 8px 10px;
    border: 1px solid var(--line);
    border-radius: calc(var(--radius-lg) - 2px);
    background: var(--soft);
    font-size: 0.78rem;
    font-weight: 450;
    overflow-wrap: anywhere;
  }

  .status-note {
    margin: 0;
    font-size: 0.72rem;
  }

  h2 {
    margin: 0;
    font-size: 1.22rem;
    letter-spacing: -0.025em;
    overflow-wrap: anywhere;
  }

  p,
  small {
    color: var(--muted);
    line-height: 1.45;
  }

  p {
    margin: 0;
  }

  [role="alert"] {
    color: var(--danger-text);
  }

  form,
  form > label {
    display: grid;
    gap: 8px;
  }

  form {
    gap: 10px;
    margin-top: 12px;
  }

  form > button {
    width: 100%;
    margin-top: 2px;
  }

  form > label {
    font-size: 0.78rem;
    font-weight: 650;
  }

  small {
    font-weight: 400;
  }

  fieldset {
    min-width: 0;
    display: grid;
    gap: 6px;
  }

  img,
  video {
    display: block;
    width: 100%;
    max-height: 55dvh;
    border-radius: var(--radius-lg);
    background: var(--soft);
    object-fit: contain;
  }
</style>
