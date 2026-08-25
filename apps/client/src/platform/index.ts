import { browserCaptureCapabilities } from "./capture.js";
import { androidStorageDirectory, tauriPlatformInfo } from "./tauri.js";
import type { PlatformInfo } from "../lib/types.js";

export { openScreenCapture, openUserCapture } from "./capture.js";

export async function detectPlatform(): Promise<PlatformInfo> {
  const tauriInfo = await tauriPlatformInfo().catch(() => null);
  const userAgent = navigator.userAgent;
  const isAndroid = /Android/i.test(userAgent) || tauriInfo?.os === "android";
  const browserCapture = browserCaptureCapabilities();
  const storageDirectory = isAndroid
    ? await androidStorageDirectory().catch(() => null)
    : null;
  return {
    runtime: tauriInfo ? "tauri" : "browser",
    os: tauriInfo?.os ?? (isAndroid ? "android" : "web"),
    family: tauriInfo?.family ?? (isAndroid ? "android" : "desktop"),
    storage: storageDirectory
      ? { directoryScoped: true, ...storageDirectory }
      : { directoryScoped: false, configured: false, label: "" },
    // Capability detection is runtime-based rather than OS-denylisted. Most
    // Android WebViews still omit getDisplayMedia and remain disabled, while a
    // standards-capable WebView/browser can use the same consent flow without
    // waiting for a separate native bridge.
    capture: {
      ...browserCapture,
      screen: browserCapture.screen || Boolean(tauriInfo?.nativeScreenFrames),
      nativeScreenFrames: Boolean(tauriInfo?.nativeScreenFrames),
    },
  };
}
