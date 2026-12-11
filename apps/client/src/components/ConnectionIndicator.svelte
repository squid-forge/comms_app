<script lang="ts">
  import {
    bandwidthChart,
    emptyInfrastructureMetrics,
    formatBitrate,
    formatMetricDuration,
    type InfrastructureMetricsView,
  } from "../lib/infrastructureMetrics";
  import Icon from "./Icon.svelte";

  export let metrics: InfrastructureMetricsView = emptyInfrastructureMetrics();
  /** Hides the indicator; the header offers a way to show it again. */
  export let onhide: (() => void) | null = null;

  $: chart = bandwidthChart(metrics.history.slice(-24), 64, 20);
  $: showMetrics = metrics.health !== "idle" && metrics.health !== "offline";
  $: statusLabel = showMetrics
    ? `${metrics.healthLabel}. Upload ${formatBitrate(metrics.uploadBps)}. Download ${formatBitrate(metrics.downloadBps)}. Contact response time ${formatMetricDuration(metrics.peerRttMs)}.`
    : metrics.healthLabel;
</script>

<div
  class="connection-indicator health-{metrics.health}"
  role="img"
  aria-label={statusLabel}
  title={`${statusLabel} Bottleneck: ${metrics.bottleneck}`}
>
  <span class="connection-icon" aria-hidden="true">
    <Icon name="activity" size={15} />
  </span>
  {#if showMetrics}
    <svg class="connection-sparkline" viewBox="0 0 64 20" aria-hidden="true">
      <path d="M0 18.5H64" class="sparkline-baseline" />
      {#if chart.download}
        <polyline points={chart.download} class="sparkline-download" />
        <polyline points={chart.upload} class="sparkline-upload" />
      {/if}
    </svg>
    <span class="metric-copy">
      <b>↑ {formatBitrate(metrics.uploadBps)}</b>
      <b>↓ {formatBitrate(metrics.downloadBps)}</b>
      <small>{formatMetricDuration(metrics.peerRttMs)}</small>
    </span>
  {:else}
    <span class="connection-status">{metrics.healthLabel}</span>
  {/if}
  {#if onhide}
    <button
      class="connection-hide"
      aria-label="Hide connection speed"
      title="Hide connection speed"
      onclick={onhide}
    >
      <Icon name="close" size={12} />
    </button>
  {/if}
</div>

<style>
  .connection-indicator {
    min-width: 0;
    flex: 0 1 auto;
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 6px 8px;
    border: 0;
    border-radius: 11px;
    color: var(--muted);
    background: color-mix(in srgb, var(--raised) 44%, transparent);
  }

  .connection-icon {
    display: grid;
    color: var(--ok-text);
  }

  .connection-status {
    overflow: hidden;
    font-size: 0.72rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .health-fair .connection-icon,
  .health-idle .connection-icon {
    color: var(--warning);
  }

  .health-poor .connection-icon,
  .health-offline .connection-icon {
    color: var(--danger);
  }

  .connection-sparkline {
    width: 64px;
    height: 20px;
    overflow: visible;
  }

  .connection-sparkline :global(path),
  .connection-sparkline :global(polyline) {
    fill: none;
    vector-effect: non-scaling-stroke;
  }

  .sparkline-baseline {
    stroke: color-mix(in srgb, var(--line) 72%, transparent);
  }

  .sparkline-upload {
    stroke: var(--accent);
    stroke-width: 1.5;
  }

  .sparkline-download {
    stroke: var(--ok);
    stroke-width: 1.5;
  }

  .metric-copy {
    min-width: 104px;
    display: grid;
    grid-template-columns: repeat(2, max-content);
    gap: 1px 7px;
    font-size: 0.63rem;
    line-height: 1.15;
  }

  .metric-copy b {
    color: var(--text);
    font-weight: 720;
  }

  .metric-copy small {
    grid-column: 1 / -1;
    color: var(--muted);
    font-size: 0.6rem;
  }

  .connection-hide {
    width: 20px;
    min-height: 20px;
    flex: 0 0 auto;
    display: grid;
    place-items: center;
    padding: 0;
    border: 0;
    border-radius: 6px;
    color: var(--muted);
    background: transparent;
    opacity: 0.7;
  }

  .connection-hide:hover:not(:disabled) {
    color: var(--text);
    background: var(--surface-hover);
    opacity: 1;
  }

  @media (pointer: coarse) {
    .connection-hide {
      width: 32px;
      min-height: 32px;
    }
  }

  @media (max-width: 1040px) {
    .metric-copy {
      display: none;
    }
  }

  @media (max-width: 820px) {
    .connection-sparkline {
      width: 50px;
    }
  }

  /* Phones keep the connection speed visible in one compact line. */
  @media (max-width: 760px) {
    .connection-indicator {
      gap: 5px;
      padding: 4px 6px;
    }

    .connection-sparkline,
    .connection-status {
      display: none;
    }

    .metric-copy {
      min-width: 0;
      display: flex;
      align-items: center;
      gap: 5px;
      font-size: 0.58rem;
      white-space: nowrap;
    }

    .metric-copy small {
      display: none;
    }
  }
</style>
