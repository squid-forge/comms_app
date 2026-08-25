import type { CaptureCapabilities, ShareOptions } from "../lib/types.js";

type CapturePermissionState = "granted" | "prompt" | "denied" | "unsupported";

interface PermissionQueryApi {
  query: (descriptor: { name: string }) => Promise<{ state: string }>;
}

export interface UserCapturePermissionStates {
  camera: CapturePermissionState;
  microphone: CapturePermissionState;
}

export function browserCaptureCapabilities(
  mediaDevices: MediaDevices | null = navigator.mediaDevices ?? null,
): CaptureCapabilities {
  const screen = typeof mediaDevices?.getDisplayMedia === "function";
  const user = typeof mediaDevices?.getUserMedia === "function";
  return {
    screen,
    camera: user,
    microphone: user,
    systemAudio: screen,
    nativeScreenFrames: false,
  };
}

export async function openScreenCapture(
  { audio = false }: { audio?: boolean } = {},
  mediaDevices: MediaDevices = navigator.mediaDevices,
) {
  if (typeof mediaDevices?.getDisplayMedia !== "function") {
    throw new Error("screen capture is unavailable in this runtime");
  }
  try {
    return await mediaDevices.getDisplayMedia({
      // Preserve the portal's native PipeWire format. WebKitGTK may insert a
      // GPU-backed scale/convert stage for display constraints; on hybrid
      // NVIDIA Wayland systems that stage can yield live but black frames.
      // Encoder bitrate remains bounded downstream.
      video: true,
      audio,
    });
  } catch (error) {
    const detail =
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : "unknown display-capture error";
    throw new Error(`screen capture request failed: ${detail}`, {
      cause: error,
    });
  }
}

export async function openUserCapture({
  camera,
  microphone,
}: Pick<ShareOptions, "camera" | "microphone">) {
  const mediaDevices = navigator.mediaDevices;
  if (typeof mediaDevices?.getUserMedia !== "function") {
    throw new Error(
      "camera or microphone capture is unavailable in this runtime",
    );
  }
  const permissions = await queryUserCapturePermissions({
    camera,
    microphone,
  });
  const denied = [
    ...(camera && permissions.camera === "denied" ? ["camera"] : []),
    ...(microphone && permissions.microphone === "denied"
      ? ["microphone"]
      : []),
  ];
  if (denied.length) {
    throw new Error(
      `${denied.join(" and ")} permission denied; update app or browser site settings, then retry`,
    );
  }
  return mediaDevices.getUserMedia({
    video: camera
      ? {
          frameRate: { ideal: 24, max: 24 },
          width: { ideal: 640 },
          height: { ideal: 360 },
        }
      : false,
    audio: microphone
      ? {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        }
      : false,
  });
}

export async function queryUserCapturePermissions(
  requested: Pick<ShareOptions, "camera" | "microphone">,
  api: PermissionQueryApi | null = permissionQueryApi(),
): Promise<UserCapturePermissionStates> {
  return {
    camera: requested.camera
      ? await queryPermission("camera", api)
      : "unsupported",
    microphone: requested.microphone
      ? await queryPermission("microphone", api)
      : "unsupported",
  };
}

async function queryPermission(
  name: "camera" | "microphone",
  api: PermissionQueryApi | null,
): Promise<CapturePermissionState> {
  if (!api) return "unsupported";
  try {
    const result = await api.query({ name });
    return ["granted", "prompt", "denied"].includes(result.state)
      ? (result.state as CapturePermissionState)
      : "unsupported";
  } catch {
    // Safari and older WebViews may expose Permissions API but reject these
    // descriptors. getUserMedia remains the compatible permission request.
    return "unsupported";
  }
}

function permissionQueryApi(): PermissionQueryApi | null {
  const permissions = navigator.permissions as PermissionQueryApi | undefined;
  return typeof permissions?.query === "function" ? permissions : null;
}
