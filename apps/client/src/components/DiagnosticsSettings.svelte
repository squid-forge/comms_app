<script lang="ts">
  import type { UiLogEntry } from "../lib/uiDiagnostics";
  import {
    emptyInfrastructureMetrics,
    type InfrastructureMetricsView,
  } from "../lib/infrastructureMetrics";
  import ConnectionMetricsSettings from "./ConnectionMetricsSettings.svelte";
  import Icon from "./Icon.svelte";
  import SettingsGroup from "./SettingsGroup.svelte";

  export let entries: UiLogEntry[] = [];
  export let metrics: InfrastructureMetricsView = emptyInfrastructureMetrics();
  export let oncopy: (entries: UiLogEntry[]) => void = () => {};
  export let onclear: () => void = () => {};

  const tabs = ["events", "warnings", "errors"] as const;
  type LogTab = (typeof tabs)[number];
  let logTab: LogTab = "events";
  let tabList: HTMLDivElement;

  function navigateTabs(event: KeyboardEvent, tab: LogTab) {
    const index = tabs.indexOf(tab);
    let next: number;
    switch (event.key) {
      case "ArrowLeft":
        next = (index + tabs.length - 1) % tabs.length;
        break;
      case "ArrowRight":
        next = (index + 1) % tabs.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = tabs.length - 1;
        break;
      default:
        return;
    }
    const target = tabs[next];
    if (!target) return;
    event.preventDefault();
    logTab = target;
    tabList.querySelector<HTMLButtonElement>(`#log-tab-${target}`)?.focus();
  }

  $: eventEntries = entries.filter(
    (entry) => entry.level === "debug" || entry.level === "info",
  );
  $: warningEntries = entries.filter((entry) => entry.level === "warning");
  $: errorEntries = entries.filter((entry) => entry.level === "error");
  $: tabEntries =
    logTab === "warnings"
      ? warningEntries
      : logTab === "errors"
        ? errorEntries
        : eventEntries;
  $: tabCounts = {
    events: eventEntries.length,
    warnings: warningEntries.length,
    errors: errorEntries.length,
  };
  $: issueCount = warningEntries.length + errorEntries.length;

  const tabLabels: Record<LogTab, string> = {
    events: "Events",
    warnings: "Warnings",
    errors: "Errors",
  };
  const tabEmptyCopy: Record<LogTab, { title: string; detail: string }> = {
    events: {
      title: "No events yet",
      detail: "Connection, attachment, and software events will appear here.",
    },
    warnings: {
      title: "No warnings",
      detail: "Throttle, congestion, and other warnings will appear here.",
    },
    errors: {
      title: "No errors",
      detail: "Failures captured from the interface will appear here.",
    },
  };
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
  title="Diagnostics"
  description={entries.length
    ? `${entries.length} recent entries`
    : "No entries yet"}
  icon="terminal"
  tone="diagnostics"
  badge={issueCount ? String(issueCount) : ""}
  badgeLabel={`${issueCount} warning or error log entries`}
>
  <p class="eyebrow">Connection</p>
  <ConnectionMetricsSettings {metrics} />
  <p class="eyebrow">Event log</p>
  <p class="settings-help">
    Attachment checks record which metadata types were removed, never their
    values. Logs stay in memory and exclude message text, file contents, pairing
    links, and credentials.
  </p>
  <div
    class="log-tabs"
    role="tablist"
    aria-label="Log categories"
    bind:this={tabList}
  >
    {#each tabs as key (key)}
      <button
        type="button"
        role="tab"
        id={`log-tab-${key}`}
        class={`log-tab tab-${key}`}
        class:active={logTab === key}
        aria-selected={logTab === key}
        tabindex={logTab === key ? 0 : -1}
        aria-controls="log-tabpanel"
        onclick={() => (logTab = key)}
        onkeydown={(event) => navigateTabs(event, key)}
      >
        {tabLabels[key]}
        <span class="log-tab-count">{tabCounts[key]}</span>
      </button>
    {/each}
  </div>
  <div
    class="log-list"
    id="log-tabpanel"
    role="tabpanel"
    aria-labelledby={`log-tab-${logTab}`}
    aria-live="polite"
  >
    {#if tabEntries.length === 0}
      <div class="sidebar-empty">
        <strong>{tabEmptyCopy[logTab].title}</strong>
        <span>{tabEmptyCopy[logTab].detail}</span>
      </div>
    {/if}
    {#each tabEntries.slice(0, 60) as entry (entry.id)}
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
    <button
      class="icon-label"
      title={`Copy the ${tabLabels[logTab].toLowerCase()} shown in this tab`}
      onclick={() => oncopy(tabEntries)}
    >
      <Icon name="copy" />Copy logs
    </button>
    <button
      class="ghost icon-label"
      disabled={!entries.length}
      onclick={onclear}
    >
      <Icon name="trash" />Clear all logs
    </button>
  </div>
</SettingsGroup>

<style>
  .log-tabs {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 4px;
    margin-bottom: 6px;
  }

  .log-tabs button {
    min-height: 32px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    padding: 4px 6px;
    font-size: 0.68rem;
    font-weight: 650;
  }

  /* Tabs are color-coded by severity: events, warnings, errors. */
  .log-tabs button.tab-events {
    color: var(--accent);
  }

  .log-tabs button.tab-warnings {
    color: var(--warning);
  }

  .log-tabs button.tab-errors {
    color: var(--danger-text);
  }

  .log-tabs button.active.tab-events {
    border-color: color-mix(in srgb, var(--accent) 48%, var(--line));
    background: color-mix(in srgb, var(--accent) 12%, var(--soft));
  }

  .log-tabs button.active.tab-warnings {
    border-color: color-mix(in srgb, var(--warning) 48%, var(--line));
    background: color-mix(in srgb, var(--warning) 12%, var(--soft));
  }

  .log-tabs button.active.tab-errors {
    border-color: color-mix(in srgb, var(--danger) 48%, var(--line));
    background: color-mix(in srgb, var(--danger) 12%, var(--soft));
  }

  .log-tab-count {
    min-width: 18px;
    padding: 1px 5px;
    border-radius: 999px;
    color: var(--muted);
    background: color-mix(in srgb, var(--muted) 14%, transparent);
    font-size: 0.62rem;
    font-variant-numeric: tabular-nums;
  }

  .tab-events .log-tab-count {
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 16%, transparent);
  }

  .tab-warnings .log-tab-count {
    color: var(--warning);
    background: color-mix(in srgb, var(--warning) 16%, transparent);
  }

  .tab-errors .log-tab-count {
    color: var(--danger-text);
    background: color-mix(in srgb, var(--danger) 16%, transparent);
  }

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
