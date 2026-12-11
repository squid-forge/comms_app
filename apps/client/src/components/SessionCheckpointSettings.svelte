<script lang="ts">
  import { api } from "../lib/api";
  import type {
    ArchivedHistory,
    CheckpointStatus,
    HistorySelection,
  } from "../lib/checkpoint";
  import type { PlatformInfo } from "../lib/types";
  import Icon from "./Icon.svelte";
  import ServiceSettings from "./ServiceSettings.svelte";
  import SettingsGroup from "./SettingsGroup.svelte";

  export let android = false;
  export let onendsession: (() => Promise<void>) | undefined = undefined;
  export let endingSession = false;
  export let storageLabel = "";
  export let platform: PlatformInfo | null = null;
  export let storageBusy = "";
  export let onchoosedirectory: () => void | Promise<unknown> = () => {};
  export let oncleardirectory: () => void | Promise<unknown> = () => {};

  let open = false;
  let status: CheckpointStatus | undefined;
  let history: HistorySelection = "none";
  let viewed: ArchivedHistory | undefined;
  let selectedContact = 0;
  let busy = false;
  let notice = "";
  let passphrase = "";
  let passphraseConfirm = "";
  let passphraseError = "";
  let revealPassphrase = false;
  let allowProtectionRemoval = false;
  $: historyAvailable = Boolean(
    status?.checkpoint &&
    (status.historyAvailable ?? !status.checkpoint.passphraseProtected),
  );
  $: historyContacts =
    status?.checkpoint?.contacts
      .map((contact, index) => ({ ...contact, index }))
      .filter((contact) => contact.messageCount > 0) ?? [];
  $: replacingProtected = Boolean(
    status?.replacementPassphraseProtected ||
    status?.checkpoint?.passphraseProtected,
  );

  $: if (!open) viewed = undefined;

  async function perform(action: () => Promise<void>) {
    busy = true;
    notice = "";
    try {
      await action();
    } catch (error) {
      notice =
        error instanceof Error
          ? error.message
          : "The saved session could not be opened.";
    } finally {
      busy = false;
    }
  }

  async function refresh() {
    await perform(async () => {
      applyStatus(await api.checkpointStatus());
    });
  }

  function applyStatus(next: CheckpointStatus) {
    if (status?.replacementRevision !== next.replacementRevision) {
      allowProtectionRemoval = false;
    }
    if (status?.checkpoint?.revision !== next.checkpoint?.revision) {
      const first = next.checkpoint?.contacts.findIndex(
        (contact) => contact.messageCount > 0,
      );
      selectedContact = Math.max(0, first ?? 0);
      viewed = undefined;
    }
    status = next;
  }

  async function save() {
    if (!status?.available) return;
    const trimmed = passphrase.trim();
    if (trimmed && trimmed.length < 8) {
      passphraseError =
        "Use at least 8 characters, or leave the passphrase empty.";
      return;
    }
    if (trimmed && trimmed !== passphraseConfirm.trim()) {
      passphraseError = "The passphrases do not match.";
      return;
    }
    if (replacingProtected && !trimmed && !allowProtectionRemoval) {
      passphraseError = "Enter a passphrase or confirm removing protection.";
      return;
    }
    const expectedRevision = status.replacementRevision;
    await perform(async () => {
      applyStatus(
        await api.saveCheckpoint(history, {
          expectedRevision,
          ...(trimmed ? { passphrase: trimmed } : {}),
          ...(replacingProtected && !trimmed && allowProtectionRemoval
            ? { allowProtectionRemoval: true }
            : {}),
        }),
      );
      passphrase = "";
      passphraseConfirm = "";
      passphraseError = "";
      allowProtectionRemoval = false;
      notice = "Session saved.";
    });
  }

  async function showHistory(before?: number) {
    const checkpoint = status?.checkpoint;
    if (
      !checkpoint ||
      !historyAvailable ||
      !checkpoint.contacts[selectedContact]?.messageCount
    )
      return;
    await perform(async () => {
      const page = await api.checkpointHistory(
        checkpoint.revision,
        selectedContact,
        before,
      );
      if (open) viewed = page;
    });
  }
