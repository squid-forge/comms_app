import { api } from "../lib/api.js";
import { settleWithin } from "../lib/bootstrapDeadline.js";
import {
  closeMediaSource,
  keepNewestMediaItems,
  livePlaybackAdjustment,
  mediaErrorMessage as errorMessage,
} from "../lib/mediaFlow.js";
import { parseMediaPacket } from "../lib/mediaProtocol.js";
import { hasRenderableVideoFrame } from "../lib/remotePlaybackHandoff.js";
import {
  isProgressiveFrameJpeg,
  isResetProgressiveFrameJpeg,
} from "../lib/progressiveFrame.js";
import { MediaCapturePipeline } from "./mediaCapture.js";

const FALLBACK_STANDALONE_QUEUE = 2;
const REMOTE_FRAME_TIMEOUT_MS = 4_000;
const REMOTE_GAP_TIMEOUT_MS = 2_000;

export class MediaRemotePipeline extends MediaCapturePipeline {
  private remoteGapTimer = 0;

  protected handlePacket(value: unknown) {
    const packet = parseMediaPacket(value);
    if (!packet) return;
    if (
      !this.acceptedSessionId ||
      packet.sessionId !== this.acceptedSessionId
    ) {
      return;
    }
    const mediaEpoch = Number(packet.mediaEpoch ?? 0);
    if (mediaEpoch < this.remoteEpoch) {
      return;
    }
    if (mediaEpoch > this.remoteEpoch) {
      this.remoteEpoch = mediaEpoch;
      this.packetAssembler.clear();
      this.resetRemoteSource(this.remoteMode === "progressive-frame");
    }
    const sequence = Number(packet.sequence);
    if (
      sequence < this.nextRemoteSequence ||
      (packet.standalone && sequence < this.latestRemoteSequence)
    ) {
      return;
    }
    if (packet.standalone && sequence > this.latestRemoteSequence) {
      this.latestRemoteSequence = sequence;
      this.packetAssembler.dropBefore(sequence);
      for (const queuedSequence of this.remoteSlices.keys()) {
        if (queuedSequence < sequence) this.remoteSlices.delete(queuedSequence);
      }
    }
    const assembled = this.packetAssembler.add(
      packet,
      this.maxPartialPackets(),
    );
    if (!assembled) return;
    this.receiveRemoteSlice(
      assembled.bytes,
      assembled.mimeType,
      assembled.sequence,
      assembled.standalone,
    );
  }

  protected receiveRemoteSlice(
    bytes: Uint8Array,
    mimeType: string,
    sequence: number,
    standalone = false,
  ) {
    const nextSequence = Number.isFinite(sequence)
      ? sequence
      : this.nextRemoteSequence;
    if (
      mimeType.split(";", 1)[0]?.trim().toLowerCase() === "image/jpeg" &&
      !isProgressiveFrameJpeg(bytes)
    ) {
      if (nextSequence < this.latestRemoteSequence) return;
      this.latestRemoteSequence = nextSequence;
      this.nextRemoteSequence = nextSequence + 1;
      this.remoteSlices.clear();
      this.clearRemoteGapWait();
      if (this.remoteMode !== "jpeg-frame") {
        this.resetRemotePlayback();
        this.setRemoteMode("jpeg-frame");
      }
      this.jpegFrames.render(bytes);
      return;
    }
    if (
      nextSequence < this.nextRemoteSequence ||
      (standalone && nextSequence < this.latestRemoteSequence)
    ) {
      return;
    }
    this.remoteSlices.set(nextSequence, { bytes, mimeType, standalone });
    while (this.remoteSlices.size > this.maxRemoteQueue()) {
      this.remoteSlices.delete(Math.min(...this.remoteSlices.keys()));
    }
    this.flushRemoteSlices();
  }

