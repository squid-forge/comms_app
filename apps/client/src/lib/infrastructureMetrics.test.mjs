import assert from "node:assert/strict";
import test from "node:test";
import {
  bandwidthChart,
  bandwidthProtocolBars,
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

test("protocol bars keep one bar per protocol and sanitize invalid samples", () => {
  const empty = bandwidthProtocolBars([], 100, 40);
  assert.deepEqual(empty.groups, []);
  assert.equal(empty.peakBps, 0);

  const chart = bandwidthProtocolBars(
    [
      {
        at: 1,
        uploadBps: 0,
        downloadBps: 0,
        peerRttMs: 0,
        appUploadBps: Number.NaN,
        appDownloadBps: -5,
        webrtcUploadBps: 1_000,
        webrtcDownloadBps: 500,
      },
      {
        at: 2,
        uploadBps: 0,
        downloadBps: 0,
        peerRttMs: 0,
        appUploadBps: 2_000,
        appDownloadBps: 1_000,
        webrtcUploadBps: 0,
        webrtcDownloadBps: 0,
      },
    ],
    100,
    40,
    2,
  );
  assert.equal(chart.groups.length, 2);
  assert.equal(chart.peakBps, 3_000);
  for (const group of chart.groups) {
    assert.ok(Number.isFinite(group.appX));
    assert.ok(Number.isFinite(group.webrtcX));
    assert.ok(group.barWidth > 0);
    assert.ok(group.appHeight >= 0 && group.appHeight <= 38);
    assert.ok(group.webrtcHeight >= 0 && group.webrtcHeight <= 38);
  }
  // The taller bar belongs to the sample with the larger protocol total.
  assert.ok(chart.groups[1].appHeight > chart.groups[1].webrtcHeight);
  assert.ok(chart.groups[0].webrtcHeight > chart.groups[0].appHeight);
  // Legend values come from the latest sample, sanitized.
  assert.equal(chart.appUploadBps, 2_000);
  assert.equal(chart.webrtcUploadBps, 0);
});

test("dense protocol histories are bucketed into visible bars", () => {
  const samples = Array.from({ length: 60 }, (_, index) => ({
    at: index,
    uploadBps: 0,
    downloadBps: 0,
    peerRttMs: 0,
    appUploadBps: 1_000,
    appDownloadBps: 0,
    webrtcUploadBps: 0,
    webrtcDownloadBps: 500,
  }));
  const chart = bandwidthProtocolBars(samples, 280, 74);
  assert.equal(chart.groups.length, 20);
  assert.ok(chart.groups[0].barWidth >= 1);
});
