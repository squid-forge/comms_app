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
    return "Screen sharing could not start. Check your browser permissions and the desktop screen picker, then try again.";
  }
  if (normalized.includes("produced no video frames")) {
    return "Screen sharing has no video. Choose the screen or window again. If it continues, update your browser or Android System WebView.";
  }
  if (normalized.includes("receiver could not display a screen frame")) {
    return "Your contact could not view the screen. Restart sharing. If it continues, update the browser or Android System WebView on their device.";
  }
  if (
    normalized.includes("receiver could not load fallback media") ||
    normalized.includes("receiver could not decode shared media")
  ) {
    return "Your contact could not play the presentation. Update the browser or Android System WebView on their device, then restart sharing. You can also try sharing only the screen, without camera or audio.";
  }
  if (
    normalized.includes("media recorder") ||
    normalized.includes("vp8/opus") ||
    normalized.includes("webm recording")
  ) {
    return "This device cannot record the required video format. Update your browser or Android System WebView and try again.";
  }
  if (
    normalized.includes("notallowed") ||
    normalized.includes("permission") ||
    normalized.includes("denied")
  ) {
    return "Camera, microphone, or screen permission was denied. Allow access in your device or browser settings and try again.";
  }
  if (normalized.includes("notfound") || normalized.includes("no device")) {
    return "The selected camera or microphone is unavailable.";
  }
  if (
    normalized.includes("peer") &&
    (normalized.includes("unavailable") || normalized.includes("respond"))
  ) {
    return "Your contact is unavailable. Sharing from this device has stopped.";
  }
  if (
    normalized.includes("unavailable") ||
    normalized.includes("disabled on this platform")
  ) {
    return "This device does not support the selected media source.";
  }
  if (normalized.includes("congested")) {
    return "The connection is busy. Restarting sharing…";
  }
  return "The presentation could not continue. Try again or check Software events in Settings.";
}

function screenCapturePermissionMessage(os: string): string {
  switch (os.toLowerCase()) {
    case "linux":
      return "Screen sharing was not authorized on Linux. Try again and choose a screen or window in the system picker. If it fails, check your browser permissions and desktop screen-sharing service.";
    case "macos":
      return "Screen sharing was not authorized on macOS. Allow your browser in System Settings > Privacy & Security > Screen Recording (or Screen & System Audio Recording). Restart the browser, then choose a screen or window.";
    case "windows":
      return "Screen sharing was not authorized on Windows. Try again and choose a screen or window. If it fails, check whether Windows settings or organization policy block screen capture.";
    case "android":
      return "Screen sharing was not authorized on Android. Approve capture in the browser or system picker and try again. Camera and microphone require separate permissions.";
    default:
      return "Screen sharing was not authorized. Try again and choose a screen or window in the system or browser picker. Approval is required for each request.";
  }
}