  flushRemoteSlices() {
    if (
      !this.remoteSlices.has(this.nextRemoteSequence) &&
      this.remoteSlices.size > 0
    ) {
      const newestSequence = Math.max(...this.remoteSlices.keys());
      const newest = this.remoteSlices.get(newestSequence);
      // Standalone slices and reset progressive frames are independently
      // renderable, so jump to the newest one instead of waiting for the
      // missing predecessor.
      if (
        newest?.standalone ||
        (newest !== undefined && isResetProgressiveFrameJpeg(newest.bytes))
      ) {
        this.jumpToSlice(newestSequence);
      } else if (this.remoteSlices.size >= this.maxRemoteQueue()) {
        // The missing slice can no longer arrive within the bounded receive
        // window. A queued complete picture still heals the view without a
        // round trip; only its absence needs a fresh epoch-sized base.
        const fullFrame = this.newestFullSliceSequence();
        if (fullFrame === null) {
          this.remoteSlices.clear();
          this.clearRemoteGapWait();
          this.requestMediaResync();
          return;
        }
        this.jumpToSlice(fullFrame);
      } else {
        // Transient reorder or a late batch: hold the buffered slices until
        // the gap fills, the window is exhausted, or its deadline expires.
        // Low-traffic streams may never fill the queue after a lost packet.
        if (!this.remoteGapTimer) {
          this.remoteGapTimer = window.setTimeout(() => {
            this.remoteGapTimer = 0;
            this.remoteSlices.clear();
            this.packetAssembler.clear();
            this.requestMediaResync();
          }, REMOTE_GAP_TIMEOUT_MS);
        }
        return;
      }
    }
    this.clearRemoteGapWait();
    while (this.remoteSlices.has(this.nextRemoteSequence)) {
      const slice = this.remoteSlices.get(this.nextRemoteSequence);
      this.remoteSlices.delete(this.nextRemoteSequence);
      this.nextRemoteSequence += 1;
      if (!slice) continue;
      if (isProgressiveFrameJpeg(slice.bytes)) {
        this.renderProgressiveFrame(slice.bytes);
      } else if (slice.standalone) {
        this.renderStandaloneSegment(slice.bytes, slice.mimeType);
      } else {
        this.appendRemoteBytes(slice.bytes, slice.mimeType);
      }
    }
    if (this.remoteSlices.size) this.flushRemoteSlices();
  }

  private jumpToSlice(sequence: number) {
    for (const queuedSequence of this.remoteSlices.keys()) {
      if (queuedSequence < sequence) this.remoteSlices.delete(queuedSequence);
    }
    this.nextRemoteSequence = sequence;
  }

  /** Newest independently renderable slice, if one is queued. */
  private newestFullSliceSequence(): number | null {
    let newest: number | null = null;
    for (const [sequence, slice] of this.remoteSlices) {
      if (slice.standalone || isResetProgressiveFrameJpeg(slice.bytes)) {
        if (newest === null || sequence > newest) newest = sequence;
      }
    }
    return newest;
  }

  private clearRemoteGapWait() {
    window.clearTimeout(this.remoteGapTimer);
    this.remoteGapTimer = 0;
  }

  protected renderProgressiveFrame(bytes: Uint8Array) {
    if (this.remoteMode !== "progressive-frame") {
      this.resetRemotePlayback();
      this.setRemoteMode("progressive-frame");
    }
    this.progressiveFrames.render(bytes);
  }

  protected renderStandaloneSegment(bytes: Uint8Array, mimeType: string) {
    if (this.remoteMode !== "live-segment") {
      this.resetRemotePlayback();
      this.remoteMode = "live-segment";
    }
    this.remoteStandaloneQueue.push({ bytes, mimeType });
    keepNewestMediaItems(this.remoteStandaloneQueue, FALLBACK_STANDALONE_QUEUE);
    this.playNextStandaloneSegment();
  }

  playNextStandaloneSegment() {
    if (this.remoteMode !== "live-segment" || this.remoteStandaloneActive)
      return;
    const next = this.remoteStandaloneQueue.shift();
    if (!next) return;
    const video = this.elements.remoteVideo;
    const previousUrl = this.remoteObjectUrl;
    this.remotePlaybackHandoff.captureFrame();
    video.pause();
    this.remoteVideoLoadId += 1;
    this.remoteObjectUrl = URL.createObjectURL(
      new Blob([new Uint8Array(next.bytes).buffer], { type: next.mimeType }),
    );
    this.remoteStandaloneActive = true;
    video.src = this.remoteObjectUrl;
    this.prepareRemoteVideo({ attemptPlay: true, markReadyOnLoad: true });
    this.setRemoteMode("live-segment");
    this.remotePlaybackHandoff.retireObjectUrl(previousUrl);
    window.clearTimeout(this.remoteStandaloneTimer);
    const loadId = this.remoteVideoLoadId;
    this.remoteStandaloneTimer = window.setTimeout(
      () => {
        if (loadId === this.remoteVideoLoadId) this.completeStandaloneSegment();
      },
      Math.max(REMOTE_FRAME_TIMEOUT_MS, this.recorderSliceMs() * 3 + 1_000),
    );
  }

