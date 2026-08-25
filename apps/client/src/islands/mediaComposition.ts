export function streamVideo(stream: MediaStream | null): HTMLVideoElement {
  const video = document.createElement("video");
  video.srcObject = stream ?? null;
  video.muted = true;
  video.playsInline = true;
  video.tabIndex = -1;
  video.setAttribute("aria-hidden", "true");
  // WebKitGTK may not decode a MediaStream attached only to a detached video.
  // Keep compositor inputs mounted in a visually inert 1px layer.
  Object.assign(video.style, {
    position: "fixed",
    inset: "0 auto auto 0",
    width: "1px",
    height: "1px",
    opacity: "0.001",
    pointerEvents: "none",
    zIndex: "-1",
  });
  document.body.append(video);
  video.play().catch(() => {});
  return video;
}

export function drawContain(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  x: number,
  y: number,
  width: number,
  height: number,
) {
  const sourceRatio =
    (video.videoWidth || width) / (video.videoHeight || height);
  const targetRatio = width / height;
  let drawW = width;
  let drawH = height;
  if (sourceRatio > targetRatio) {
    drawH = Math.round(width / sourceRatio);
  } else {
    drawW = Math.round(height * sourceRatio);
  }
  ctx.drawImage(
    video,
    x + (width - drawW) / 2,
    y + (height - drawH) / 2,
    drawW,
    drawH,
  );
}

export function drawCover(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  x: number,
  y: number,
  width: number,
  height: number,
) {
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, 8);
  ctx.clip();
  drawContain(ctx, video, x, y, width, height);
  ctx.restore();
}
