export function mediaErrorMessage(value: string, os = ""): string {
  const normalized = value.toLowerCase();
  if (
    normalized.includes("screen capture request failed") &&
    (normalized.includes("notallowed") ||
      normalized.includes("permission") ||
      normalized.includes("denied"))
  ) {
    return screenCapturePermissionMessage(os);
  }
  if (
    normalized.includes("pipewire") &&
    (normalized.includes("not-negotiated") ||
      normalized.includes("could not negotiate"))
  ) {
    return "Native desktop capture could not negotiate a usable frame format. The app enabled its NVIDIA-compatible CPU-copy path; update the desktop portal, PipeWire, and GStreamer packages if it still fails, then try again.";
  }
  if (normalized.includes("pipewire") || normalized.includes("portal")) {
    return "Native desktop capture is unavailable. Check the desktop portal, PipeWire service, and GStreamer capture plugins, then start the presentation again.";
  }
  if (normalized.includes("produced no video frames")) {
    return "The embedded WebView capture path produced no frames. On Linux desktop, use the app's native screen-only path; on other systems, update the OS WebView and try again.";
  }
  if (
    normalized.includes("native screen capture") ||
    normalized.includes("native screen frame")
  ) {
    return "The built-in native screen path stopped. Check desktop diagnostics for the portal, PipeWire, and GStreamer, then stop and start the presentation again.";
  }
  if (
    normalized.includes("receiver could not load fallback media") ||
    normalized.includes("receiver could not decode shared media")
  ) {
    return "The built-in receiver could not decode the WebM presentation. Stop and start the presentation again; Linux screen-only sharing uses the native frame path and does not depend on WebM playback.";
  }
  if (
    normalized.includes("media recorder") ||
    normalized.includes("vp8/opus") ||
    normalized.includes("webm recording")
  ) {
    return mediaEncodingMessage(os);
  }
  if (
    normalized.includes("notallowed") ||
    normalized.includes("permission") ||
    normalized.includes("denied")
  ) {
    return "Camera, microphone, or screen permission was denied. Update runtime permissions and try again.";
  }
  if (normalized.includes("notfound") || normalized.includes("no device")) {
    return "The selected camera or microphone is unavailable.";
  }
  if (
    normalized.includes("peer") &&
    (normalized.includes("unavailable") || normalized.includes("respond"))
  ) {
    return "The paired peer is unavailable for this streaming action. Local capture was stopped.";
  }
  if (
    normalized.includes("unavailable") ||
    normalized.includes("disabled on this platform")
  ) {
    return "The selected media source is not supported in this runtime.";
  }
  if (normalized.includes("congested")) {
    return "The connection is congested. The app is restarting the live stream.";
  }
  return "The presentation stream could not continue. Try again or check diagnostics.";
}

function screenCapturePermissionMessage(os: string): string {
  switch (os.toLowerCase()) {
    case "linux":
      return "Linux screen sharing was not authorized. Start it again from the app and choose a screen or window in the system picker. If the picker does not appear or selection still fails, run desktop-doctor and restart after fixing its portal or media-pipeline checks.";
    case "macos":
      return "macOS screen sharing was not authorized. Start it again from the app and choose a screen or window. If no picker appears, allow Comms App in System Settings under Privacy & Security, Screen Recording (or Screen & System Audio Recording), then fully restart the app.";
    case "windows":
      return "Windows screen sharing was not authorized. Start it again from the app and choose a screen or window in the system picker. If no picker appears, restart the app and check that Windows or organization policy permits screen capture.";
    case "android":
      return "Screen sharing is not supported on Android yet. Camera and microphone presentation remain available with runtime permission.";
    default:
      return "Screen sharing was not authorized. Start it again from the app and choose a screen or window in the system or browser picker. Display selection must be approved for each request.";
  }
}

function mediaEncodingMessage(os: string): string {
  if (os.toLowerCase() === "linux") {
    return "Media encoding is unavailable. Install the GStreamer base and good plugin sets, then restart the app.";
  }
  return "This OS WebView or browser cannot encode the required VP8/Opus WebM presentation stream. Update the OS WebView or browser, then try again.";
}