  completeStandaloneSegment() {
    if (this.remoteMode !== "live-segment") return;
    window.clearTimeout(this.remoteStandaloneTimer);
    this.remoteStandaloneTimer = 0;
    this.remoteStandaloneActive = false;
    this.playNextStandaloneSegment();
  }

  handleRemoteInterruption() {
    // Blob-backed compatibility segments normally emit waiting while their new
    // decoder is primed. Only ended/error may advance this independent clip.
    if (this.remoteMode === "live-segment") return;
    this.followLiveEdge({ force: true });
  }

  handleRemotePlaybackError() {
    this.remotePlaybackHandoff.releaseRetiredObjectUrls();
    if (this.remoteMode === "live-segment") {
      this.completeStandaloneSegment();
      return;
    }
    if (this.remoteMode.startsWith("mse")) this.requestStandaloneFallback();
  }

  protected appendRemoteBytes(bytes: Uint8Array, mimeType: string) {
    const playableMimeType = mimeType || "video/webm";
    if (this.appendQueue.length >= this.maxRemoteQueue()) {
      this.requestStandaloneFallback();
      return;
    }
    if (this.mseDisabledForEpoch) {
      return;
    }
    if (!canUseMediaSource(playableMimeType)) {
      this.requestStandaloneFallback();
      return;
    }
    if (this.mediaSource && this.remoteOpening) {
      this.queueRemoteBytes(bytes);
      this.setRemoteMode("mse-opening");
      return;
    }
    if (this.mediaSource?.readyState === "closed") {
      // A later continuous recorder chunk has no WebM initialization segment and
      // cannot safely open a replacement MediaSource. Ask for a fresh epoch.
      this.requestStandaloneFallback();
      return;
    }
    if (this.mediaSource && this.mediaSource.readyState !== "open") {
      this.queueRemoteBytes(bytes);
      this.setRemoteMode(`mse-${this.mediaSource.readyState}`);
      return;
    }
    if (!this.mediaSource) {
      const mediaSource = new MediaSource();
      this.mediaSource = mediaSource;
      this.remoteOpening = true;
      this.remoteMimeType = playableMimeType;
      // Queue the initialization packet before exposing the opening MediaSource.
      // Later packets can still arrive during sourceopen and must stay behind it.
      this.queueRemoteBytes(bytes);
      this.remotePlaybackHandoff.captureFrame();
      this.remotePlaybackHandoff.retireObjectUrl(this.remoteObjectUrl);
      this.remoteObjectUrl = URL.createObjectURL(mediaSource);
      this.elements.remoteVideo.src = this.remoteObjectUrl;
      this.prepareRemoteVideo({ attemptPlay: true });
      mediaSource.addEventListener(
        "sourceopen",
        () => {
          if (this.mediaSource !== mediaSource) return;
          this.remoteOpening = false;
          try {
            this.sourceBuffer = mediaSource.addSourceBuffer(playableMimeType);
            // MediaRecorder emits one continuous WebM timeline. Preserve its encoded timestamps;
            // forcing "sequence" rewrites them and can make later clusters fail to append.
            this.sourceBuffer.mode = "segments";
            const sourceBuffer = this.sourceBuffer;
            sourceBuffer.addEventListener("updateend", () =>
              this.completeAppendAndFlush(sourceBuffer),
            );
            sourceBuffer.addEventListener("error", () =>
              this.handleSourceBufferError(sourceBuffer),
            );
            this.flushAppendQueue();
            this.setRemoteMode("mse");
          } catch {
            this.requestStandaloneFallback();
          }
        },
        { once: true },
      );
      this.setRemoteMode("mse-opening");
      return;
    }
    if (this.remoteMimeType && this.remoteMimeType !== playableMimeType) {
      this.resetRemoteSource();
      this.appendRemoteBytes(bytes, playableMimeType);
      return;
    }
    this.queueRemoteBytes(bytes);
    this.flushAppendQueue();
  }

