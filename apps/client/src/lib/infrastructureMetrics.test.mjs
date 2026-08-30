import assert from "node:assert/strict";
import test from "node:test";
import {
  bandwidthChart,
  emptyInfrastructureMetrics,
  formatBitrate,
  formatMetricDuration,
} from "./infrastructureMetrics.ts";

test("infrastructure metrics start with private bounded defaults", () => {
  const metrics = emptyInfrastructureMetrics();
  assert.equal(metrics.health, "idle");
  assert.deepEqual(metrics.history, []);
});

test("infrastructure metric labels remain compact and honest about missing data", () => {
  assert.equal(formatBitrate(0), "—");
  assert.equal(formatBitrate(950), "950 b/s");
  assert.equal(formatBitrate(12_500), "13 Kb/s");
  assert.equal(formatBitrate(1_250_000), "1.3 Mb/s");
  assert.equal(formatMetricDuration(0), "—");
  assert.equal(formatMetricDuration(0.4), "<1 ms");
});

test("bandwidth charts sanitize invalid samples before producing SVG points", () => {
  const chart = bandwidthChart(
    [
      {
        at: 1,
        uploadBps: Number.NaN,
        downloadBps: -100,
        peerRttMs: 0,
      },
      {
        at: 2,
        uploadBps: 2_000_000,
        downloadBps: 1_000_000,
        peerRttMs: 20,
      },
    ],
    100,
    40,
  );
  assert.equal(chart.peakBps, 2_000_000);
  assert.doesNotMatch(chart.upload, /NaN|Infinity/);
  assert.doesNotMatch(chart.download, /NaN|Infinity/);
  assert.equal(chart.upload.split(" ").length, 2);
});
