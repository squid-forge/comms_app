import { beforeEach, describe, expect, it } from "vitest";
import { waitFor } from "@testing-library/svelte";
import type { MediaView, ShareOptions } from "../lib/types";
import {
  createPipeline,
  FakeRecorder,
  FakeStream,
  FakeTrack,
  mocks,
  setupMediaHarness,
} from "../test/mediaHarness";

const screenShare: ShareOptions = {
  screen: true,
  camera: false,
  microphone: false,
  systemAudio: false,
  quality: "balanced",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function stream(track: FakeTrack): MediaStream {
  return new FakeStream([track]) as unknown as MediaStream;
}

describe("capture permission lifecycle", () => {
  beforeEach(setupMediaHarness);

  it("releases microphone access even if its recorder cannot stop", async () => {
    const microphone = new FakeTrack("audio");
    mocks.openUserCapture.mockResolvedValue(stream(microphone));
    const { pipeline } = createPipeline([]);
    try {
      await pipeline.startCapture({
        ...screenShare,
        screen: false,
        microphone: true,
      });
      const recorder = FakeRecorder.instances.at(-1)!;
      expect(recorder).toBeDefined();
      recorder.stop = () => {
        throw new Error("source permission revoked");
      };
      await pipeline.stopStreaming();
      expect(microphone.readyState).toBe("ended");
    } finally {
      pipeline.destroy();
    }
  });

  it("releases screen tracks granted after sharing was stopped", async () => {
    const permission = deferred<MediaStream>();
    const track = new FakeTrack("video");
    mocks.openScreenCapture.mockReturnValue(permission.promise);
    const patches: Partial<MediaView>[] = [];
    const { pipeline } = createPipeline(patches);
    try {
      const starting = pipeline.startCapture(screenShare);
      await pipeline.stopStreaming();
      permission.resolve(stream(track));
      await starting;
      expect(track.readyState).toBe("ended");
      expect(mocks.mediaControl).not.toHaveBeenCalledWith(
        expect.objectContaining({ event: "start" }),
      );
      expect(patches.at(-1)?.localStream).toBeNull();
    } finally {
      pipeline.destroy();
    }
  });

  it("releases microphone tracks granted after a pipeline is destroyed", async () => {
    const permission = deferred<MediaStream>();
    const screen = new FakeTrack("video");
    const microphone = new FakeTrack("audio");
    mocks.openScreenCapture.mockResolvedValue(stream(screen));
    mocks.openUserCapture.mockReturnValue(permission.promise);
    const { pipeline } = createPipeline([]);
    const starting = pipeline.startCapture({
      ...screenShare,
      microphone: true,
    });
    await waitFor(() => expect(mocks.openUserCapture).toHaveBeenCalled());
    pipeline.destroy();
    permission.resolve(stream(microphone));
    await starting;
    expect(screen.readyState).toBe("ended");
    expect(microphone.readyState).toBe("ended");
    expect(FakeRecorder.instances).toHaveLength(0);
    expect(mocks.mediaControl).not.toHaveBeenCalled();
  });

  it.each(["resolve", "reject"] as const)(
    "a replaced permission prompt cannot %s into the current capture",
    async (outcome) => {
      const permission = deferred<MediaStream>();
      const staleTrack = new FakeTrack("video");
      const currentTrack = new FakeTrack("video");
      mocks.openScreenCapture
        .mockReturnValueOnce(permission.promise)
        .mockResolvedValueOnce(stream(currentTrack));
      const patches: Partial<MediaView>[] = [];
      const { pipeline } = createPipeline(patches);
      try {
        const stale = pipeline.startCapture(screenShare);
        await pipeline.startCapture(screenShare);
        const calls = mocks.mediaControl.mock.calls.length;
        if (outcome === "resolve") permission.resolve(stream(staleTrack));
        else permission.reject(new Error("earlier permission denied"));
        await stale;
        expect(currentTrack.readyState).toBe("live");
        if (outcome === "resolve") expect(staleTrack.readyState).toBe("ended");
        expect(mocks.mediaControl).toHaveBeenCalledTimes(calls);
        expect(patches.at(-1)?.callState).toBe("streaming");
      } finally {
        pipeline.destroy();
      }
    },
  );

  it("a late stop response cannot clear a newer capture", async () => {
    const stopped = deferred<unknown>();
    mocks.mediaControl.mockImplementation((input: unknown) =>
      (input as { event: string }).event === "stop"
        ? stopped.promise
        : Promise.resolve({ accepted: true }),
    );
    mocks.openScreenCapture.mockImplementation(() =>
      Promise.resolve(stream(new FakeTrack("video"))),
    );
    const patches: Partial<MediaView>[] = [];
    const { pipeline } = createPipeline(patches);
    try {
      await pipeline.startCapture(screenShare);
      const stopping = pipeline.stopStreaming();
      await pipeline.startCapture(screenShare);
      stopped.resolve({ accepted: true });
      await stopping;
      expect(patches.at(-1)?.callState).toBe("streaming");
      expect(patches.at(-1)?.localStream).toBeTruthy();
    } finally {
      pipeline.destroy();
    }
  });

  it("a late start response cannot stop a replacement capture", async () => {
    const authorized = deferred<unknown>();
    mocks.mediaControl.mockReturnValueOnce(authorized.promise);
    mocks.openScreenCapture.mockImplementation(() =>
      Promise.resolve(stream(new FakeTrack("video"))),
    );
    const patches: Partial<MediaView>[] = [];
    const { pipeline } = createPipeline(patches);
    try {
      const starting = pipeline.startCapture(screenShare);
      await waitFor(() => expect(mocks.mediaControl).toHaveBeenCalledTimes(1));
      await pipeline.startCapture(screenShare);
      authorized.resolve({ accepted: true });
      await starting;
      expect(mocks.mediaControl).not.toHaveBeenCalledWith(
        expect.objectContaining({ event: "stop" }),
      );
      expect(patches.at(-1)?.callState).toBe("streaming");
    } finally {
      pipeline.destroy();
    }
  });

  it("a failed quality change cannot tear down a replacement capture", async () => {
    const authorized = deferred<unknown>();
    mocks.openScreenCapture.mockImplementation(() =>
      Promise.resolve(stream(new FakeTrack("video"))),
    );
    const patches: Partial<MediaView>[] = [];
    const { pipeline } = createPipeline(patches);
    try {
      await pipeline.startCapture(screenShare);
      mocks.mediaControl.mockReturnValueOnce(authorized.promise);
      const updating = pipeline.updateQuality("high");
      await pipeline.startCapture(screenShare);
      const replacement = patches.at(-1)?.localStream;
      authorized.reject(new Error("earlier quality change rejected"));
      await expect(updating).resolves.toBeUndefined();
      expect(replacement?.getVideoTracks()[0]?.readyState).toBe("live");
      expect(patches.at(-1)?.callState).toBe("streaming");
      expect(patches.at(-1)?.localStream).toBe(replacement);
    } finally {
      pipeline.destroy();
    }
  });
});