</script>

<SettingsGroup
  bind:open
  onopenchange={(expanded) => {
    if (expanded && !busy) void refresh();
  }}
  title="Saved session"
  description="Save, end, or store this session"
  icon="save"
  tone="session"
>
  {#if open}
    {#if status?.available}
      <p class="settings-help">
        Save your identity and choose which chat history to keep. Restored
        contacts need to pair again. A passphrase adds a second lock — once set,
        the saved session cannot be opened without it, even on this device.
      </p>
      <label>
        History to include
        <select bind:value={history} disabled={busy}>
          <option value="none">Identity and contact list only</option>
          <option value="active">Current conversation</option>
          <option value="all">All verified conversations</option>
        </select>
      </label>
      <div class="passphrase-field">
        <label for="session-passphrase">Passphrase (optional)</label>
        <span class="passphrase-row">
          <input
            id="session-passphrase"
            type={revealPassphrase ? "text" : "password"}
            autocomplete="new-password"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            maxlength="256"
            placeholder="Empty keeps device-only protection"
            disabled={busy}
            bind:value={passphrase}
            oninput={() => (passphraseError = "")}
          />
          <button
            type="button"
            class="ghost passphrase-reveal"
            aria-label={revealPassphrase
              ? "Hide passphrase"
              : "Show passphrase"}
            title={revealPassphrase ? "Hide passphrase" : "Show passphrase"}
            disabled={busy}
            onclick={() => (revealPassphrase = !revealPassphrase)}
          >
            {revealPassphrase ? "Hide" : "Show"}
          </button>
        </span>
      </div>
      {#if passphrase}
        <div class="passphrase-field">
          <label for="session-passphrase-confirm">Repeat the passphrase</label>
          <span class="passphrase-row">
            <input
              id="session-passphrase-confirm"
              type={revealPassphrase ? "text" : "password"}
              autocomplete="new-password"
              autocapitalize="off"
              autocorrect="off"
              spellcheck="false"
              maxlength="256"
              disabled={busy}
              bind:value={passphraseConfirm}
              oninput={() => (passphraseError = "")}
            />
          </span>
        </div>
      {/if}
      {#if replacingProtected && !passphrase.trim()}
        <label class="settings-check">
          <input
            type="checkbox"
            bind:checked={allowProtectionRemoval}
            disabled={busy}
          />
          Remove passphrase protection from the replacement
        </label>
      {/if}
      {#if passphraseError}
        <div class="passphrase-error" role="alert">
          {passphraseError}
        </div>
      {/if}
      <div class="session-actions">
        <button
          class="primary icon-label"
          aria-label={status.replacementRevision
            ? "Replace saved session"
            : "Save session"}
          title={status.replacementRevision
            ? "Replace saved session"
            : "Save session"}
          disabled={busy}
          onclick={save}
        >
          <Icon name="save" />{status.replacementRevision ? "Replace" : "Save"}
        </button>
      </div>
      {#if status.replacementRevision && !status.checkpoint}
        <p class="settings-help">
          Restore the saved session at startup to view its history. Replacing it
          saves the current session in its place.
        </p>
      {/if}
      {#if status.checkpoint}
        <p class="settings-help">
          Saved <time datetime={status.checkpoint.savedAt}>
            {new Date(status.checkpoint.savedAt).toLocaleString()}
          </time>.
          {#if android}
            Choose <strong>Restore saved session</strong> at startup to reuse the
            saved identity.
          {:else}
            Launch with <code>--restore-session</code> to reuse the saved identity.
          {/if}
        </p>
        {#if !historyContacts.length}
          <p class="settings-help">No messages in this saved session.</p>
        {:else if !historyAvailable}
          <p class="settings-help">
            Restore this saved session with its passphrase to view saved
            messages.
          </p>
        {:else}
          <label>
            Saved contact
            <select
              bind:value={selectedContact}
              disabled={busy}
              onchange={() => (viewed = undefined)}
            >
              {#each historyContacts as contact (contact.index)}
                <option value={contact.index}>
                  {contact.nickname} ({contact.messageCount})
                </option>
              {/each}
            </select>
          </label>
          <button
            class="icon-label"
            aria-label="View saved history"
            title="View saved history"
            disabled={busy}
            onclick={() => showHistory()}
          >
            <Icon name="message" />History
          </button>
        {/if}
        {#if viewed && historyAvailable}
          {#if viewed.messages.length}
            <ol>
              {#each viewed.messages as entry (entry)}
                <li>
                  <small><bdi>{entry.author}</bdi> · {entry.timestamp}</small>
                  <p><bdi>{entry.text}</bdi></p>
                </li>
              {/each}
            </ol>
          {:else}
            <p class="settings-help">
              No messages were saved for this contact.
            </p>
          {/if}
          {#if viewed.nextBefore !== null}
            <button
              class="icon-label"
              aria-label="Older messages"
              title="Older messages"
              disabled={busy}
              onclick={() => showHistory(viewed?.nextBefore ?? undefined)}
            >
              <Icon name="chevron-down" />Older
            </button>
          {/if}
        {/if}
      {/if}
    {:else if status}
      <p class="settings-help">
        Checkpoints are available in temporary sessions.
      </p>
    {:else if !busy}
      <button aria-label="Try again" title="Try again" onclick={refresh}>
        Retry
      </button>
    {/if}
  {/if}
  <p class="eyebrow">Storage and service</p>
  <ServiceSettings
    {storageLabel}
    {platform}
    busy={storageBusy}
    onchoose={onchoosedirectory}
    onclear={oncleardirectory}
  />
  {#if open}
    {#if onendsession}
      <button
        class="danger-button icon-label"
        aria-label="End session"
        title="End session"
        disabled={busy || endingSession}
        onclick={onendsession}
      >
        <Icon name="close" />End
      </button>
    {/if}
    <p class="settings-help" role="status">{busy ? "Working…" : notice}</p>
  {/if}
</SettingsGroup>

<style>
  label,
  select {
    display: block;
  }

  label {
    color: var(--muted);
    font-size: 0.72rem;
    font-weight: 620;
  }

  select,
  input {
    width: 100%;
    max-width: 100%;
    height: 32px;
    margin: 3px 0 6px;
    padding: 4px 8px;
    background: var(--soft);
    font-size: 0.74rem;
  }

  .passphrase-error {
    margin: 0;
    color: var(--danger-text);
    font-size: 0.72rem;
  }

  label.settings-check {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  button {
    min-height: 32px;
    margin-top: 4px;
    padding: 6px 10px;
    font-size: 0.74rem;
    white-space: nowrap;
  }

  .session-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin: 2px 0 6px;
  }

  .session-actions button {
    margin-top: 0;
  }

  ol {
    max-height: 18rem;
    overflow: auto;
    overflow-wrap: anywhere;
    padding-inline-start: 1.3rem;
    font-size: 0.78rem;
  }

  li + li {
    margin-top: 0.5rem;
  }

  li small {
    color: var(--muted);
    font-size: 0.66rem;
  }

  li p {
    white-space: pre-wrap;
    margin: 0;
    font-size: 0.78rem;
  }

  @media (pointer: coarse) {
    button,
    select {
      min-height: 44px;
    }
  }
  .passphrase-field {
    display: grid;
    gap: 4px;
  }

  .passphrase-row {
    display: flex;
    gap: 6px;
    align-items: center;
  }

  .passphrase-row input {
    flex: 1 1 auto;
    min-width: 0;
  }

  .passphrase-reveal {
    flex: 0 0 auto;
  }
</style>
