const MAX_FRAME_BYTES = 512 * 1024;

/** Owns bounded, independently decodable JPEG previews received from peers. */
export class JpegFrameRenderer {
  private url = "";

  constructor(
    private readonly element: HTMLImageElement,
    private readonly callbacks: {
      onError: (message: string) => void;
      onReady: () => void;
    },
  ) {
    element.onload = () => {
      if (!this.url) return;
      element.hidden = false;
      callbacks.onReady();
    };
    element.onerror = () => {
      if (this.url)
        callbacks.onError("receiver could not display a screen frame");
    };
  }

  render(bytes: Uint8Array): void {
    if (!bytes.length || bytes.length > MAX_FRAME_BYTES) {
      this.callbacks.onError("receiver rejected an invalid screen frame");
      return;
    }
    const previous = this.url;
    this.url = URL.createObjectURL(
      new Blob([new Uint8Array(bytes).buffer], { type: "image/jpeg" }),
    );
    this.element.src = this.url;
    if (previous) URL.revokeObjectURL(previous);
  }

  reset(): void {
    this.element.hidden = true;
    this.element.removeAttribute("src");
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = "";
  }

  destroy(): void {
    this.reset();
    this.element.onload = null;
    this.element.onerror = null;
  }
}
