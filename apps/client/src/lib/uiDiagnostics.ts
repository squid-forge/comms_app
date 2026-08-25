export type UiLogLevel = "debug" | "info" | "warning" | "error";

export type UiLogEntry = {
  id: string;
  timestamp: string;
  level: UiLogLevel;
  area: string;
  message: string;
  detail?: string;
};

const MAX_DETAIL_LENGTH = 1200;
const REPORT_AREAS = new Set([
  "appearance",
  "contacts",
  "files",
  "lifecycle",
  "media",
  "network",
  "platform",
  "preferences",
  "promise",
  "window",
]);
const REPORT_MESSAGES = new Set([
  "Appearance preferences could not be saved",
  "File privacy preferences could not be saved",
  "File metadata removal preference changed",
  "Attachment privacy preparation completed",
  "Sidebar state could not be saved",
  "Contacts could not be saved",
  "Presentation state could not be fully cleared after the peer changed",
  "Presentation-state reconciliation failed",
  "Queued transfer refresh failed",
  "Local client resynchronization failed",
  "Message resynchronization failed",
  "Presentation-state resynchronization failed",
  "Transfer resynchronization failed",
  "Transfer reconciliation failed",
  "WebSocket ticket request failed",
  "WebSocket could not be opened",
  "WebSocket connection failed; reconnect scheduled",
  "WebSocket connected",
  "Ignored an invalid WebSocket event",
  "WebSocket events were skipped; resynchronizing state",
  "Incoming transfer completed",
  "Transfer progress refresh failed",
  "Could not initialize an incoming transfer",
  "WebSocket disconnected; reconnect scheduled",
  "Local UI preferences could not be read",
  "UI mounted",
  "Platform detection failed",
  "Handshake link could not be loaded",
  "Initial client state loaded",
  "Unhandled UI error",
  "Unhandled asynchronous error",
]);
const REPORT_DETAIL_MESSAGES = new Set([
  "Attachment privacy preparation completed",
  "File metadata removal preference changed",
]);

interface UiReportEnvironment {
  userAgent: string;
  language: string;
  online: boolean;
  viewport: { width: number; height: number };
  location: string;
}

export function createUiEntry(
  level: UiLogLevel,
  area: string,
  message: string,
  detail?: unknown,
): UiLogEntry {
  return {
    id:
      crypto.randomUUID?.() ||
      `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    timestamp: new Date().toISOString(),
    level,
    area,
    message: clean(message, 300),
    ...(detail
      ? { detail: clean(formatDiagnosticDetail(detail), MAX_DETAIL_LENGTH) }
      : {}),
  };
}

export function installGlobalUiErrorCapture(
  record: (entry: UiLogEntry) => void,
) {
  const onError = (event: ErrorEvent) =>
    record(
      createUiEntry(
        "error",
        "window",
        event.message || "Unhandled UI error",
        event.error,
      ),
    );
  const onRejection = (event: PromiseRejectionEvent) =>
    record(
      createUiEntry(
        "error",
        "promise",
        "Unhandled asynchronous error",
        event.reason,
      ),
    );
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}

export function formatUiReport(
  entries: UiLogEntry[],
  state: Record<string, unknown>,
  environment: UiReportEnvironment = browserReportEnvironment(),
): string {
  const report = {
    schema: "secure-comms.software-diagnostics.v1",
    generatedAt: new Date().toISOString(),
    environment,
    state,
    summary: {
      errors: entries.filter((entry) => entry.level === "error").length,
      warnings: entries.filter((entry) => entry.level === "warning").length,
      totalEntries: entries.length,
    },
    // Copy only a structural allow-list. In-memory logs can retain sanitized
    // detail for the current troubleshooting session, but the copied report
    // never includes arbitrary exception strings, filenames, notifications,
    // message text, links, or future credential formats. Only explicitly safe
    // metadata-removal statistics may include their sanitized detail.
    entries: diagnosticReportEntries(entries),
  };
  return JSON.stringify(report, null, 2);
}

function browserReportEnvironment(): UiReportEnvironment {
  return {
    userAgent: navigator.userAgent,
    language: navigator.language,
    online: navigator.onLine,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    location: location.origin,
  };
}

export function diagnosticReportEntries(entries: UiLogEntry[]) {
  return entries.map((entry) => {
    const area = REPORT_AREAS.has(entry.area) ? entry.area : "other";
    const message = REPORT_MESSAGES.has(entry.message)
      ? entry.message
      : `${area} event recorded`;
    return {
      id: entry.id,
      timestamp: entry.timestamp,
      level: entry.level,
      area,
      message,
      ...(REPORT_DETAIL_MESSAGES.has(entry.message) && entry.detail
        ? {
            detail: clean(entry.detail, MAX_DETAIL_LENGTH),
          }
        : {}),
    };
  });
}

function clean(value: string, maxLength: number) {
  return sanitizeDiagnosticText(value).slice(0, maxLength);
}

function formatDiagnosticDetail(detail: unknown): string {
  if (detail instanceof Error) return detail.stack || detail.message;
  if (typeof detail === "string") return detail;
  if (
    typeof detail === "number" ||
    typeof detail === "boolean" ||
    typeof detail === "bigint"
  ) {
    return String(detail);
  }
  return "[non-text diagnostic detail]";
}

export function sanitizeDiagnosticText(value: string) {
  return (
    value
      .replaceAll(/securecomms:\/\/\S+/gi, "[pairing-link-redacted]")
      .replaceAll(
        /([?&](?:embedded[_-]?token|token|key|password)=)[^&\s]+/gi,
        "$1[redacted]",
      )
      .replaceAll(/([#&]grant=)[^&\s]+/gi, "$1[redacted]")
      .replaceAll(
        /\b(sc_(?:session|embedded)[A-Za-z0-9_]*)=[^;\s]+/gi,
        "$1=[redacted]",
      )
      .replaceAll(
        /\b(?:bootstrap|scws|embedded_api|local_api|osi_invite|oss)_[A-Za-z0-9_-]{16,}\b/g,
        "[credential-redacted]",
      )
      // Defense in depth: a raw pairing link or bearer token can also appear as
      // an external URL (exfil) or an opaque base64-ish blob that does not match
      // a known prefix. Strip external (non-loopback) URLs wholesale, and any run
      // of 40+ base64/url-safe characters that is long enough to be a credential.
      // Loopback URLs to the app's own backend are preserved because they are
      // diagnostically useful and their secrets are handled by the rules above.
      .replaceAll(
        /\bhttps?:\/\/(?!127\.0\.0\.1\b|localhost\b|\[?::1\]?)[^\s<>"']+/gi,
        "[url-redacted]",
      )
      .replaceAll(/\b[A-Za-z0-9_-]{40,}\b/g, "[opaque-redacted]")
  );
}
