<script lang="ts">
  import {
    bandwidthChart,
    emptyInfrastructureMetrics,
    formatBitrate,
    formatMetricDuration,
    type InfrastructureMetricsView,
  } from "../lib/infrastructureMetrics";
  import SettingsGroup from "./SettingsGroup.svelte";

  export let metrics: InfrastructureMetricsView = emptyInfrastructureMetrics();

  $: chart = bandwidthChart(metrics.history, 280, 74);
  $: queuePercent = metrics.mediaQueueCapacity
    ? Math.min(
        100,
        Math.round(
          (metrics.mediaQueueDepth / metrics.mediaQueueCapacity) * 100,
        ),
      )
    : 0;
  $: compression = metrics.compressionRatio
    ? `${metrics.compressionRatio.toFixed(metrics.compressionRatio < 10 ? 1 : 0)}×`
    : "—";
  $: pressure = `${Math.round(metrics.compressionPressure * 100)}%`;
</script>

<SettingsGroup
  eyebrow="Infrastructure"
  title="Connection performance"
  description={metrics.healthLabel}
  icon="activity"
  tone="infrastructure"
>
  <div class="metrics-health health-{metrics.health}" role="status">
    <span aria-hidden="true"></span>
    <div>
      <strong>{metrics.healthLabel}</strong>
      <small>Slowest component: {metrics.bottleneck}</small>
      <small>Traffic between this device and your contact</small>
    </div>
  </div>

  <div class="bandwidth-chart">
    <header>
      <div>
        <strong>Measured bandwidth</strong>
        <small>Last {metrics.history.length || 0} seconds</small>
        <small>Message and file traffic, not total network speed</small>
      </div>
      <span>Peak {formatBitrate(chart.peakBps)}</span>
    </header>
    <svg
      viewBox="0 0 280 74"
      preserveAspectRatio="none"
      role="img"
      aria-label="Upload and download traffic over the last minute"
    >
      <path d="M0 72H280M0 37H280M0 2H280" class="chart-grid" />
      {#if chart.download}
        <polyline points={chart.download} class="chart-download" />
        <polyline points={chart.upload} class="chart-upload" />
      {/if}
    </svg>
    <footer>
      <span class="legend-upload"
        >↑ Upload {formatBitrate(metrics.uploadBps)}</span
      >
      <span class="legend-download"
        >↓ Download {formatBitrate(metrics.downloadBps)}</span
      >
    </footer>
  </div>

  <dl class="metrics-grid">
    <div>
      <dt>Contact response time</dt>
      <dd>{formatMetricDuration(metrics.peerRttMs)}</dd>
      <small>Encrypted delivery and confirmation</small>
    </div>
    <div>
      <dt>Local service</dt>
      <dd>{formatMetricDuration(metrics.localRttMs)}</dd>
      <small>App service response time</small>
    </div>
    <div>
      <dt>UI delay</dt>
      <dd>{formatMetricDuration(metrics.eventLoopLagMs)}</dd>
      <small>Delay updating the interface</small>
    </div>
    <div>
      <dt>Encoding time</dt>
      <dd>{formatMetricDuration(metrics.encoderMs)}</dd>
      <small>Time preparing screen frames</small>
    </div>
    <div>
      <dt>Last encoder target</dt>
      <dd>{formatBitrate(metrics.targetVideoBps)}</dd>
      <small>Target video bitrate</small>
    </div>
    <div>
      <dt>Compression pressure</dt>
      <dd>{pressure}</dd>
      <small>Bitrate reduction from congestion</small>
    </div>
    <div>
      <dt>Compression ratio</dt>
      <dd>{compression}</dd>
      <small>Original frame size ÷ encoded size</small>
    </div>
    <div>
      <dt>Media queue</dt>
      <dd>{metrics.mediaQueueDepth}/{metrics.mediaQueueCapacity || "—"}</dd>
      <small>{queuePercent}% of send capacity</small>
    </div>
    <div>
      <dt>Dropped work</dt>
      <dd>{metrics.droppedMediaItems}</dd>
      <small>Frames or chunks replaced before sending</small>
    </div>
    <div>
      <dt>Delivery failures</dt>
      <dd>{metrics.failedPeerRequests}</dd>
      <small>Delivery requests rejected or timed out</small>
    </div>
  </dl>

  <p class="settings-help">
    History stays in memory for up to 60 seconds. Measurements contain timing
    and byte counts. They stay on this device unless you copy the logs.
  </p>
</SettingsGroup>

<style>
  .metrics-health {
    display: flex;
    align-items: center;
    gap: 9px;
    margin-bottom: 10px;
    padding: 9px 10px;
    border: 1px solid color-mix(in srgb, var(--ok) 28%, var(--line));
    border-radius: 10px;
    background: color-mix(in srgb, var(--ok) 6%, var(--soft));
  }

  .metrics-health > span {
    width: 9px;
    height: 9px;
    flex: 0 0 auto;
    border-radius: 50%;
    background: var(--ok);
    box-shadow: 0 0 0 4px color-mix(in srgb, var(--ok) 12%, transparent);
  }

  .metrics-health.health-fair,
  .metrics-health.health-idle {
    border-color: color-mix(in srgb, var(--warning) 28%, var(--line));
  }

  .metrics-health.health-fair > span,
  .metrics-health.health-idle > span {
    background: var(--warning);
  }

  .metrics-health.health-poor,
  .metrics-health.health-offline {
    border-color: color-mix(in srgb, var(--danger) 30%, var(--line));
  }

  .metrics-health.health-poor > span,
  .metrics-health.health-offline > span {
    background: var(--danger);
  }

  .metrics-health strong,
  .metrics-health small {
    display: block;
  }

  .metrics-health strong {
    font-size: 0.76rem;
  }

  .metrics-health small {
    margin-top: 2px;
    color: var(--muted);
    font-size: 0.66rem;
  }

  .bandwidth-chart {
    padding: 10px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--soft);
  }

  .bandwidth-chart header,
  .bandwidth-chart footer {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    color: var(--muted);
    font-size: 0.65rem;
  }

  .bandwidth-chart header strong,
  .bandwidth-chart header small {
    display: block;
  }

  .bandwidth-chart header strong {
    color: var(--text);
    font-size: 0.72rem;
  }

  .bandwidth-chart svg {
    width: 100%;
    height: 74px;
    margin: 9px 0 7px;
    overflow: visible;
  }

  .bandwidth-chart :global(path),
  .bandwidth-chart :global(polyline) {
    fill: none;
    vector-effect: non-scaling-stroke;
  }

  .chart-grid {
    stroke: color-mix(in srgb, var(--line) 72%, transparent);
    stroke-width: 1;
  }

  .chart-upload {
    stroke: var(--accent);
    stroke-width: 2;
  }

  .chart-download {
    stroke: var(--ok);
    stroke-width: 2;
  }

  .legend-upload {
    color: var(--accent);
  }

  .legend-download {
    color: var(--ok-text);
  }

  .metrics-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 7px;
    margin: 9px 0 0;
  }

  .metrics-grid > div {
    min-width: 0;
    padding: 9px;
    border: 1px solid color-mix(in srgb, var(--line) 78%, transparent);
    border-radius: 9px;
  }

  .metrics-grid dt,
  .metrics-grid dd,
  .metrics-grid small {
    margin: 0;
  }

  .metrics-grid dt,
  .metrics-grid small {
    color: var(--muted);
    font-size: 0.62rem;
  }

  .metrics-grid dd {
    margin: 3px 0;
    color: var(--text);
    font-size: 0.9rem;
    font-weight: 760;
  }
</style>
