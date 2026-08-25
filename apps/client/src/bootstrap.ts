import {
  bindAndroidBackendOrigin,
  tauriIssueBootstrap,
  tauriPlatformInfo,
} from "./platform/tauri.js";
import { settleWithin } from "./lib/bootstrapDeadline.js";
import { isLoopbackBackendUrl } from "./lib/bootstrapUrl.js";
import "./bootstrap.css";

// Hard ceiling for the polling loop. Fifteen seconds is the point where the
// status text switches to "taking longer than expected"; allow some additional
// grace for slow disks before giving up entirely.
const BOOTSTRAP_HARD_TIMEOUT_MS = 60_000;
const BOOTSTRAP_POLL_INTERVAL_MS = 250;
const ANDROID_BRIDGE_BIND_TIMEOUT_MS = 5_000;
const NAVIGATION_CONFIRM_TIMEOUT_MS = 8_000;

function errorDetail(error: unknown, fallback: string) {
  return error instanceof Error && error.message
    ? error.message.slice(0, 240)
    : fallback;
}

function backendOrigin(value: string) {
  try {
    return new URL(value).origin;
  } catch {
    return "unavailable";
  }
}

async function start() {
  const status = document.getElementById("bootstrapStatus");
  const retry = document.getElementById(
    "bootstrapRetry",
  ) as HTMLButtonElement | null;
  const detail = document.getElementById("bootstrapDetail");
  const revealDetail = (text: string) => {
    if (detail) {
      detail.textContent = text;
      detail.hidden = !text;
    }
  };
  const startedAt = performance.now();
  const deadline = startedAt + BOOTSTRAP_HARD_TIMEOUT_MS;
  if (retry) retry.onclick = () => window.location.reload();
  if (!(
    ["tauri:", "asset:"].includes(window.location.protocol) ||
    window.location.hostname === "tauri.localhost"
  )) {
    window.location.replace("/app");
    return;
  }
  for (;;) {
    const platformResult = await settleWithin(
      tauriPlatformInfo().catch(() => null),
      deadline - performance.now(),
    );
    if (!("value" in platformResult)) {
      if (status)
        status.textContent =
          "The local service did not start in time. Restart Comms App; if this continues, collect a diagnostics report.";
      if (retry) retry.hidden = false;
      return;
    }
    const platform = platformResult.value;
    if (performance.now() >= deadline) {
      if (status)
        status.textContent =
          "The local service did not start in time. Restart Comms App; if this continues, collect a diagnostics report.";
      if (retry) retry.hidden = false;
      return;
    }
    if (platform?.backendBaseUrl) {
      const bootstrapResult = await settleWithin(
        tauriIssueBootstrap()
          .then((url) => ({ url, error: "" }))
          .catch((error) => ({
            url: null,
            error: errorDetail(
              error,
              "The embedded bootstrap could not be issued.",
            ),
          })),
        deadline - performance.now(),
      );
      const issued = "value" in bootstrapResult ? bootstrapResult.value : null;
      const bootstrapUrl = issued?.url;
      if (!bootstrapUrl || !isLoopbackBackendUrl(bootstrapUrl)) {
        if (status)
          status.textContent =
            "The local service reported an unexpected address. Restart Comms App.";
        revealDetail(
          issued?.error ||
            (bootstrapUrl
              ? `Reported origin: ${backendOrigin(bootstrapUrl)}`
              : "The bootstrap request timed out."),
        );
        if (retry) retry.hidden = false;
        return;
      }

      if (status) status.textContent = "Preparing local app services…";
      const bridgeResult = await settleWithin(
        bindAndroidBackendOrigin(bootstrapUrl)
          .then((accepted) => ({ accepted, error: "" }))
          .catch((error) => ({
            accepted: false,
            error: errorDetail(
              error,
              "Android app services could not be bound.",
            ),
          })),
        Math.min(
          ANDROID_BRIDGE_BIND_TIMEOUT_MS,
          Math.max(0, deadline - performance.now()),
        ),
      );
      const bridge = "value" in bridgeResult ? bridgeResult.value : null;
      const bridgeWarning = bridge?.accepted
        ? ""
        : bridge?.error || "Android app-service binding timed out.";

      // The Android message bridge provides storage and clipboard features; it
      // is not required for the authenticated loopback application itself. A
      // bridge failure must fail those optional native features closed without
      // trapping the whole application on its startup screen.
      if (status) status.textContent = "Opening secure local service…";
      const showNavigationFailure = (detailText: string) => {
        if (status)
          status.textContent =
            "The local service started, but the app could not open it. Restart Comms App and try again.";
        revealDetail(
          [
            detailText,
            bridgeWarning ? `Android services: ${bridgeWarning}` : "",
            `Backend origin: ${backendOrigin(bootstrapUrl)}`,
          ]
            .filter(Boolean)
            .join("\n"),
        );
        if (retry) retry.hidden = false;
      };
      window.setTimeout(
        () =>
          showNavigationFailure(
            "The WebView did not leave the startup page before the navigation deadline.",
          ),
        NAVIGATION_CONFIRM_TIMEOUT_MS,
      );
      try {
        window.location.replace(bootstrapUrl);
      } catch (error) {
        showNavigationFailure(
          errorDetail(error, "The WebView rejected local-service navigation."),
        );
      }
      return;
    }
    if (platform?.backendError) {
      if (status)
        status.textContent =
          "The local service could not start. Restart Comms App; if this continues, collect a diagnostics report.";
      revealDetail(platform.backendError);
      if (retry) retry.hidden = false;
      return;
    }
    const elapsed = performance.now() - startedAt;
    if (elapsed > 15_000) {
      if (status)
        status.textContent =
          "The local service is taking longer than expected to start.";
      if (retry) retry.hidden = false;
    } else if (status) {
      status.textContent = "Starting secure local service…";
    }
    const remaining = Math.max(0, deadline - performance.now());
    await new Promise((resolve) =>
      window.setTimeout(
        resolve,
        Math.min(BOOTSTRAP_POLL_INTERVAL_MS, remaining),
      ),
    );
  }
}

void start().catch((error) => {
  const status = document.getElementById("bootstrapStatus");
  const retry = document.getElementById(
    "bootstrapRetry",
  ) as HTMLButtonElement | null;
  const detail = document.getElementById("bootstrapDetail");
  if (status)
    status.textContent =
      "Comms App could not finish startup. Restart the app and try again.";
  if (detail) {
    detail.textContent = errorDetail(
      error,
      "An unexpected startup error occurred.",
    );
    detail.hidden = false;
  }
  if (retry) {
    retry.hidden = false;
    retry.onclick = () => window.location.reload();
  }
});
