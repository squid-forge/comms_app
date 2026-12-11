/**
 * Viewing-oriented scheduler for outgoing media frames.
 *
 * Live viewers converge on complete pictures: a queued full frame (a standalone
 * segment or a canvas-resetting frame) supersedes every older queued frame,
 * because it redraws content those older items only refine. Full frames are
 * therefore always taken before refinements, and stale refinements are dropped
 * instead of being belatedly painted over newer content. Continuous WebM
 * slices are the exception: they form one loss-intolerant byte stream and keep
 * strict FIFO order, with overflow reported so the publisher can restart the
 * stream with fresh initialization data.
 */
export type MediaFrameClass = "full" | "delta" | "segment" | "stream";

export interface MediaFrameQueueItem<T> {
  sequence: number;
  mediaEpoch: number;
  frameClass: MediaFrameClass;
  payload: T;
}

export interface MediaFramePushResult {
  /** Items discarded to keep the viewer on the newest complete picture. */
  dropped: number;
  /** A continuous byte stream overflowed; the publisher must restart it. */
  streamRestartRequired: boolean;
}

export function mediaFrameClass(
  mimeType: string,
  standalone: boolean,
  fullFrame: boolean,
): MediaFrameClass {
  const essence = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (essence === "image/jpeg") return fullFrame ? "full" : "delta";
  return standalone ? "segment" : "stream";
}

export class MediaFrameQueue<T> {
  private items: MediaFrameQueueItem<T>[] = [];
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  get size(): number {
    return this.items.length;
  }

  clear(): void {
    this.items = [];
  }

  push(
    item: MediaFrameQueueItem<T>,
    capacity = this.capacity,
  ): MediaFramePushResult {
    const limit = Math.max(1, capacity);
    let dropped = 0;
    let streamRestartRequired = false;

    if (item.frameClass === "full") {
      // The new complete picture supersedes every older queued refinement or
      // complete picture. Newer deltas still refine it and stay queued.
      const before = this.items.length;
      this.items = this.items.filter(
        (queued) =>
          queued.sequence >= item.sequence || queued.frameClass === "stream",
      );
      dropped += before - this.items.length;
    } else if (
      item.frameClass === "delta" &&
      this.items.some(
        (queued) =>
          queued.frameClass === "full" && queued.sequence > item.sequence,
      )
    ) {
      // A newer complete picture already covers everything this refinement
      // would paint.
      return { dropped: dropped + 1, streamRestartRequired };
    }

    this.items.push(item);

    if (this.items.length > limit) {
      dropped += this.trimToCapacity(limit);
      if (this.items.length > limit) {
        // Only loss-intolerant stream slices can still overflow here.
        streamRestartRequired = true;
      }
    }
    return { dropped, streamRestartRequired };
  }

  take(): MediaFrameQueueItem<T> | undefined {
    return this.items.shift();
  }

  private trimToCapacity(capacity: number): number {
    let dropped = 0;
    while (this.items.length > capacity) {
      const victimIndex = this.items.findIndex(
        (queued) => queued.frameClass === "delta",
      );
      const index =
        victimIndex >= 0 ? victimIndex : this.droppablePictureIndex();
      if (index < 0) break;
      this.items.splice(index, 1);
      dropped += 1;
    }
    return dropped;
  }

  /** Oldest complete picture, but never the only remaining one. */
  private droppablePictureIndex(): number {
    const pictures = this.items
      .map((queued, index) => ({ queued, index }))
      .filter(
        ({ queued }) =>
          queued.frameClass === "full" || queued.frameClass === "segment",
      );
    if (pictures.length <= 1) return -1;
    return pictures[0]?.index ?? -1;
  }
}
