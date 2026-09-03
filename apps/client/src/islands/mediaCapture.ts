import {
  keepNewestMediaItems,
  mediaErrorMessage as errorMessage,
  mediaQueueExceeded,
  takeOldestMediaItem,
} from "../lib/mediaFlow.js";
import {
  adaptiveRecorderBitrates,
  mediaQualityProfile,
  selectMediaRecorderMimeType,
  type QualityProfile,
} from "../lib/mediaProfiles.js";
import { positiveNumber } from "../lib/validation.js";
import type { ShareOptions } from "../lib/types.js";
import { openScreenCapture, openUserCapture } from "../platform/index.js";
import { presentationMediaState } from "./mediaControlState.js";
import { sendMediaBlob } from "./mediaPacketSender.js";
import { composeCaptureOutput } from "./mediaCaptureComposition.js";
import {
  MediaSessionPipeline,
  type ActiveShare,
  type MediaBlobQueueItem,
} from "./mediaSession.js";

const FALLBACK_PACKET_BYTES = 48 * 1024;
const FALLBACK_PACKET_BATCH = 1;
const FALLBACK_RECORDER_SLICE_MS = 1000;
const FALLBACK_PARTIAL_PACKETS = 32;
const FALLBACK_REMOTE_QUEUE = 6;
const FALLBACK_PENDING_BLOBS = 2;
const EMPTY_RECORDER_SLICE_LIMIT = 3;

