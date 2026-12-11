<script lang="ts">
  import {
    bandwidthProtocolBars,
    emptyInfrastructureMetrics,
    formatBitrate,
    formatMetricDuration,
    type InfrastructureMetricsView,
  } from "../lib/infrastructureMetrics";
  import { pathStatusLabel } from "../lib/streamPath";

  export let metrics: InfrastructureMetricsView = emptyInfrastructureMetrics();

  const chartHeight = 74;
  $: chart = bandwidthProtocolBars(metrics.history, 280, chartHeight);
  $: queuePercent = metrics.mediaQueueCapacity
    ? Math.min(
        100,
        Math.round(
          (metrics.mediaQueueDepth / metrics.mediaQueueCapacity) * 100,
        ),
      )
    : 0;
</script>

<div class="metrics-health health-{metrics.health}" role="status">
  <span aria-hidden="true"></span>
  <div>
    <strong>{metrics.healthLabel}</strong>
    <small>
      Slowest step · {metrics.bottleneck} · traffic with your contact
    </small>
  </div>
</div>

<div class="bandwidth-chart">
  <header>
    <strong>Measured bandwidth</strong>
    <small>Last {metrics.history.length || 0} seconds</small>
  </header>
  <div class="chart-plot">
    <div class="chart-scale" aria-hidden="true">
      <span>Peak {formatBitrate(chart.peakBps)}</span>
      <span>0</span>
    </div>
    <svg
      viewBox="0 0 280 74"
      preserveAspectRatio="none"
      role="img"
      aria-label="App stream and WebRTC traffic over the last minute, separate bars per protocol"
    >
      <path d="M0 72H280M0 37H280M0 2H280" class="chart-grid" />
      {#each chart.groups as group, index (`${group.x}-${index}`)}
        <rect
          class="chart-bar-app"
          x={group.appX}
          y={chartHeight - group.appHeight}
          width={group.barWidth}
          height={group.appHeight}
        />
        <rect
          class="chart-bar-webrtc"
          x={group.webrtcX}
          y={chartHeight - group.webrtcHeight}
          width={group.barWidth}
          height={group.webrtcHeight}
        />
      {/each}
    </svg>
  </div>
  <div class="chart-timeline" aria-hidden="true">
    <span>{metrics.history.length || 60}s ago</span>
    <span>now</span>
  </div>
  <footer>
    <span class="legend-app">
      <i aria-hidden="true"></i>App stream · ↑ {formatBitrate(
        chart.appUploadBps,
      )} ↓ {formatBitrate(chart.appDownloadBps)}
    </span>
    <span class="legend-webrtc">
      <i aria-hidden="true"></i>WebRTC · ↑ {formatBitrate(
        chart.webrtcUploadBps,
      )} ↓ {formatBitrate(chart.webrtcDownloadBps)}
    </span>
  </footer>
</div>

<dl class="metrics-grid">
  <div>
    <dt>Contact response</dt>
    <dd>{formatMetricDuration(metrics.peerRttMs)}</dd>
  </div>
  <div>
    <dt>Local service</dt>
    <dd>{formatMetricDuration(metrics.localRttMs)}</dd>
  </div>
  <div>
    <dt>UI delay</dt>
    <dd>{formatMetricDuration(metrics.eventLoopLagMs)}</dd>
  </div>
  <div>
    <dt>Media queue</dt>
    <dd>{metrics.mediaQueueDepth}/{metrics.mediaQueueCapacity || "—"}</dd>
  </div>
  <div>
    <dt>Replaced work</dt>
    <dd>{metrics.droppedMediaItems}</dd>
  </div>
  <div>
    <dt>Failed deliveries</dt>
    <dd>{metrics.failedPeerRequests}</dd>
  </div>
</dl>

{#if metrics.pathRanking.length}
  <div class="path-ranking">
    <header>
      <strong>Streaming paths</strong>
      <small>Ranked by measured quality</small>
    </header>
    <ol>
      {#each metrics.pathRanking as entry (entry.kind)}
        <li class:active={metrics.activePath === entry.kind}>
          <span class="path-rank" aria-hidden="true"></span>
          <div>
            <strong>{pathStatusLabel(entry)}</strong>
            <small>{entry.reasons.join(" · ")}</small>
          </div>
          {#if metrics.activePath === entry.kind}
            <span class="path-active-chip">In use</span>
          {/if}
        </li>
      {/each}
    </ol>
  </div>
{/if}

<p class="settings-help">
  Timings and byte counts stay on this device for about a minute.
  {queuePercent > 0 ? `${queuePercent}% of send capacity queued.` : ""}
</p>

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
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    color: var(--muted);
    font-size: 0.65rem;
  }

  .bandwidth-chart footer {
    flex-wrap: wrap;
  }

  .chart-plot {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: stretch;
    gap: 6px;
    margin: 7px 0 2px;
  }

  .chart-scale {
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    align-items: flex-end;
    padding: 1px 0;
    color: var(--muted);
    font-size: 0.56rem;
    white-space: nowrap;
  }

  .chart-timeline {
    display: flex;
    justify-content: space-between;
    color: var(--muted);
    font-size: 0.56rem;
    margin-bottom: 6px;
  }

  .bandwidth-chart header strong {
    color: var(--text);
    font-size: 0.72rem;
  }

  .bandwidth-chart svg {
    width: 100%;
    height: 74px;
    margin: 0;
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

  .chart-bar-app {
    fill: var(--accent);
  }

  .chart-bar-webrtc {
    fill: var(--ok);
  }

  .legend-app {
    color: var(--accent);
  }

  .legend-webrtc {
    color: var(--ok-text);
  }

  .legend-app i,
  .legend-webrtc i {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 2px;
    margin-right: 4px;
  }

  .legend-app i {
    background: var(--accent);
  }

  .legend-webrtc i {
    background: var(--ok);
  }

  .metrics-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
    margin: 8px 0 0;
  }

  .metrics-grid > div {
    min-width: 0;
    padding: 7px 8px;
    border: 1px solid color-mix(in srgb, var(--line) 78%, transparent);
    border-radius: 9px;
    background: color-mix(in srgb, var(--soft) 60%, transparent);
  }

  .metrics-grid dt,
  .metrics-grid dd {
    margin: 0;
  }

  .metrics-grid dt {
    color: var(--muted);
    font-size: 0.61rem;
  }

  .metrics-grid dd {
    margin: 2px 0 0;
    color: var(--text);
    font-size: 0.82rem;
    font-weight: 740;
    font-variant-numeric: tabular-nums;
  }

  .path-ranking {
    margin-top: 10px;
  }

  .path-ranking header {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 6px;
  }

  .path-ranking header small {
    color: var(--muted);
    font-size: 0.66rem;
  }

  .path-ranking ol {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 6px;
  }

  .path-ranking li {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 8px;
    border: 1px solid color-mix(in srgb, var(--line) 78%, transparent);
    border-radius: 9px;
    background: color-mix(in srgb, var(--soft) 60%, transparent);
  }

  .path-ranking li.active {
    border-color: color-mix(in srgb, var(--ok) 35%, var(--line));
    background: color-mix(in srgb, var(--ok) 7%, var(--soft));
  }

  .path-ranking li > div {
    min-width: 0;
    flex: 1;
  }

  .path-ranking li strong {
    display: block;
    color: var(--text);
    font-size: 0.75rem;
  }

  .path-ranking li small {
    display: block;
    margin-top: 1px;
    color: var(--muted);
    font-size: 0.64rem;
  }

  .path-rank {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--muted);
    flex: none;
  }

  .path-ranking li.active .path-rank {
    background: var(--ok);
  }

  .path-active-chip {
    flex: none;
    padding: 2px 7px;
    border-radius: 999px;
    color: var(--ok);
    border: 1px solid color-mix(in srgb, var(--ok) 40%, transparent);
    font-size: 0.62rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }

  @media (max-width: 420px) {
    .metrics-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
</style>
