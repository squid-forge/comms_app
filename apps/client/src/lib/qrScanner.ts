import { api } from "./api";
import { grayscaleFrame, scanZoomRegion } from "./qr";

/** Resize camera and image frames for the local QR decoder. */
export function createQrScanner() {
  const canvas = document.createElement("canvas");

  return async (
    source: CanvasImageSource,
    sourceWidth: number,
    sourceHeight: number,
    zoomPercent: number,
  ): Promise<string | null> => {
    const { sx, sy, sw, sh, dx, dy, dw, dh, width, height } = scanZoomRegion(
      sourceWidth,
      sourceHeight,
      zoomPercent / 100,
    );
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("The scan canvas is unavailable");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.drawImage(source, sx, sy, sw, sh, dx, dy, dw, dh);
    const rgba = context.getImageData(0, 0, width, height).data;
    const { text } = await api.qrScan({
      width,
      height,
      pixels: grayscaleFrame(rgba, width, height),
    });
    return text;
  };
}

export function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("image failed to load"));
    image.src = url;
  });
}
