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

  $: chart = bandwidthChart(metrics.history.slice(-24), 64, 20);
  $: statusLabel = `${metrics.healthLabel}. Upload ${formatBitrate(metrics.uploadBps)}. Download ${formatBitrate(metrics.downloadBps)}. Peer round trip ${formatMetricDuration(metrics.peerRttMs)}.`;
</script>

<div
  class="connection-indicator health-{metrics.health}"
  role="status"
  aria-label={statusLabel}
  title={`${statusLabel} Bottleneck: ${metrics.bottleneck}`}
>
  <span class="connection-icon" aria-hidden="true"
    ><Icon name="activity" size={15} /></span
  >
  <svg
    class="connection-sparkline"
    viewBox="0 0 64 20"
    role="img"
    aria-label="Recent upload and download bandwidth"
  >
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
</div>

<style>
  .connection-indicator {
    min-width: 0;
    flex: 0 1 auto;
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 6px 8px;
    border: 1px solid color-mix(in srgb, var(--line) 72%, transparent);
    border-radius: 11px;
    color: var(--muted);
    background: color-mix(in srgb, var(--raised) 68%, transparent);
  }

  .connection-icon {
    display: grid;
    color: var(--ok-text);
  }

  .health-fair .connection-icon,
  .health-idle .connection-icon {
    color: var(--warning);
  }

  .health-poor .connection-icon,
  .health-offline .connection-icon {
    color: var(--error);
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

  @media (max-width: 700px) {
    .connection-indicator {
      grid-column: 1 / -1;
      justify-self: stretch;
      justify-content: center;
      order: 3;
    }

    .metric-copy {
      display: grid;
    }
  }
</style>
