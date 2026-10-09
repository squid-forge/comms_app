/**
 * Push-to-record voice clips.
 *
 * Voice messages reuse the existing file-transfer path: the recorder produces a
 * small Opus `File`, which the composer attaches and sends like any other
 * file. This keeps the live media pipeline (`islands/media.ts`) unchanged and
 * avoids a new persisted media payload kind.
 */

const MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
];
const LOCALLY_GENERATED_FILE = Symbol.for(
  "secure-comms.locally-generated-file",
);

/** Pick the first recorder-supported audio MIME type, or "" if none. */
export function pickAudioMimeType(
  isSupported: (mime: string) => boolean,
): string {
  return MIME_CANDIDATES.find((candidate) => isSupported(candidate)) ?? "";
}

/** Map an audio MIME type to a file extension. */
export function audioFileExtension(mimeType: string): string {
  if (mimeType.includes("webm")) return "webm";
  if (mimeType.includes("mp4") || mimeType.includes("m4a")) return "m4a";
  if (mimeType.includes("ogg")) return "ogg";
  if (mimeType.includes("mpeg")) return "mp3";
  return "audio";
}

/** Format a millisecond duration as `m:ss`. */
export function formatClipDuration(totalMs: number): string {
  const seconds = Math.max(0, Math.floor(totalMs / 1000));
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return `${minutes}:${remainder.toString().padStart(2, "0")}`;
}

export interface VoiceRecorderOptions {
  isTypeSupported?: (mime: string) => boolean;
}

/**
 * Owns a single audio-only `MediaRecorder` session. Call `start()` to begin
 * capturing, `stop()` to finalize a `File`, or `cancel()` to discard.
 */
export class VoiceRecorder {
  private readonly isTypeSupported: (mime: string) => boolean;
  private recorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private chunks: BlobPart[] = [];
  private startedAt = 0;
  private mimeType = "";
  private captureGeneration = 0;
  private stopPromise: Promise<File | null> | null = null;
  private resolveStop: ((file: File | null) => void) | null = null;

  constructor(options: VoiceRecorderOptions = {}) {
    this.isTypeSupported =
      options.isTypeSupported ??
      ((mime: string) =>
        typeof MediaRecorder !== "undefined" &&
        MediaRecorder.isTypeSupported(mime));
  }

  get active(): boolean {
    return this.recorder !== null;
  }

  get elapsedMs(): number {
    return this.active ? Date.now() - this.startedAt : 0;
  }

  /** Begin capturing microphone audio. Rejects if capture is unavailable. */
  async start(): Promise<void> {
    if (this.recorder) return;
    if (typeof MediaRecorder === "undefined") {
      throw new Error("Voice recording is not supported on this device.");
    }
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      throw new Error("Voice recording is not supported on this device.");
    }
    const generation = ++this.captureGeneration;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (generation !== this.captureGeneration) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    let mimeType: string;
    let recorder: MediaRecorder;
    try {
      mimeType = pickAudioMimeType(this.isTypeSupported);
      recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
    } catch (error) {
      // The stream was acquired but the recorder could not be constructed with
      // the selected mime type; release the microphone immediately so it is
      // not left captured after this failure.
      stream.getTracks().forEach((track) => track.stop());
      throw error;
    }
    this.stream = stream;
    this.recorder = recorder;
    this.chunks = [];
    this.mimeType = recorder.mimeType || mimeType || "audio/webm";
    recorder.ondataavailable = (event) => {
      if (this.recorder === recorder && event.data.size > 0)
        this.chunks.push(event.data);
    };
    recorder.onerror = () => {
      if (this.recorder === recorder) this.cancel();
    };
    // OS permission revocation or device loss can stop capture without a user
    // stop action. Discard that session and release every microphone track.
    recorder.onstop = () => {
      if (this.recorder === recorder) this.cancel();
    };
    this.startedAt = Date.now();
    try {
      recorder.start();
    } catch (error) {
      this.release();
      throw error;
    }
  }

  /** Stop capturing and resolve the recorded clip as a `File` (or null). */
  stop(): Promise<File | null> {
    this.captureGeneration += 1;
    const recorder = this.recorder;
    if (!recorder) {
      this.release();
      return Promise.resolve(null);
    }
    if (this.stopPromise) return this.stopPromise;
    const promise = new Promise<File | null>((resolve) => {
      this.resolveStop = resolve;
    });
    this.stopPromise = promise;
    recorder.onstop = () => {
      const chunks = this.chunks;
      const mimeType = this.mimeType;
      const resolve = this.resolveStop;
      this.resolveStop = null;
      this.release();
      if (!chunks.length) resolve?.(null);
      else
        resolve?.(
          markFileAsLocallyGenerated(
            new File(chunks, `voice-message.${audioFileExtension(mimeType)}`, {
              type: mimeType,
              lastModified: 0,
            }),
          ),
        );
    };
    try {
      recorder.stop();
    } catch {
      this.cancel();
    }
    return promise;
  }

  /** Stop and discard the in-progress clip without producing a file. */
  cancel(): void {
    this.captureGeneration += 1;
    const recorder = this.recorder;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      try {
        recorder.stop();
      } catch {
        // Ignore — the clip is being discarded regardless.
      }
    }
    this.resolveStop?.(null);
    this.resolveStop = null;
    this.release();
  }

  private release(): void {
    if (this.recorder) {
      this.recorder.ondataavailable = null;
      this.recorder.onstop = null;
      this.recorder.onerror = null;
    }
    this.stopPromise = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.recorder = null;
    this.chunks = [];
    this.mimeType = "";
  }
}

function markFileAsLocallyGenerated(file: File): File {
  Object.defineProperty(file, LOCALLY_GENERATED_FILE, { value: true });
  return file;
}
