import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaView } from "../lib/types";
import {
  createPipeline,
  FakeRecorder,
  FakeStream,
  FakeTrack,
  mocks,
  remoteStartControl,
  setupMediaHarness,
} from "../test/mediaHarness";

function deferred() {
  let resolve!: (value?: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function control(event: string) {
  return {
    kind: "iroh_media_control",
    control: { sessionId: "media-session", event },
  };
}

async function sharing(patches: Partial<MediaView>[]) {
  const track = new FakeTrack("video");
  mocks.openScreenCapture.mockResolvedValue(
    new FakeStream([track]) as unknown as MediaStream,
  );
  mocks.openUserCapture.mockResolvedValue(
    new FakeStream([new FakeTrack("audio")]) as unknown as MediaStream,
  );
  const result = createPipeline(patches);
  await result.pipeline.startCapture({
    screen: true,
    camera: false,
    microphone: true,
    systemAudio: false,
    quality: "balanced",
  });
  return { ...result, track };
}

describe("media shutdown with requests in flight", () => {
  beforeEach(setupMediaHarness);

  it.each(["local-stop", "local-hangup", "peer-hangup"])(
    "ignores a late packet failure after %s",
    async (ending) => {
      const patches: Partial<MediaView>[] = [];
      const { pipeline, track } = await sharing(patches);
      const request = deferred();
      mocks.mediaPacketBatch.mockReturnValueOnce(request.promise);
      FakeRecorder.instances.at(-1)?.emitData(new Blob(["frame"]));
      await vi.waitFor(() =>
        expect(mocks.mediaPacketBatch).toHaveBeenCalledOnce(),
      );
      if (ending === "local-stop") await pipeline.stopStreaming();
      else if (ending === "local-hangup") await pipeline.hangup();
      else pipeline.handlePayload(control("hangup"));
      const settled = pipeline.drainMediaSendQueue();
      request.reject(
        new Error("media packet does not match the active session"),
      );
      await settled;
      expect(track.readyState).toBe("ended");
      expect(patches.some((patch) => Boolean(patch.lastError))).toBe(false);
      expect(patches.at(-1)?.callState).toBe(
        ending === "local-stop" ? "connected" : "idle",
      );
      pipeline.destroy();
    },
  );

  it("reconciles a Rust-confirmed hangup before its browser event arrives", async () => {
    const patches: Partial<MediaView>[] = [];
    const { pipeline, track } = await sharing(patches);
    const request = deferred();
    mocks.mediaPacketBatch.mockReturnValueOnce(request.promise);
    mocks.mediaState.mockResolvedValueOnce({ active: false });
    FakeRecorder.instances.at(-1)?.emitData(new Blob(["frame"]));
    await vi.waitFor(() =>
      expect(mocks.mediaPacketBatch).toHaveBeenCalledOnce(),
    );
    const settled = pipeline.drainMediaSendQueue();
    request.reject(new Error("media session is closed"));
    await settled;
    expect(track.readyState).toBe("ended");
    expect(patches.at(-1)?.callState).toBe("idle");
    expect(patches.some((patch) => Boolean(patch.lastError))).toBe(false);
    pipeline.destroy();
  });

  it("still reports packet failures for a live session", async () => {
    const patches: Partial<MediaView>[] = [];
    const { pipeline, track } = await sharing(patches);
    mocks.mediaPacketBatch.mockRejectedValueOnce(new Error("route timeout"));
    FakeRecorder.instances.at(-1)?.emitData(new Blob(["frame"]));
    await vi.waitFor(() =>
      expect(mocks.mediaPacketBatch).toHaveBeenCalledOnce(),
    );
    await pipeline.drainMediaSendQueue();
    expect(track.readyState).toBe("live");
    expect(patches.some((patch) => patch.lastError === "route timeout")).toBe(
      true,
    );
    pipeline.destroy();
  });

  it("bounds the closed-session check when the local service stops responding", async () => {
    vi.useFakeTimers();
    try {
      const patches: Partial<MediaView>[] = [];
      const { pipeline } = await sharing(patches);
      mocks.mediaPacketBatch.mockRejectedValueOnce(new Error("route timeout"));
      mocks.mediaState.mockReturnValueOnce(new Promise(() => {}));
      FakeRecorder.instances.at(-1)?.emitData(new Blob(["frame"]));
      await vi.advanceTimersByTimeAsync(0);
      const settled = pipeline.drainMediaSendQueue();
      await vi.advanceTimersByTimeAsync(500);
      await settled;
      expect(patches.some((patch) => patch.lastError === "route timeout")).toBe(
        true,
      );
      pipeline.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not send remaining packet batches after a peer hangup", async () => {
    const { pipeline } = await sharing([]);
    const request = deferred();
    mocks.mediaPacketBatch.mockReturnValueOnce(request.promise);
    FakeRecorder.instances
      .at(-1)
      ?.emitData(new Blob([new Uint8Array(120_000)]));
    await vi.waitFor(() =>
      expect(mocks.mediaPacketBatch).toHaveBeenCalledOnce(),
    );
    pipeline.handlePayload(control("hangup"));
    const settled = pipeline.drainMediaSendQueue();
    request.resolve();
    await settled;
    expect(mocks.mediaPacketBatch).toHaveBeenCalledOnce();
    pipeline.destroy();
  });

  it.each(["resync", "fallback"])(
    "ignores a late %s error after remote stop",
    async (recovery) => {
      const patches: Partial<MediaView>[] = [];
      const { pipeline } = createPipeline(patches);
      pipeline.handlePayload(remoteStartControl());
      const request = deferred();
      mocks.mediaControl.mockReturnValueOnce(request.promise);
      if (recovery === "resync") pipeline.requestMediaResync();
      else pipeline.requestStandaloneFallback();
      pipeline.handlePayload(control("stop"));
      request.reject(new Error("remote media publishing has stopped"));
      await Promise.resolve();
      await Promise.resolve();
      expect(patches.some((patch) => Boolean(patch.lastError))).toBe(false);
      pipeline.destroy();
    },
  );

  it("closes locally before hangup delivery and preserves a replacement invitation", async () => {
    const patches: Partial<MediaView>[] = [];
    const { pipeline, track } = await sharing(patches);
    const request = deferred();
    mocks.mediaControl.mockReturnValueOnce(request.promise);
    const ending = pipeline.hangup();
    expect(track.readyState).toBe("ended");
    expect(patches.at(-1)?.callState).toBe("idle");
    pipeline.handlePayload({
      kind: "iroh_media_control",
      control: { sessionId: "next-session", event: "invite" },
    });
    request.resolve();
    await ending;
    expect(patches.at(-1)?.callState).toBe("incoming");
    pipeline.destroy();
  });

  it("does not restore reconnecting state after an immediate hangup", async () => {
    const patches: Partial<MediaView>[] = [];
    const { pipeline } = createPipeline(patches);
    await pipeline.hangup();
    expect(patches.at(-1)).toMatchObject({ callState: "idle", lastError: "" });
    pipeline.destroy();
  });

  it("updates stopped controls before peer delivery finishes", async () => {
    const patches: Partial<MediaView>[] = [];
    const { pipeline, track } = await sharing(patches);
    const request = deferred();
    mocks.mediaControl.mockReturnValueOnce(request.promise);
    const stopping = pipeline.stopStreaming();
    expect(track.readyState).toBe("ended");
    expect(patches.at(-1)).toMatchObject({
      callState: "connected",
      localStream: null,
      screenEnabled: false,
    });
    pipeline.handlePayload(control("hangup"));
    request.reject(new Error("session already ended"));
    await stopping;
    expect(patches.at(-1)).toMatchObject({ callState: "idle", lastError: "" });
    pipeline.destroy();
  });

  it.each(["resync", "fallback"])(
    "reconciles peer stop before its event when %s fails",
    async (recovery) => {
      const patches: Partial<MediaView>[] = [];
      const { pipeline, track } = await sharing(patches);
      pipeline.handlePayload(remoteStartControl());
      mocks.mediaState.mockResolvedValueOnce({
        active: true,
        sessionId: "media-session",
        accepted: true,
        remotePublishing: false,
        localPublishing: true,
      });
      mocks.mediaControl.mockRejectedValueOnce(
        new Error("peer stopped publishing"),
      );
      if (recovery === "resync") pipeline.requestMediaResync();
      else pipeline.requestStandaloneFallback();
      await vi.waitFor(() =>
        expect(patches.at(-1)?.remoteScreenEnabled).toBe(false),
      );
      expect(track.readyState).toBe("live");
      expect(patches.at(-1)?.callState).toBe("streaming");
      expect(patches.some((patch) => Boolean(patch.lastError))).toBe(false);
      pipeline.destroy();
    },
  );

  it("reconciles a receiver recovery failure after a Rust-confirmed hangup", async () => {
    const patches: Partial<MediaView>[] = [];
    const { pipeline } = createPipeline(patches);
    pipeline.handlePayload(remoteStartControl());
    mocks.mediaState.mockResolvedValueOnce({ active: false });
    mocks.mediaControl.mockRejectedValueOnce(new Error("session closed"));
    pipeline.requestMediaResync();
    await vi.waitFor(() => expect(patches.at(-1)?.callState).toBe("idle"));
    expect(patches.some((patch) => Boolean(patch.lastError))).toBe(false);
    pipeline.destroy();
  });

  it("retains live recovery errors after a bounded state check", async () => {
    vi.useFakeTimers();
    try {
      const patches: Partial<MediaView>[] = [];
      const { pipeline } = createPipeline(patches);
      pipeline.handlePayload(remoteStartControl());
      mocks.mediaState.mockReturnValueOnce(new Promise(() => {}));
      mocks.mediaControl.mockRejectedValueOnce(
        new Error("recovery route timeout"),
      );
      pipeline.requestMediaResync();
      await vi.advanceTimersByTimeAsync(500);
      expect(patches.at(-1)?.lastError).toBe("recovery route timeout");
      pipeline.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a restart rejection after the peer has hung up", async () => {
    const patches: Partial<MediaView>[] = [];
    const { pipeline } = await sharing(patches);
    const request = deferred();
    mocks.mediaControl.mockReturnValueOnce(request.promise);
    pipeline.handlePayload({
      kind: "iroh_media_control",
      control: {
        sessionId: "media-session",
        event: "state",
        error: "resync_required",
      },
    });
    const restarting = pipeline.restartRecorderForPeer();
    pipeline.handlePayload(control("hangup"));
    request.reject(new Error("media session is no longer active"));
    await expect(restarting).rejects.toThrow(
      "media session is no longer active",
    );
    await Promise.resolve();
    expect(patches.some((patch) => Boolean(patch.lastError))).toBe(false);
    pipeline.destroy();
  });
});