  protected queueRemoteBytes(bytes: Uint8Array) {
    this.appendQueue.push(bytes);
    // MediaRecorder chunks are sequential WebM data. Dropping an intermediate chunk
    // corrupts the SourceBuffer timeline and makes playback appear to pause permanently.
  }

  flushAppendQueue() {
    if (
      !this.sourceBuffer ||
      this.sourceBuffer.updating ||
      this.appendQueue.length === 0
    ) {
      return;
    }
    if (this.mediaSource?.readyState !== "open") {
      this.setRemoteMode(
        this.mediaSource
          ? `mse-${this.mediaSource.readyState}`
          : this.remoteMode || "",
      );
      return;
    }
    const bytes = this.appendQueue.shift();
    if (!bytes) return;
    try {
      this.appendingRemoteData = true;
      this.sourceBuffer.appendBuffer(new Uint8Array(bytes).buffer);
    } catch {
      this.appendingRemoteData = false;
      this.requestStandaloneFallback();
      return;
    }
    this.setRemoteMode("mse");
  }

  protected completeAppendAndFlush(
    sourceBuffer: SourceBuffer | null = this.sourceBuffer,
  ) {
    if (sourceBuffer !== this.sourceBuffer) {
      return;
    }
    if (this.appendingRemoteData) {
      this.appendingRemoteData = false;
      // SourceBuffer updateend means bytes were accepted, not that WebKit
      // decoded a frame. Revealing at this point can expose a permanent black
      // video on runtimes whose advertised MSE path cannot decode the stream.
      this.markRemoteReadyWhenPlayable({ fallbackOnTimeout: true });
      this.followLiveEdge();
    }
    if (this.pruneRemoteBuffer(sourceBuffer)) return;
    this.setRemoteMode("mse");
    this.flushAppendQueue();
    this.flushRemoteSlices();
  }

