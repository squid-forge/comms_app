import type { QualityProfile } from "../lib/mediaProfiles.js";
import type { ShareOptions } from "../lib/types.js";
import { drawContain, drawCover, streamVideo } from "./mediaComposition.js";
import type { ActiveShare } from "./mediaSession.js";

interface CaptureCompositionInput extends ActiveShare {
  canvas: HTMLCanvasElement;
  canvasContext: CanvasRenderingContext2D;
  screenStream: MediaStream | null;
  userStream: MediaStream | null;
}

interface CaptureComposition {
  stream: MediaStream;
  videos: HTMLVideoElement[];
  drawTimer: number;
}

export function composeCaptureOutput(
  input: CaptureCompositionInput,
): CaptureComposition {
  const { canvas, profile, screen, camera, screenStream, userStream } = input;
  if (!(screen && camera) || !canvas.captureStream) {
    const stream = new MediaStream();
    const visualSource = screen ? screenStream : camera ? userStream : null;
    const videoTrack = visualSource?.getVideoTracks()[0];
    if (videoTrack) stream.addTrack(videoTrack);
    for (const track of audioTracks(input)) stream.addTrack(track);
    return { stream, videos: [], drawTimer: 0 };
  }

  canvas.width = profile.width;
  canvas.height = profile.height;
  const stream = canvas.captureStream(profile.fps);
  for (const track of audioTracks(input)) stream.addTrack(track);
  const screenVideo = streamVideo(screenStream);
  const cameraVideo = streamVideo(userStream);
  const draw = () => drawFrame(input, screenVideo, cameraVideo);
  draw();
  const drawTimer = window.setInterval(
    draw,
    Math.max(33, Math.round(1000 / profile.fps)),
  );
  return { stream, videos: [screenVideo, cameraVideo], drawTimer };
}

function audioTracks({
  screen,
  microphone,
  systemAudio,
  screenStream,
  userStream,
}: Pick<
  CaptureCompositionInput,
  "screen" | "microphone" | "systemAudio" | "screenStream" | "userStream"
>): MediaStreamTrack[] {
  const tracks: MediaStreamTrack[] = [];
  if (screen && systemAudio)
    tracks.push(...(screenStream?.getAudioTracks() ?? []));
  if (microphone) tracks.push(...(userStream?.getAudioTracks() ?? []));
  return tracks.slice(0, 2);
}

function drawFrame(
  {
    canvasContext,
    profile,
    screen,
    camera,
  }: {
    canvasContext: CanvasRenderingContext2D;
    profile: QualityProfile;
  } & Pick<ShareOptions, "screen" | "camera">,
  screenVideo: HTMLVideoElement,
  cameraVideo: HTMLVideoElement,
) {
  canvasContext.fillStyle = "#05080c";
  canvasContext.fillRect(0, 0, profile.width, profile.height);
  if (screen && screenVideo.readyState >= 2) {
    drawContain(
      canvasContext,
      screenVideo,
      0,
      0,
      profile.width,
      profile.height,
    );
  }
  if (!screen && camera && cameraVideo.readyState >= 2) {
    drawContain(
      canvasContext,
      cameraVideo,
      0,
      0,
      profile.width,
      profile.height,
    );
  }
  if (screen && camera && cameraVideo.readyState >= 2) {
    const width = Math.round(profile.width * 0.24);
    const height = Math.round((width * 9) / 16);
    drawCover(
      canvasContext,
      cameraVideo,
      profile.width - width - 18,
      profile.height - height - 18,
      width,
      height,
    );
  }
}