export abstract class MediaCapturePipeline extends MediaSessionPipeline {
  async startCapture({
    screen,
    camera,
    microphone,
    systemAudio = false,
    quality,
  }: ShareOptions) {
    this.ensurePeer();
    if (!this.acceptedSessionId || this.acceptedSessionId !== this.sessionId) {
      throw new Error("wait for the presentation to connect before streaming");
    }
    const capture = this.getPlatform()?.capture;
    const nativeScreen = Boolean(screen && capture?.nativeScreenFrames);
    const attentionScreen = Boolean(
      screen && !nativeScreen && !camera && !microphone && !systemAudio,
    );
    if (screen && !capture?.screen) {
      throw new Error("screen capture is disabled on this platform");
    }
    if (camera && !capture?.camera) {
      throw new Error("camera capture is disabled on this platform");
    }
    if (microphone && !capture?.microphone) {
      throw new Error("microphone capture is disabled on this platform");
    }
    if (systemAudio && (!screen || !capture?.systemAudio)) {
      throw new Error("system audio capture is disabled on this platform");
    }
    if (nativeScreen && (camera || microphone || systemAudio)) {
      throw new Error(
        "native screen presentation currently supports screen video only; turn off camera, microphone, and system audio",
      );
    }
    const recorderMimeType =
      nativeScreen || attentionScreen ? "" : selectMediaRecorderMimeType();
    if (!nativeScreen && !attentionScreen && !recorderMimeType) {
      throw new Error("VP8/Opus WebM recording is unavailable in this runtime");
    }

    this.stopCapture();
    const captureGeneration = this.captureGeneration;
    try {
      // Display capture is the least portable MediaRecorder/MSE combination.
      // Send independently decodable clips from the outset so the receiver is
      // not left on a black MSE surface while it negotiates a fallback.
      this.forceStandaloneSegments = screen || this.preferStandaloneSegments();
      this.epoch += 1;
      this.persistCallSession("connected");
      this.sequence = 0;
      const profile = mediaQualityProfile(
        this.getProtocol()?.media?.qualities,
        quality,
      );

      if (nativeScreen) {
        await this.nativeFrames.start(profile);
        this.activeShare = {
          screen: true,
          camera: false,
          microphone: false,
          systemAudio: false,
          profile,
        };
        await this.sendControl("start", this.mediaState(this.activeShare));
        if (
          this.captureGeneration !== captureGeneration ||
          !this.nativeFrames.active
        ) {
          await this.sendControl("stop").catch(() => {});
          return;
        }
        const nativeEpoch = this.epoch;
        this.nativeFrames.beginPublishing((frame) => {
          void this.queueBlob(frame, "image/jpeg", nativeEpoch, true);
        });
        this.setState({
          callState: "streaming",
          screenEnabled: true,
          cameraEnabled: false,
          micEnabled: false,
          systemAudioEnabled: false,
          quality: profile.quality,
          localStream: null,
          nativeScreenActive: true,
          lastError: "",
        });
        return;
      }

      // WebKit requires getDisplayMedia to run in the original click's
      // transient-activation task. The accepted-session check above proves the
      // media session already exists, so no backend await may precede this.
      if (screen)
        this.screenStream = await openScreenCapture({ audio: systemAudio });
      if (camera || microphone)
        this.userStream = await openUserCapture({ camera, microphone });
      const capturedSystemAudio = Boolean(
        systemAudio && this.screenStream?.getAudioTracks().length,
      );
      const stopIfCurrent = () => {
        if (this.captureGeneration === captureGeneration)
          void this.stopStreaming();
      };
      this.screenStream
        ?.getVideoTracks()[0]
        ?.addEventListener("ended", stopIfCurrent, { once: true });
      this.userStream?.getVideoTracks()[0]?.addEventListener(
        "ended",
        screen
          ? () => {
              if (this.captureGeneration === captureGeneration) {
                if (this.activeShare) this.activeShare.camera = false;
                this.setState({ cameraEnabled: false });
              }
            }
          : stopIfCurrent,
        { once: true },
      );
      if (!screen && !camera)
        this.userStream
          ?.getAudioTracks()[0]
          ?.addEventListener("ended", stopIfCurrent, { once: true });

      this.outputStream = this.composeOutputStream({
        screen,
        camera,
        microphone,
        systemAudio: capturedSystemAudio,
        profile,
      });
      applyVideoContentHint(this.outputStream, screen ? "detail" : "motion");
      this.activeShare = {
        screen,
        camera,
        microphone,
        systemAudio: capturedSystemAudio,
        profile,
      };
      this.elements.localPreview.srcObject = this.outputStream;
      this.elements.localPreview.hidden = false;
      this.elements.localPreview.play().catch(() => {});
      if (attentionScreen)
        this.attentionFrames.start(this.outputStream, profile);
      await this.sendControl("start", this.mediaState(this.activeShare));
      if (this.captureGeneration !== captureGeneration || !this.outputStream) {
        await this.sendControl("stop").catch(() => {});
        return;
      }
      if (attentionScreen) {
        const attentionEpoch = this.epoch;
        this.attentionFrames.beginPublishing((frame) =>
          this.queueBlob(frame, "image/jpeg", attentionEpoch),
        );
      } else {
        this.startRecorder(profile, recorderMimeType);
      }
      this.setState({
        callState: "streaming",
        screenEnabled: screen,
        cameraEnabled: camera,
        micEnabled: microphone,
        systemAudioEnabled: capturedSystemAudio,
        quality: profile.quality,
        localStream: this.outputStream,
        nativeScreenActive: false,
        lastError: "",
      });
    } catch (error) {
      const captureEnded = this.captureGeneration !== captureGeneration;
      this.stopCapture();
      this.setState({
        localStream: null,
        screenEnabled: false,
        cameraEnabled: false,
        micEnabled: false,
        systemAudioEnabled: false,
        nativeScreenActive: false,
      });
      if (captureEnded) return;
      throw error;
    }
  }

