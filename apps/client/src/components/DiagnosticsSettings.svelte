<script lang="ts">
  import type { UiLogEntry } from "../lib/uiDiagnostics";
  import Icon from "./Icon.svelte";
  import SettingsGroup from "./SettingsGroup.svelte";

  export let entries: UiLogEntry[] = [];
  export let oncopy: () => void = () => {};
  export let onclear: () => void = () => {};

  $: issueCount = entries.filter(
    (entry) => entry.level === "warning" || entry.level === "error",
  ).length;

  const levelLabels = {
    debug: "Debug",
    info: "Information",
    warning: "Warning",
    error: "Error",
  } as const;

  const areaLabel = (area: string) =>
    `${area.charAt(0).toUpperCase()}${area.slice(1)}`;
</script>

<SettingsGroup
  eyebrow="Diagnostics"
  title="Software events"
  description={entries.length
    ? `${entries.length} recent entries`
    : "No entries yet"}
  icon="terminal"
  tone="diagnostics"
  badge={issueCount ? String(issueCount) : ""}
  badgeLabel={`${issueCount} warning or error log entries`}
>
  <p class="settings-help">
    Attachment checks show the metadata types removed and the file details
    normalized, without recording their original values.
  </p>
  <p class="settings-help">
    Logs are kept in memory and exclude message text, file contents, pairing
    links, and credentials. Copied reports omit sensitive details.
  </p>
  <div class="log-list" aria-live="polite">
    {#if entries.length === 0}
      <div class="sidebar-empty">
        <strong>No entries yet</strong>
        <span>
          Connection, attachment, and software events will appear here.
        </span>
      </div>
    {/if}
    {#each entries.slice(0, 60) as entry (entry.id)}
      <article class={`log-entry log-${entry.level}`}>
        <header>
          <strong>{entry.message}</strong>
          <time datetime={entry.timestamp} title={entry.timestamp}>
            {new Date(entry.timestamp).toLocaleString([], {
              month: "short",
              day: "numeric",
              hour: "numeric",
              minute: "2-digit",
            })}
          </time>
        </header>
        <span>{areaLabel(entry.area)} · {levelLabels[entry.level]}</span>
        {#if entry.detail}<p><b>Details:</b> {entry.detail}</p>{/if}
      </article>
    {/each}
  </div>
  <div class="settings-actions">
    <button class="icon-label" onclick={oncopy}>
      <Icon name="copy" />Copy logs
    </button>
    <button
      class="ghost icon-label"
      disabled={!entries.length}
      onclick={onclear}
    >
      <Icon name="trash" />Clear
    </button>
  </div>
</SettingsGroup>

<style>
  .log-list {
    max-height: 260px;
    padding: 0;
    overflow: auto;
  }

  .log-entry b {
    color: var(--text);
    font-family: inherit;
  }
</style>
