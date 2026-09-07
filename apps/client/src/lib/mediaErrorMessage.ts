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
  if (normalized.includes("pipewire") || normalized.includes("portal")) {
    return "Screen sharing could not start. Check your browser's screen-sharing permissions and the desktop screen picker, then try again.";
  }
  if (normalized.includes("produced no video frames")) {
    return "Screen capture produced no frames. Choose the screen or window again, or update your browser or OS WebView and retry.";
  }
  if (normalized.includes("receiver could not display a screen frame")) {
    return "The receiver could not display the screen presentation. Restart the stream, then update the receiving browser or OS WebView if it still fails.";
  }
  if (
    normalized.includes("receiver could not load fallback media") ||
    normalized.includes("receiver could not decode shared media")
  ) {
    return "The receiver could not decode the WebM presentation. Update the receiving browser or OS WebView and restart the stream. Screen-only sharing uses JPEG frames when camera and audio are off.";
  }
  if (
    normalized.includes("media recorder") ||
    normalized.includes("vp8/opus") ||
    normalized.includes("webm recording")
  ) {
    return "This browser or OS WebView cannot encode the required VP8/Opus WebM stream. Update the browser or OS WebView, then try again.";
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
      return "Linux screen sharing was not authorized. Start it again from the app and choose a screen or window in the system picker. If the picker does not appear or selection still fails, check your browser permissions and desktop screen-sharing service.";
    case "macos":
      return "macOS screen sharing was not authorized. Start it again from the app and choose a screen or window. If no picker appears, allow your browser in System Settings under Privacy & Security, Screen Recording (or Screen & System Audio Recording), then fully restart the browser.";
    case "windows":
      return "Windows screen sharing was not authorized. Start it again from the app and choose a screen or window in the system picker. If no picker appears, restart the app and check that Windows or organization policy permits screen capture.";
    case "android":
      return "Android screen sharing was not authorized. Allow capture in the browser or system picker, then retry. Camera and microphone also need runtime permission.";
    default:
      return "Screen sharing was not authorized. Start it again from the app and choose a screen or window in the system or browser picker. Display selection must be approved for each request.";
  }
}