  async updateQuality(quality: string) {
    const current = this.activeShare;
    if (this.nativeFrames.active) {
      throw new Error(
        "stop native screen presentation before changing quality",
      );
    }
    if (!current || !this.outputStream || !this.acceptedSessionId) {
      throw new Error("start the stream before changing its quality");
    }
    const profile = mediaQualityProfile(
      this.getProtocol()?.media?.qualities,
      quality,
    );
    if (profile.quality === current.profile.quality) return;
    const attentionScreen = usesAttentionFrames(current);
    const recorderMimeType = attentionScreen
      ? ""
      : selectMediaRecorderMimeType();
    if (!attentionScreen && !recorderMimeType) {
      throw new Error("VP8/Opus WebM recording is unavailable in this runtime");
    }

    const share: ActiveShare = { ...current, profile };
    this.epoch += 1;
    const updateEpoch = this.epoch;
    this.sequence = 0;
    this.resetPublishingOutput(false);
    try {
      this.activeShare = share;
      this.outputStream = this.composeOutputStream(share);
      applyVideoContentHint(
        this.outputStream,
        share.screen ? "detail" : "motion",
      );
      this.elements.localPreview.srcObject = this.outputStream;
      this.elements.localPreview.hidden = false;
      this.elements.localPreview.play().catch(() => {});
      if (attentionScreen)
        this.attentionFrames.start(this.outputStream, profile);
      await this.sendControl("start", this.mediaState(share));
      if (this.epoch !== updateEpoch || !this.outputStream) return;
      if (attentionScreen) {
        this.attentionFrames.beginPublishing((frame) =>
          this.queueBlob(frame, "image/jpeg", updateEpoch),
        );
      } else {
        this.startRecorder(profile, recorderMimeType);
      }
      this.persistCallSession("connected");
      this.setState({
        callState: "streaming",
        quality: profile.quality,
        localStream: this.outputStream,
        lastError: "",
      });
    } catch (error) {
      this.stopCapture();
      this.setState({
        callState: "connected",
        localStream: null,
        nativeScreenActive: false,
        screenEnabled: false,
        cameraEnabled: false,
        micEnabled: false,
        systemAudioEnabled: false,
      });
      throw error;
    }
  }

  stopCapture() {
    this.captureGeneration += 1;
    this.epoch += 1;
    this.resetPublishingOutput(true);
    void this.nativeFrames.stopLocal();
    this.screenStream = null;
    this.userStream = null;
    this.activeShare = null;
    this.elements.localPreview.srcObject = null;
    this.elements.localPreview.hidden = true;
    this.persistCallSession(
      this.acceptedSessionId
        ? "connected"
        : this.sessionId
          ? "inviting"
          : "idle",
    );
  }

  protected resetPublishingOutput(stopSources: boolean) {
    this.mediaBlobQueue = [];
    this.emptyRecorderSlices = 0;
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder && recorder.state !== "inactive") recorder.stop();
    window.clearTimeout(this.recorderTimer);
    this.recorderTimer = 0;
    this.attentionFrames.stop();
    window.clearInterval(this.drawTimer);
    this.drawTimer = 0;
    for (const video of this.compositionVideos) {
      video.pause();
      video.srcObject = null;
      video.remove();
    }
    this.compositionVideos = [];

