// Draws a notification's badge (status bar) and icon (drawer). sw.js imports it, and the app
// loads it with a script tag for its own notifications and the picker's preview, so it is a
// plain script with no imports.
(() => {
  // What each status looks like in the corner. Swap shapes, marks or colours here.
  const STATUS = {
    completed: { shape: "circle", mark: "check", color: "#22c55e" },
    failed: { shape: "square", mark: "exclamation", color: "#ef4444" },
    approval: { shape: "triangle", mark: "question", color: "#f59e0b" },
    input: { shape: "triangle", mark: "question", color: "#f59e0b" },
  };

  // Marks in a 24px box, stroked. `dy` lowers one into the wide part of a triangle.
  const MARKS = {
    check: { paths: ["M7.2 12.4l3.2 3.2 6.4-7"] },
    exclamation: { paths: ["M12 7.2v6", "M12 17h.01"] },
    question: {
      paths: ["M9.3 9.4a2.8 2.8 0 0 1 5.4 1c0 1.9-2.7 2.5-2.7 3.4", "M12 17.2h.01"],
    },
  };

  // Keep in step with T3_WORDMARK_PATH in src/components/t3WordmarkPath.ts.
  const T3_PATH =
    "M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509ZM86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z";
  const T3_BOX = { x: 15.5309, y: 37, width: 94.3941, height: 56.96 };
  const APP_ICON = "/icon-192x192.png";
  const FONT = "system-ui, -apple-system, Roboto, sans-serif";

  function drawT3(context, centerX, centerY, width) {
    const scale = width / T3_BOX.width;
    context.save();
    context.translate(centerX - width / 2, centerY - (T3_BOX.height * scale) / 2);
    context.scale(scale, scale);
    context.translate(-T3_BOX.x, -T3_BOX.y);
    // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- a canvas fill, not an array's
    context.fill(new Path2D(T3_PATH));
    context.restore();
  }

  /** Centers the text on its own ink, which `textBaseline` alone does not. */
  function drawText(context, text, centerX, centerY, size, maxWidth) {
    context.font = `700 ${size}px ${FONT}`;
    context.textAlign = "center";
    context.textBaseline = "alphabetic";
    const { actualBoundingBoxAscent: up, actualBoundingBoxDescent: down } =
      context.measureText(text);
    context.fillText(text, centerX, centerY + (up - down) / 2, maxWidth);
  }

  function drawOutline(context, art, x, y, scale, width) {
    context.save();
    context.translate(x, y);
    context.scale(scale, scale);
    context.lineWidth = width;
    context.lineCap = "round";
    context.lineJoin = "round";
    for (const path of art.outline) context.stroke(new Path2D(path));
    // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- a canvas fill, not an array's
    for (const path of art.dots ?? []) context.fill(new Path2D(path));
    context.restore();
  }

  /** The status shape of "radius" r around (cx, cy), filled with the current fill style. */
  function drawShape(context, shape, cx, cy, r) {
    context.beginPath();
    if (shape === "circle") {
      context.arc(cx, cy, r, 0, Math.PI * 2);
    } else if (shape === "square") {
      const side = r * 1.78;
      context.roundRect(cx - side / 2, cy - side / 2, side, side, r * 0.32);
    } else {
      const height = r * 1.9;
      const half = r * 1.05;
      const top = cy - height * 0.62;
      context.moveTo(cx, top);
      context.lineTo(cx + half, top + height);
      context.lineTo(cx - half, top + height);
      context.closePath();
      // The stroke rounds the corners.
      context.strokeStyle = context.fillStyle;
      context.lineWidth = r * 0.3;
      context.lineJoin = "round";
      context.stroke();
    }
    context.fill();
  }

  function drawMark(context, status, cx, cy, scale, width) {
    context.save();
    context.translate(cx, cy + (status.shape === "triangle" ? scale * 1.4 : 0));
    context.scale(scale, scale);
    context.translate(-12, -12);
    context.lineWidth = width;
    context.lineCap = "round";
    context.lineJoin = "round";
    for (const path of MARKS[status.mark].paths) context.stroke(new Path2D(path));
    context.restore();
  }

  /** White on transparent: Android keeps only the shape. */
  function drawBadge(context, art) {
    const status = STATUS[art.status];
    context.fillStyle = context.strokeStyle = "#ffffff";
    // With a status in the corner the mark shrinks toward the top left to clear it.
    if (art.outline) drawOutline(context, art, 1, 0, 3.1, 2.6);
    else if (art.letters) drawText(context, art.letters, 38, 36, 52, 74);
    else drawT3(context, 38.4, 38.4, 71.2);
    if (!status) return;
    // Cut a gap, fill the shape, then cut the mark out of it.
    context.globalCompositeOperation = "destination-out";
    drawShape(context, status.shape, 68, 68, 27);
    context.globalCompositeOperation = "source-over";
    context.fillStyle = "#ffffff";
    drawShape(context, status.shape, 68, 68, 22);
    context.globalCompositeOperation = "destination-out";
    context.strokeStyle = "#000000";
    drawMark(context, status, 68, 68, 1.6, 4);
    context.globalCompositeOperation = "source-over";
  }

  /** Null when it cannot be had; the drawing then does without it. */
  async function loadImage(url) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      return response.ok ? await createImageBitmap(await response.blob()) : null;
    } catch {
      return null;
    }
  }

  function drawDisc(context, color) {
    context.fillStyle = color;
    context.beginPath();
    context.arc(96, 96, 96, 0, Math.PI * 2);
    context.fill();
    context.fillStyle = context.strokeStyle = "#ffffff";
  }

  async function drawBase(context, art) {
    const picture = art.picture ? await loadImage(art.picture) : null;
    if (picture) {
      const side = Math.min(picture.width, picture.height);
      context.save();
      context.beginPath();
      context.arc(96, 96, 96, 0, Math.PI * 2);
      context.clip();
      context.drawImage(
        picture,
        (picture.width - side) / 2,
        (picture.height - side) / 2,
        side,
        side,
        0,
        0,
        192,
        192,
      );
      context.restore();
    } else if (art.outline) {
      drawDisc(context, art.color);
      drawOutline(context, art, 36, 36, 5, 2);
    } else if (art.letters) {
      drawDisc(context, art.color);
      drawText(context, art.letters, 96, 96, 92, 140);
    } else if (art.emoji) {
      drawDisc(context, "#e4e4e7");
      drawText(context, art.emoji, 96, 96, 112, 160);
    } else {
      const appIcon = await loadImage(APP_ICON);
      if (appIcon) {
        context.drawImage(appIcon, 0, 0, 192, 192);
      } else {
        drawDisc(context, "#2563eb");
        drawT3(context, 96, 96, 128);
      }
    }
  }

  async function drawIcon(context, art) {
    await drawBase(context, art);
    const status = STATUS[art.status];
    if (!status) return;
    context.fillStyle = "#ffffff";
    drawShape(context, status.shape, 146, 146, 38);
    context.fillStyle = status.color;
    drawShape(context, status.shape, 146, 146, 32);
    context.strokeStyle = "#ffffff";
    drawMark(context, status, 146, 146, 2.2, 3.6);
  }

  async function toDataUrl(size, draw, art) {
    const canvas = new OffscreenCanvas(size, size);
    await draw(canvas.getContext("2d"), art);
    const blob = await canvas.convertToBlob({ type: "image/png" });
    let binary = "";
    for (const byte of new Uint8Array(await blob.arrayBuffer())) {
      binary += String.fromCharCode(byte);
    }
    return `data:image/png;base64,${btoa(binary)}`;
  }

  // Oldest first, so the first key is the one to drop.
  const cache = new Map();
  const CACHE_SIZE = 32;

  /**
   * `art` is a push payload's `art`: a status, and optionally color with outline or letters, an
   * emoji, or a picture. Without any of those it draws T3.
   */
  function render(art) {
    const key = JSON.stringify(art);
    let images = cache.get(key);
    if (!images) {
      images = Promise.all([toDataUrl(96, drawBadge, art), toDataUrl(192, drawIcon, art)]).then(
        ([badge, icon]) => ({ badge, icon }),
      );
      cache.set(key, images);
      if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
      // A failure, or a picture that did not load, is tried again next time.
      images.catch(() => cache.delete(key));
      if (art.picture) void images.finally(() => cache.delete(key)).catch(() => undefined);
    }
    return images;
  }

  self.t3NotificationArt = { STATUS, render };
})();
