import type { QualityProfile } from "../lib/mediaProfiles.js";

interface PresentationShare {
  screen: boolean;
  camera: boolean;
  microphone: boolean;
  systemAudio: boolean;
  profile: QualityProfile;
}

export function presentationMediaState(
  share: PresentationShare,
  mediaEpoch: number,
  changeDrivenFrames: boolean,
  connection: "direct" | "relay" | "disconnected" | "unknown" = "unknown",
): Record<string, unknown> {
  const { screen, camera, microphone, systemAudio, profile } = share;
  return {
    mediaEpoch,
    video: {
      codec: changeDrivenFrames ? "jpeg" : "vp8",
      targetFps: changeDrivenFrames ? Math.min(profile.fps, 8) : profile.fps,
      resolution: profile.resolution,
      mergeMode:
        screen && camera
          ? "screenCamera"
          : screen
            ? "screenOnly"
            : camera
              ? "cameraOnly"
              : "audioOnly",
      quality: profile.quality,
      feeds: { screen, camera },
      webcam: camera
        ? { enabled: true, position: "bottomRight", sizePercent: 24 }
        : null,
    },
    audio: {
      codec: "opus",
      microphoneEnabled: microphone,
      systemAudioEnabled: Boolean(screen && systemAudio),
      muxed: true,
    },
    connection,
  };
}