    const sourceTracks = new Set([
      ...(this.screenStream?.getTracks() ?? []),
      ...(this.userStream?.getTracks() ?? []),
    ]);
    const tracksToStop = new Set<MediaStreamTrack>();
    for (const track of this.outputStream?.getTracks() ?? []) {
      if (stopSources || !sourceTracks.has(track)) tracksToStop.add(track);
    }
    if (stopSources) {
      for (const track of sourceTracks) tracksToStop.add(track);
    }
    this.reportMediaQueue();
    for (const track of tracksToStop) track.stop();
    this.outputStream = null;
  }

  protected hasLocalPublishing() {
    return Boolean(this.outputStream || this.nativeFrames.active);
  }

  async stopStreaming() {
    await this.endLocalPublishing("");
  }

  protected async endLocalPublishing(lastError: string) {
    const shouldNotifyPeer = Boolean(this.sessionId && this.getPeerReady());
    this.stopCapture();
    if (shouldNotifyPeer) {
      await this.sendControl("stop").catch(() => {});
    }
    this.setState({
      callState: shouldNotifyPeer
        ? this.remotePublishing
          ? "streaming"
          : "connected"
        : "idle",
      screenEnabled: false,
      cameraEnabled: false,
      micEnabled: false,
      systemAudioEnabled: false,
      localStream: null,
      nativeScreenActive: false,
      lastError,
    });
  }

  protected composeOutputStream(share: ActiveShare): MediaStream {
    const composition = composeCaptureOutput({
      ...share,
      canvas: this.canvas,
      canvasContext: this.canvasContext,
      screenStream: this.screenStream,
      userStream: this.userStream,
    });
    this.compositionVideos.push(...composition.videos);
    this.drawTimer = composition.drawTimer;
    return composition.stream;
  }

  protected startRecorder(profile: QualityProfile, selectedMimeType = "") {
    if (!window.MediaRecorder) {
      throw new Error("media recording is unavailable in this runtime");
    }
    const mimeType = selectedMimeType || selectMediaRecorderMimeType();
    if (!mimeType) {
      throw new Error("VP8/Opus WebM recording is unavailable in this runtime");
    }
    const recorderEpoch = this.epoch;
    const bitrates = adaptiveRecorderBitrates(
      profile,
      this.getCompressionPressure(),
    );
    const options: MediaRecorderOptions = {
      mimeType,
      videoBitsPerSecond: bitrates.videoBitsPerSecond,
      audioBitsPerSecond: bitrates.audioBitsPerSecond,
    };
    this.onMetric({
      kind: "encoder-config",
      targetVideoBps: bitrates.videoBitsPerSecond,
      compressionPressure: bitrates.pressure,
    });
    const standalone = this.forceStandaloneSegments;
    if (!this.outputStream) {
      throw new Error("no local media stream is available to record");
    }
    const recorder = new MediaRecorder(this.outputStream, options);
    let producedData = false;
    this.recorder = recorder;
    recorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0 && recorderEpoch === this.epoch) {
        producedData = true;
        this.emptyRecorderSlices = 0;
        this.onMetric({
          kind: "encoded",
          rawBytes: estimatedUncompressedBytes(
            this.activeShare,
            this.recorderSliceMs(),
          ),
          encodedBytes: event.data.size,
          durationMs: 0,
        });
        void this.queueBlob(event.data, mimeType, recorderEpoch, standalone);
      }
    });
    recorder.addEventListener("error", (event) => {
      if (
        this.recorder !== recorder ||
        recorderEpoch !== this.epoch ||
        !this.outputStream
      )
        return;
      const recorderError = (event as Event & { error?: unknown }).error;
      this.setState({
        lastError: errorMessage(recorderError, "media recorder stopped"),
      });
    });
    recorder.addEventListener(
      "stop",
      () => {
        if (
          this.recorder !== recorder ||
          recorderEpoch !== this.epoch ||
          !this.outputStream
        )
          return;
        this.recorder = null;
        const hasLiveTrack = this.outputStream
          .getTracks()
          .some((track) => track.readyState === "live");
        if (!hasLiveTrack) return;
        if (standalone) {
          if (!producedData) {
            this.emptyRecorderSlices += 1;
            if (this.emptyRecorderSlices >= EMPTY_RECORDER_SLICE_LIMIT) {
              void this.endLocalPublishing(
                "screen capture was authorized, but the embedded WebView produced no video frames",
              );
              return;
            }
          }
          try {
            this.startRecorder(profile);
          } catch (error) {
            this.setState({
              lastError:
                error instanceof Error
                  ? error.message
                  : "media recorder could not restart",
            });
          }
          return;
        }
        // An unexpected recorder stop is a stream discontinuity. Start a new epoch
        // rather than appending a second WebM initialization segment to this one.
        void this.restartRecorderForPeer().catch((error: unknown) => {
          this.setState({
            lastError:
              error instanceof Error
                ? error.message
                : "media recorder could not restart",
          });
        });
      },
      { once: true },
    );
    if (standalone) {
      recorder.start();
      window.clearTimeout(this.recorderTimer);
      this.recorderTimer = window.setTimeout(() => {
        if (this.recorder === recorder && recorder.state === "recording")
          recorder.stop();
      }, this.recorderSliceMs());
    } else {
      recorder.start(this.recorderSliceMs());
    }
  }

  protected queueBlob(
    blob: Blob,
    mimeType: string,
    mediaEpoch: number,
    standalone = false,
  ): Promise<void> {
    const sequence = this.sequence;
    this.sequence += 1;
    const capturedAtMs = Date.now();
    const frameDeltaMs =
      this.frameCaptureEpoch === mediaEpoch && this.lastFrameCaptureAtMs
        ? Math.max(1, capturedAtMs - this.lastFrameCaptureAtMs)
        : 0;
    this.frameCaptureEpoch = mediaEpoch;
    this.lastFrameCaptureAtMs = capturedAtMs;
    const next = {
      blob,
      mimeType,
      mediaEpoch,
      sequence,
      capturedAtMs,
      standalone,
      frameDeltaMs,
    };
    this.mediaBlobQueue.push(next);
    const queueCapacity = this.maxPendingBlobs();
    this.reportMediaQueue();
    if (
      standalone &&
      mediaQueueExceeded(this.mediaBlobQueue.length, queueCapacity)
    ) {
      const dropped = Math.max(0, this.mediaBlobQueue.length - 1);
      keepNewestMediaItems(this.mediaBlobQueue, 1);
      this.reportMediaQueue(dropped);
      return this.drainMediaSendQueue();
    }
    if (mediaQueueExceeded(this.mediaBlobQueue.length, queueCapacity)) {
      this.reportMediaQueue(1);
      // Dropping one chunk from a continuous WebM stream makes all following
      // chunks undecodable. Reset the epoch so the receiver gets fresh init data.
      this.setState({
        lastError: "media route congested; restarting the live stream",
      });
      void this.restartRecorderForPeer().catch((error: unknown) => {
        this.setState({
          lastError:
            error instanceof Error
              ? error.message
              : "media stream could not restart",
        });
      });
      return Promise.resolve();
    }
    return this.drainMediaSendQueue();
  }

  drainMediaSendQueue(): Promise<void> {
    if (this.mediaSendPromise) return this.mediaSendPromise;
    const sending = this.sendQueuedMedia().finally(() => {
      if (this.mediaSendPromise !== sending) return;
      this.mediaSendPromise = null;
      if (this.mediaBlobQueue.length) void this.drainMediaSendQueue();
    });
    this.mediaSendPromise = sending;
    return sending;
  }

  protected async sendQueuedMedia(): Promise<void> {
    while (this.mediaBlobQueue.length) {
      const next = takeOldestMediaItem<MediaBlobQueueItem>(this.mediaBlobQueue);
      this.reportMediaQueue();
      if (!next) break;
      if (next.mediaEpoch !== this.epoch) {
        continue;
      }
      try {
        await sendMediaBlob({
          ...next,
          sessionId: this.sessionId,
          durationMs: packetDurationMs(next, this.recorderSliceMs()),
          packetBytes: this.packetBytes(),
          packetBatch: this.packetBatchPackets(),
          onBatch: (metric) => this.onMetric({ kind: "sent", ...metric }),
        });
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "media packet could not be sent";
        this.setState({
          lastError: message,
        });
        if (!next.standalone && next.mediaEpoch === this.epoch) {
          if (isFrameStreamMimeType(next.mimeType)) {
            // Progressive JPEG patches are loss tolerant: drop the failed
            // atlas and ask the transport for a full reset frame so the
            // receiver's canvas heals within the same epoch. A capture
            // restart here would needlessly stall the presentation.
            this.attentionFrames.requestReset();
          } else {
            // A transient packet timeout invalidates a continuous WebM byte
            // stream, but it must not tear down the user's capture. Restart in
            // self-contained segment mode so a later packet can recover.
            this.forceStandaloneSegments = true;
            void this.restartRecorderForPeer().catch(
              (restartError: unknown) => {
                this.setState({
                  lastError: errorMessage(
                    restartError,
                    "media stream could not recover after congestion",
                  ),
                });
              },
            );
            break;
          }
        }
      }
    }
    this.reportMediaQueue();
  }

  async restartRecorderForPeer() {
    if (this.recorderRestartPromise) {
      await this.recorderRestartPromise;
      return;
    }
    const restart = this.performRecorderRestart();
    this.recorderRestartPromise = restart;
    try {
      await restart;
    } finally {
      if (this.recorderRestartPromise === restart)
        this.recorderRestartPromise = null;
    }
  }

  async performRecorderRestart() {
    const share = this.activeShare;
    if (!share || !this.acceptedSessionId) return;
    this.epoch += 1;
    const restartEpoch = this.epoch;
    this.sequence = 0;
    this.mediaBlobQueue = [];
    if (this.nativeFrames.active) {
      await this.sendControl("start", this.mediaState(share));
      if (this.epoch !== restartEpoch || !this.nativeFrames.active) return;
      this.nativeFrames.beginPublishing((frame) => {
        void this.queueBlob(frame, "image/jpeg", restartEpoch, true);
      });
      this.persistCallSession("connected");
      this.setState({ lastError: "" });
      return;
    }
    if (this.attentionFrames.active) {
      await this.sendControl("start", this.mediaState(share));
      if (this.epoch !== restartEpoch || !this.attentionFrames.active) return;
      this.attentionFrames.beginPublishing((frame) =>
        this.queueBlob(frame, "image/jpeg", restartEpoch),
      );
      this.persistCallSession("connected");
      this.setState({ lastError: "" });
      return;
    }
    if (!this.outputStream) return;
    const recorder = this.recorder;
    this.recorder = null;
    window.clearTimeout(this.recorderTimer);
    this.recorderTimer = 0;
    if (recorder && recorder.state !== "inactive") recorder.stop();
    await this.sendControl("start", this.mediaState(share));
    if (this.epoch !== restartEpoch || !this.outputStream) return;
    this.startRecorder(share.profile);
    this.persistCallSession("connected");
    this.setState({ lastError: "" });
  }

  protected mediaState(share: ActiveShare): Record<string, unknown> {
    return presentationMediaState(
      share,
      this.epoch,
      this.nativeFrames.active || this.attentionFrames.active,
    );
  }

  packetBytes() {
    return Math.min(
      FALLBACK_PACKET_BYTES,
      positiveNumber(
        this.getProtocol()?.media?.packetBytes,
        FALLBACK_PACKET_BYTES,
      ),
    );
  }

  packetBatchPackets() {
    return Math.min(
      16,
      positiveNumber(
        this.getProtocol()?.media?.batchPackets,
        FALLBACK_PACKET_BATCH,
      ),
    );
  }

  recorderSliceMs() {
    return Math.min(
      5_000,
      positiveNumber(
        this.getProtocol()?.media?.recorderSliceMs,
        FALLBACK_RECORDER_SLICE_MS,
      ),
    );
  }

  maxPartialPackets() {
    return Math.min(
      FALLBACK_PARTIAL_PACKETS,
      positiveNumber(
        this.getProtocol()?.media?.maxPartialPackets,
        FALLBACK_PARTIAL_PACKETS,
      ),
    );
  }

  protected reportMediaQueue(dropped = 0) {
    this.onMetric({
      kind: "queue",
      depth: this.mediaBlobQueue.length,
      capacity: this.maxPendingBlobs(),
      dropped,
    });
  }

  maxPendingBlobs() {
    return Math.min(
      4,
      positiveNumber(
        this.getProtocol()?.media?.maxPendingBlobs,
        FALLBACK_PENDING_BLOBS,
      ),
    );
  }

  maxRemoteQueue() {
    return Math.min(
      16,
      positiveNumber(
        this.getProtocol()?.media?.maxRemoteQueue,
        FALLBACK_REMOTE_QUEUE,
      ),
    );
  }

  protected preferStandaloneSegments() {
    const platform = this.getPlatform();
    return platform?.runtime === "tauri" && platform.os === "linux";
  }
}

