import assert from "node:assert/strict";
import test from "node:test";
import {
  diagnosticReportEntries,
  formatUiReport,
  sanitizeDiagnosticText,
} from "./uiDiagnostics.ts";

test("diagnostic text redacts pairing links and local credentials", () => {
  const text = [
    "securecomms://connect?profile=secret-profile",
    "http://127.0.0.1:9311/app?embedded_token=secret-bootstrap",
    `http://127.0.0.1:9311/bootstrap#grant=bootstrap_${"C".repeat(40)}&runtime=browser`,
    `scws_${"D".repeat(40)}`,
    "sc_session_osipeera=secret-session-cookie",
    `local_api_${"A".repeat(30)}`,
    `osi_invite_${"B".repeat(30)}`,
  ].join(" ");
  const sanitized = sanitizeDiagnosticText(text);

  for (const secret of [
    "secret-profile",
    "secret-bootstrap",
    "secret-session-cookie",
    "A".repeat(30),
    "B".repeat(30),
    "C".repeat(40),
    "D".repeat(40),
  ]) {
    assert.equal(sanitized.includes(secret), false);
  }
  assert.match(sanitized, /\[pairing-link-redacted\]/);
  assert.match(sanitized, /embedded_token=\[redacted\]/);
  assert.match(sanitized, /grant=\[redacted\]/);
  assert.match(sanitized, /sc_session_osipeera=\[redacted\]/);
  assert.match(sanitized, /\[credential-redacted\]/);
});

test("diagnostic text redacts external exfil URLs and opaque blobs", () => {
  const sanitized = sanitizeDiagnosticText(
    [
      "failed to post to https://collector.example/ingest?leak=secretvalue",
      `raw fingerprint ${"F".repeat(64)}`,
    ].join(" "),
  );

  assert.equal(sanitized.includes("collector.example"), false);
  assert.equal(sanitized.includes("secretvalue"), false);
  assert.equal(sanitized.includes("F".repeat(64)), false);
  assert.match(sanitized, /\[url-redacted\]/);
  assert.match(sanitized, /\[opaque-redacted\]/);
});

test("diagnostic text preserves loopback backend URLs that carry no secrets", () => {
  const sanitized = sanitizeDiagnosticText(
    "fetch failed for http://127.0.0.1:9311/api/client/settings",
  );
  assert.match(sanitized, /127\.0\.0\.1:9311/);
});

test("copied diagnostic entries structurally exclude arbitrary text and detail", () => {
  const [entry] = diagnosticReportEntries([
    {
      id: "entry-1",
      timestamp: "2026-08-04T00:00:00Z",
      level: "error",
      area: "notification",
      message: "Could not send photo secret-name.jpg",
      detail: `securecomms://connect?key=${"S".repeat(64)}`,
    },
  ]);
  assert.deepEqual(entry, {
    id: "entry-1",
    timestamp: "2026-08-04T00:00:00Z",
    level: "error",
    area: "other",
    message: "other event recorded",
  });
});

test("copied diagnostics include only explicitly safe metadata-removal statistics", () => {
  const [entry] = diagnosticReportEntries([
    {
      id: "entry-2",
      timestamp: "2026-08-16T00:00:00Z",
      level: "info",
      area: "files",
      message: "Attachment privacy preparation completed",
      detail:
        "Tool: Built-in PNG chunk cleaner · removed 2 embedded items (EXIF, text), 128 B.",
    },
  ]);
  assert.deepEqual(entry, {
    id: "entry-2",
    timestamp: "2026-08-16T00:00:00Z",
    level: "info",
    area: "files",
    message: "Attachment privacy preparation completed",
    detail:
      "Tool: Built-in PNG chunk cleaner · removed 2 embedded items (EXIF, text), 128 B.",
  });
});

test("diagnostics format as copyable JSON without creating a download", () => {
  const report = JSON.parse(
    formatUiReport(
      [],
      { socketState: "connected" },
      {
        userAgent: "test-runtime",
        language: "en",
        online: true,
        viewport: { width: 320, height: 640 },
        location: "http://127.0.0.1:9311",
      },
    ),
  );

  assert.equal(report.schema, "secure-comms.software-diagnostics.v1");
  assert.equal(report.state.socketState, "connected");
  assert.equal(report.environment.viewport.width, 320);
  assert.deepEqual(report.entries, []);
});
