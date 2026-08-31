<script lang="ts">
  import Icon from "./Icon.svelte";
  import SettingsGroup from "./SettingsGroup.svelte";

  export let removeFileMetadata = true;
  export let hasConversation = false;
  export let canClearBoth = false;
  export let clearBusy: "" | "local" | "both" = "";
  export let unpairBusy = false;
  export let onprivacychange: () => void = () => {};
  export let onclearlocal: () => void | Promise<unknown> = () => {};
  export let onclearboth: () => void | Promise<unknown> = () => {};
  export let onclearkeys: () => void | Promise<unknown> = () => {};
</script>

<SettingsGroup
  eyebrow="Privacy"
  title="Data and conversation"
  description={removeFileMetadata
    ? "Metadata cleaning is on"
    : "Metadata cleaning is off"}
  icon="shield"
  tone="privacy"
>
  <label class="privacy-option">
    <input
      type="checkbox"
      bind:checked={removeFileMetadata}
      onchange={onprivacychange}
    />
    <span>
      <strong>Remove metadata before sharing files</strong>
      <small>
        Supported images are cleaned before sending. Names, MIME types, and
        local timestamps are still normalized.
      </small>
    </span>
  </label>
  <p class:privacy-warning={!removeFileMetadata} class="privacy-status">
    {removeFileMetadata
      ? "Cleaning results appear in redacted diagnostics. Unsupported formats require confirmation."
      : "Shared files may retain location, author, device, or editing details."}
  </p>
  <h3>Clear this conversation</h3>
  <p class="settings-help">
    Removes app-owned messages, metadata, and cached files. Exported files stay
    in their chosen folder.
  </p>
  <div class="data-actions">
    <button
      class="icon-label"
      disabled={!hasConversation || Boolean(clearBusy) || unpairBusy}
      onclick={onclearlocal}
    >
      <Icon name="trash" />{clearBusy === "local"
        ? "Clearing local cache…"
        : "Clear local cache"}
    </button>
    <small>Keeps the contact, verification, and current session.</small>
    <button
      class="danger-button icon-label"
      disabled={!canClearBoth || Boolean(clearBusy) || unpairBusy}
      onclick={onclearboth}
    >
      <Icon name="trash" />{clearBusy === "both"
        ? "Clearing both devices…"
        : "Clear data on both devices"}
    </button>
    <small>Requires the verified contact to be online.</small>
    <button
      class="danger-button ghost icon-label"
      disabled={!hasConversation || Boolean(clearBusy) || unpairBusy}
      onclick={onclearkeys}
    >
      <Icon name="unlink" />{unpairBusy
        ? "Clearing peer session…"
        : "Clear peer keys and session"}
    </button>
    <small>Revokes this device's retained relationship with the contact.</small>
  </div>
</SettingsGroup>

<style>
  .privacy-option {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: start;
    gap: 10px;
    padding: 11px;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: color-mix(in srgb, var(--raised) 70%, transparent);
  }

  .privacy-option input {
    margin-top: 2px;
    accent-color: var(--accent);
  }

  .privacy-option strong,
  .privacy-option small {
    display: block;
  }

  .privacy-option strong {
    font-size: 0.77rem;
  }

  .privacy-option small,
  .privacy-status {
    color: var(--muted);
    font-size: 0.7rem;
    line-height: 1.45;
  }

  .privacy-option small {
    margin-top: 4px;
  }

  .privacy-status {
    margin: 8px 2px 16px;
  }

  .privacy-warning {
    color: var(--danger-text);
  }
</style>
