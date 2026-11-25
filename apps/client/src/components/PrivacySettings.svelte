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
        Removes metadata from supported images before sending. File names,
        types, and modification times are always normalized.
      </small>
    </span>
  </label>
  <p class:privacy-warning={!removeFileMetadata} class="privacy-status">
    {removeFileMetadata
      ? "See metadata removal results in Software events. Unsupported formats require confirmation."
      : "Shared files may retain location, author, device, or editing details."}
  </p>
  <h3>Clear this conversation</h3>
  <p class="settings-help">
    Removes messages, metadata, and cached files from the app. Exported files
    stay in their save folder.
  </p>
  <div class="data-actions">
    <button
      class="icon-label"
      disabled={!hasConversation || Boolean(clearBusy) || unpairBusy}
      onclick={onclearlocal}
    >
      <Icon name="trash" />{clearBusy === "local"
        ? "Clearing data…"
        : "Clear data on this device"}
    </button>
    <small>
      Keeps the contact, identity verification, and current session.
    </small>
    <button
      class="danger-button icon-label"
      disabled={!canClearBoth || Boolean(clearBusy) || unpairBusy}
      onclick={onclearboth}
    >
      <Icon name="trash" />{clearBusy === "both"
        ? "Clearing data on both devices…"
        : "Clear data on both devices"}
    </button>
    <small>Requires the verified contact to be online.</small>
    <button
      class="danger-button ghost icon-label"
      disabled={!hasConversation || Boolean(clearBusy) || unpairBusy}
      onclick={onclearkeys}
    >
      <Icon name="unlink" />{unpairBusy
        ? "Removing contact keys…"
        : "Remove contact keys and session"}
    </button>
    <small>Removes this device’s saved connection to the contact.</small>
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
