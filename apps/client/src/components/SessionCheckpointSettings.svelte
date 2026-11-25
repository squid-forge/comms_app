<script lang="ts">
  import { api } from "../lib/api";
  import type {
    ArchivedHistory,
    CheckpointStatus,
    HistorySelection,
  } from "../lib/checkpoint";
  import SettingsGroup from "./SettingsGroup.svelte";

  export let android = false;
  export let onendsession: (() => Promise<void>) | undefined = undefined;
  export let endingSession = false;

  let open = false;
  let requested = false;
  let status: CheckpointStatus | undefined;
  let history: HistorySelection = "none";
  let viewed: ArchivedHistory | undefined;
  let selectedContact = 0;
  let busy = false;
  let notice = "";

  $: if (open && !requested) void refresh();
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
    requested = true;
    await perform(async () => {
      status = await api.checkpointStatus();
    });
  }

  async function save() {
    if (!status?.available) return;
    const expectedRevision = status.replacementRevision;
    await perform(async () => {
      status = await api.saveCheckpoint(history, {
        expectedRevision,
      });
      viewed = undefined;
      selectedContact = 0;
      notice = "Session saved.";
    });
  }

  async function showHistory(before?: number) {
    const checkpoint = status?.checkpoint;
    if (!checkpoint) return;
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
  eyebrow="Session"
  title="Saved session"
  description="Encrypted checkpoints and session controls"
  icon="lock"
  tone="privacy"
>
  {#if open}
    {#if status?.available}
      <p class="settings-help">
        Save your identity and choose which chat history to keep. Restored
        contacts need to pair again.
      </p>
      <label>
        History to include
        <select bind:value={history} disabled={busy}>
          <option value="none">Identity and contact list only</option>
          <option value="active">Current conversation</option>
          <option value="all">All verified conversations</option>
        </select>
      </label>
      <button disabled={busy} onclick={save}>
        {status.replacementRevision ? "Replace saved session" : "Save session"}
      </button>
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
        {#if status.checkpoint.contacts.length}
          <label>
            Saved contact
            <select
              bind:value={selectedContact}
              disabled={busy}
              onchange={() => (viewed = undefined)}
            >
              {#each status.checkpoint.contacts as contact, index (index)}
                <option value={index}>
                  {contact.nickname} ({contact.messageCount})
                </option>
              {/each}
            </select>
          </label>
          <button disabled={busy} onclick={() => showHistory()}>
            View saved history
          </button>
        {/if}
        {#if viewed}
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
              disabled={busy}
              onclick={() => showHistory(viewed?.nextBefore ?? undefined)}
            >
              Older messages
            </button>
          {/if}
        {/if}
      {/if}
    {:else if status}
      <p class="settings-help">
        Checkpoints are available in temporary sessions.
      </p>
    {:else if !busy}
      <button onclick={refresh}>Try again</button>
    {/if}
    {#if onendsession}
      <button
        class="danger-button"
        disabled={busy || endingSession}
        onclick={onendsession}
      >
        End session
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
  select {
    max-width: 100%;
    margin: 4px 0 8px;
  }
  ol {
    max-height: 18rem;
    overflow: auto;
    overflow-wrap: anywhere;
    padding-inline-start: 1.3rem;
  }
  li + li {
    margin-top: 0.75rem;
  }
  li p {
    white-space: pre-wrap;
    margin: 0;
  }
</style>