  protected pruneRemoteBuffer(
    sourceBuffer: SourceBuffer | null = this.sourceBuffer,
  ) {
    if (!sourceBuffer || sourceBuffer.updating || !sourceBuffer.buffered.length)
      return false;
    const start = sourceBuffer.buffered.start(0);
    const end = sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1);
    if (end - start <= 10) return false;
    try {
      sourceBuffer.remove(start, Math.max(start, end - 6));
      return true;
    } catch {
      return false;
    }
  }

  protected followLiveEdge({ force = false }: { force?: boolean } = {}) {
    // Standalone recorder blobs are already the newest independently decodable
    // segment. Seeking them to their buffered end replays only the final frames
    // and can create the small tail loop this live path is designed to avoid.
    if (!this.remoteMode.startsWith("mse")) return;
    const video = this.elements.remoteVideo;
    if (!video?.buffered?.length) return;
    const liveRange = video.buffered.length - 1;
    const adjustment = livePlaybackAdjustment({
      currentTime: video.currentTime,
      bufferedStart: video.buffered.start(liveRange),
      bufferedEnd: video.buffered.end(liveRange),
      force,
    });
    if (adjustment.seekTime !== null) video.currentTime = adjustment.seekTime;
    video.playbackRate = adjustment.playbackRate;
    if (video.paused) this.playRemoteVideo({ userInitiated: true });
  }

  protected handleSourceBufferError(
    sourceBuffer: SourceBuffer | null = this.sourceBuffer,
  ) {
    if (sourceBuffer !== this.sourceBuffer) {
      return;
    }
    this.requestStandaloneFallback();
  }

  protected prepareRemoteVideo({
    attemptPlay = false,
    markReadyOnLoad = false,
  }: {
    attemptPlay?: boolean;
    markReadyOnLoad?: boolean;
  } = {}) {
    const video = this.elements.remoteVideo;
    video.autoplay = true;
    video.loop = false;
    video.playsInline = true;
    video.controls = false;
    // Keep the element mounted for WebKit's decoder without exposing its
    // uninitialized black surface. markRemoteReady reveals it after a real
    // decoded frame (non-zero intrinsic dimensions) exists.
    video.hidden = false;
    // Unlike visibility:hidden, near-transparent mounted video continues to
    // decode on embedded WebKit while its first real frame is pending.
    video.style.opacity = "0.001";
    if (markReadyOnLoad) {
      this.markRemoteReadyWhenPlayable();
    }
    if (attemptPlay) {
      this.playRemoteVideo();
    }
  }

  markRemoteReadyWhenPlayable({
    fallbackOnTimeout = false,
  }: { fallbackOnTimeout?: boolean } = {}) {
    const video = this.elements.remoteVideo;
    const loadId = this.remoteVideoLoadId;
    if (this.remotePlayableCleanup && this.remotePlayableLoadId === loadId) {
      return;
    }
    this.clearRemotePlayableWait();
    this.remotePlayableLoadId = loadId;
    let timeout = 0;
    const cleanup = () => {
      video.removeEventListener("loadeddata", markReady);
      video.removeEventListener("canplay", markReady);
      video.removeEventListener("playing", markReady);
      video.removeEventListener("error", markError);
      window.clearTimeout(timeout);
      if (this.remotePlayableCleanup === cleanup) {
        this.remotePlayableCleanup = null;
        this.remotePlayableLoadId = -1;
      }
    };
    const markReady = () => {
      if (loadId !== this.remoteVideoLoadId) {
        cleanup();
        return;
      }
      if (hasRenderableVideoFrame(video)) {
        cleanup();
        this.markRemoteReady();
      }
    };
    const markError = () => {
      cleanup();
      if (loadId !== this.remoteVideoLoadId) {
        return;
      }
      if (fallbackOnTimeout) this.requestStandaloneFallback();
      else
        this.setState({ lastError: "receiver could not load fallback media" });
    };

    if (hasRenderableVideoFrame(video)) {
      markReady();
      return;
    }
    video.addEventListener("loadeddata", markReady);
    video.addEventListener("canplay", markReady);
    video.addEventListener("playing", markReady);
    video.addEventListener("error", markError);
    timeout = window.setTimeout(() => {
      cleanup();
      if (loadId !== this.remoteVideoLoadId) return;
      if (fallbackOnTimeout) this.requestStandaloneFallback();
      else
        this.setState({ lastError: "receiver could not decode shared media" });
    }, REMOTE_FRAME_TIMEOUT_MS);
    this.remotePlayableCleanup = cleanup;
  }

  markRemoteReady() {
    this.clearRemotePlayableWait();
    const video = this.elements.remoteVideo;
    video.hidden = false;
    this.remotePlaybackHandoff.revealVideo();
    this.playRemoteVideo();
    this.setState({
      remoteReady: true,
    });
  }

  protected playRemoteVideo({
    userInitiated = false,
  }: { userInitiated?: boolean } = {}) {
    const video = this.elements.remoteVideo;
    if (!video || (!userInitiated && this.remotePlayBlocked) || !video.paused) {
      return;
    }
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      return;
    }
    video
      .play()
      .then(() => {
        this.remotePlayBlocked = false;
        this.setState({ lastError: "" });
      })
      .catch(() => {
        this.remotePlayBlocked = true;
      });
  }

  resetRemotePlayback(
    preserveProgressiveFrame = false,
    preserveWebRtc = false,
  ) {
    this.clearRemoteGapWait();
    this.clearRemotePlayableWait();
    if (!preserveWebRtc) this.closeWebRtcViewer();
    const video = this.elements.remoteVideo;
    video.pause();
    video.hidden = true;
    video.srcObject = null;
    video.removeAttribute("src");
    this.appendQueue = [];
    this.appendingRemoteData = false;
    this.remoteStandaloneQueue = [];
    this.remoteStandaloneActive = false;
    window.clearTimeout(this.remoteStandaloneTimer);
    this.remoteStandaloneTimer = 0;
    closeMediaSource(this.mediaSource, this.sourceBuffer);
    this.mediaSource = null;
    this.sourceBuffer = null;
    this.remoteMimeType = "";
    this.remoteOpening = false;
    this.remoteMode = preserveProgressiveFrame ? "progressive-frame" : "";
    this.remotePlayBlocked = false;
    this.remoteVideoLoadId += 1;
    this.remotePlaybackHandoff.reset();
    this.jpegFrames.reset();
    this.progressiveFrames.reset({ preserveImage: preserveProgressiveFrame });
    if (this.remoteObjectUrl) {
      URL.revokeObjectURL(this.remoteObjectUrl);
      this.remoteObjectUrl = "";
    }
    if (!preserveProgressiveFrame) this.setState({ remoteReady: false });
  }

  protected clearRemotePlayableWait() {
    this.remotePlayableCleanup?.();
    this.remotePlayableCleanup = null;
    this.remotePlayableLoadId = -1;
  }

  resetRemoteSource(preserveProgressiveFrame = false) {
    this.remoteSlices.clear();
    this.nextRemoteSequence = 0;
    this.latestRemoteSequence = -1;
    this.mseDisabledForEpoch = false;
    this.mediaResyncPending = false;
    this.resetRemotePlayback(preserveProgressiveFrame);
  }

  protected setRemoteMode(mode: string) {
    this.remoteMode = mode;
  }

  /** Render a direct WebRTC stream from the peer's publisher. */
  protected applyRemoteWebRtcStream(stream: MediaStream) {
    if (this.remoteMode !== "webrtc") {
      this.remoteSlices.clear();
      this.resetRemotePlayback(false, true);
      this.setRemoteMode("webrtc");
    }
    const video = this.elements.remoteVideo;
    video.srcObject = stream;
    this.remoteVideoLoadId += 1;
    video.play().catch(() => {
      // Autoplay policies may defer playback until the user interacts.
    });
    this.markRemoteReady();
  }

  requestMediaResync() {
    if (this.mediaResyncPending || !this.acceptedSessionId) return;
    const loadId = this.remoteVideoLoadId;
    this.mediaResyncPending = true;
    void this.sendControl(
      "state",
      null,
      this.acceptedSessionId,
      "resync_required",
    ).catch(async (error: unknown) => {
      if (await this.discardStoppedRemoteFailure(loadId)) return;
      this.mediaResyncPending = false;
      this.setState({
        lastError: errorMessage(error, "media resynchronization failed"),
      });
    });
  }

  requestStandaloneFallback() {
    if (this.mediaResyncPending || !this.acceptedSessionId) return;
    const loadId = this.remoteVideoLoadId;
    this.mediaResyncPending = true;
    this.mseDisabledForEpoch = true;
    this.appendQueue = [];
    this.appendingRemoteData = false;
    this.setRemoteMode("compatibility-requested");
    this.setState({ lastError: "" });
    void this.sendControl(
      "state",
      null,
      this.acceptedSessionId,
      "standalone_required",
    ).catch(async (error: unknown) => {
      if (await this.discardStoppedRemoteFailure(loadId)) return;
      this.mediaResyncPending = false;
      this.setState({
        lastError:
          error instanceof Error
            ? error.message
            : "media compatibility request failed",
      });
    });
  }

  private async discardStoppedRemoteFailure(loadId: number): Promise<boolean> {
    const isRetired = () =>
      loadId !== this.remoteVideoLoadId || !this.acceptedSessionId;
    if (isRetired()) return true;
    const sessionId = this.acceptedSessionId;
    try {
      const result = await settleWithin(api.mediaState(), 500);
      if (isRetired()) return true;
      if (!result.timedOut) {
        if (result.value.active === false) {
          await this.reconcileServerState(result.value);
          return true;
        }
        if (
          result.value.sessionId === sessionId &&
          result.value.accepted === true &&
          result.value.remotePublishing === false
        ) {
          this.handleControl({ sessionId, event: "stop" });
          return true;
        }
      }
    } catch {
      // Preserve genuine recovery failures when authoritative state is unavailable.
    }
    return isRetired();
  }

  resetRemoteForSession() {
    this.forceStandaloneSegments = false;
    this.remotePublishing = false;
    this.remoteEpoch = 0;
    this.packetAssembler.clear();
    this.remoteSlices.clear();
    this.nextRemoteSequence = 0;
    this.resetRemoteSource();
  }
}

function canUseMediaSource(mimeType: string): boolean {
  if (
    !window.MediaSource ||
    !mimeType ||
    !MediaSource.isTypeSupported(mimeType)
  ) {
    return false;
  }
  return true;
}