function estimatedUncompressedBytes(
  share: ActiveShare | null,
  durationMs: number,
): number {
  if (!share) return 0;
  const seconds = Math.max(0.001, durationMs / 1_000);
  const videoBytes =
    share.screen || share.camera
      ? share.profile.width *
        share.profile.height *
        share.profile.fps *
        4 *
        seconds
      : 0;
  const audioBytes =
    share.microphone || share.systemAudio ? 48_000 * 2 * 2 * seconds : 0;
  return Math.max(1, Math.round(videoBytes + audioBytes));
}

function applyVideoContentHint(
  stream: MediaStream,
  hint: "detail" | "motion",
): void {
  for (const track of stream.getVideoTracks()) {
    try {
      track.contentHint = hint;
    } catch {
      // Older WebViews expose the property but reject assignments.
    }
  }
}

function usesAttentionFrames(share: ActiveShare): boolean {
  return (
    share.screen && !share.camera && !share.microphone && !share.systemAudio
  );
}

function isFrameStreamMimeType(mimeType: string): boolean {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() === "image/jpeg";
}

function packetDurationMs(
  item: MediaBlobQueueItem,
  fallbackMs: number,
): number {
  if (!isFrameStreamMimeType(item.mimeType)) return fallbackMs;
  // Frame packets carry the real capture cadence; recorder slices carry the
  // recorder's slice length.
  const delta =
    item.frameDeltaMs && item.frameDeltaMs > 0 ? item.frameDeltaMs : fallbackMs;
  return Math.min(5_000, Math.max(1, delta));
}
