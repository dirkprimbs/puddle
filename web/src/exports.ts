// Taking a sheet home: a postcard (the painting with its name, date and painters)
// and the time-lapse as a video.

const FONT = `ui-rounded, "SF Pro Rounded", "Nunito", system-ui, sans-serif`;
const INK = "#3b3530";
const CARD = "#faf6ee";

/** "Mia", "Mia and Jonas", "Mia, Jonas and Priya", or the first few "and 7 others". */
export function paintedBy(names: string[], max = 8): string {
  if (!names.length) return "";
  if (names.length <= max) {
    return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  }
  const rest = names.length - max;
  return `${names.slice(0, max).join(", ")} and ${rest} ${rest === 1 ? "other" : "others"}`;
}

/** "thursday-meetup" → "Thursday meetup" */
export function sheetTitle(slug: string): string {
  const s = slug.replace(/-/g, " ");
  return s[0].toUpperCase() + s.slice(1);
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((res) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => res(null);
    img.src = src;
  });
}

/** Lines of `text` no wider than `width` in the context's current font, at most `max` lines. */
function wrap(ctx: CanvasRenderingContext2D, text: string, width: number, max: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (ctx.measureText(next).width <= width || !line) line = next;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  if (lines.length > max) {
    lines.length = max;
    lines[max - 1] += " …";
  }
  return lines;
}

export interface PostcardInfo {
  slug: string;
  names: string[];
  date: Date;
  /** the small logo, and where Puddle lives (shown on the card) */
  logoUrl: string;
  home: string;
}

/** The painting on a card, with the sheet's name, the date and who painted it. */
export async function makePostcard(painting: Blob, info: PostcardInfo): Promise<Blob> {
  const pic = await createImageBitmap(painting);
  const m = 56;
  const W = pic.width + m * 2;
  const textTop = m + pic.height + 44;
  const H = textTop + 150;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d")!;
  await document.fonts?.ready;

  ctx.fillStyle = CARD;
  ctx.fillRect(0, 0, W, H);
  ctx.save();
  ctx.shadowColor = "rgba(59, 53, 48, 0.22)";
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 4;
  ctx.drawImage(pic, m, m);
  ctx.restore();
  pic.close();

  // Right: the logo and the address.
  const logo = await loadImage(info.logoUrl);
  let right = W - m;
  ctx.fillStyle = INK;
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "right";
  ctx.globalAlpha = 0.6;
  ctx.font = `20px ${FONT}`;
  ctx.fillText(info.home, right, textTop + 92);
  ctx.globalAlpha = 1;
  if (logo) {
    const h = 64;
    const w = (logo.width / logo.height) * h;
    ctx.drawImage(logo, right - w, textTop - 6, w, h);
  }
  right -= Math.max(ctx.measureText(info.home).width, 140) + 40;

  // Left: name, date, painters.
  ctx.textAlign = "left";
  const width = right - m;
  ctx.font = `600 38px ${FONT}`;
  ctx.fillText(wrap(ctx, sheetTitle(info.slug), width, 1)[0], m, textTop + 30);
  ctx.globalAlpha = 0.7;
  ctx.font = `22px ${FONT}`;
  ctx.fillText(info.date.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" }), m, textTop + 66);
  const by = paintedBy(info.names);
  if (by) {
    wrap(ctx, `Painted by ${by}`, width, 2).forEach((line, i) => ctx.fillText(line, m, textTop + 100 + i * 30));
  }
  ctx.globalAlpha = 1;

  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("postcard export failed"))), "image/png"));
}

/** What this browser can record video as, best first; null if it can't. */
export function videoFormat(): { mime: string; ext: string } | null {
  if (typeof MediaRecorder === "undefined" || !("captureStream" in HTMLCanvasElement.prototype)) return null;
  const options = [
    { mime: "video/mp4;codecs=avc1.42E028", ext: "mp4" },
    { mime: "video/mp4", ext: "mp4" },
    { mime: "video/webm;codecs=vp9", ext: "webm" },
    { mime: "video/webm", ext: "webm" },
  ];
  return options.find((o) => MediaRecorder.isTypeSupported(o.mime)) ?? null;
}

/**
 * Records what is copied into it frame by frame. The sheet's own canvas holds
 * the whole window, so each frame the sheet's part of it is copied over.
 */
export class SheetRecorder {
  readonly canvas = document.createElement("canvas");
  private ctx: CanvasRenderingContext2D;
  private rec: MediaRecorder;
  private parts: Blob[] = [];
  private label: string;
  readonly ext: string;

  constructor(w: number, h: number, label: string, format: { mime: string; ext: string }) {
    // Video encoders want even sizes.
    this.canvas.width = Math.max(2, Math.round(w / 2) * 2);
    this.canvas.height = Math.max(2, Math.round(h / 2) * 2);
    this.ctx = this.canvas.getContext("2d", { alpha: false })!;
    this.label = label;
    this.ext = format.ext;
    const stream = this.canvas.captureStream(30);
    this.rec = new MediaRecorder(stream, { mimeType: format.mime, videoBitsPerSecond: 8_000_000 });
    this.rec.ondataavailable = (e) => e.data.size && this.parts.push(e.data);
    this.rec.start(1000);
  }

  /** Copy the sheet's part of `src` (device pixels), with a small label in the corner. */
  draw(src: CanvasImageSource, sx: number, sy: number, sw: number, sh: number): void {
    const { width: W, height: H } = this.canvas;
    this.ctx.drawImage(src, sx, sy, sw, sh, 0, 0, W, H);
    const size = Math.max(11, Math.round(H / 48));
    this.ctx.font = `${size}px ${FONT}`;
    this.ctx.textAlign = "right";
    this.ctx.textBaseline = "bottom";
    this.ctx.fillStyle = "rgba(59, 53, 48, 0.45)";
    this.ctx.fillText(this.label, W - size, H - size * 0.8);
  }

  stop(): Promise<Blob> {
    return new Promise((res) => {
      this.rec.onstop = () => res(new Blob(this.parts, { type: this.rec.mimeType }));
      this.rec.stop();
    });
  }
}

/** Hand a file to the browser's download. */
export function download(blob: Blob, name: string): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
