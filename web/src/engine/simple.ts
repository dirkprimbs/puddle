// The fallback for browsers that offer no WebGL2: plain 2D canvas, no
// simulation. Each stroke builds up in its own layer (so its own dabs don't
// stack up), and layers multiply onto the sheet like glazes. Paint doesn't
// run or bloom here, but strokes look like washes and everyone else still
// sees them as real watercolor.

import { SHEET_H, SHEET_W } from "../../../shared/protocol.ts";
import { PAPERS, type Paper } from "../../../shared/sheet.ts";
import { linearToSrgb, PAPER, PIGMENT_COUNT, reflectance } from "./pigments";
import { SNAPSHOT_MAX } from "./shaders";
import type { PaintEngine, SheetView, Snapshot, Stamp } from "./types";

/** How strongly a finished wash darkens the paper (0..1). */
const WASH_OPACITY = 0.7;
/** A stroke that gets no dabs for this long is baked into the sheet. */
const BAKE_AFTER_MS = 1500;

interface Layer {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  last: number;
  /** pencil marks go straight onto the sheet */
  opacity: number;
}

const make = (w: number, h: number) => {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  return { canvas, ctx: canvas.getContext("2d")! };
};

/** The colour a layer of pigment multiplies the paper by, as CSS. */
function glazeCss(mix: number[], amount: number): string {
  const R = reflectance(mix.map((m) => m * amount));
  const c = R.map((v, i) => Math.round(linearToSrgb(Math.min(1, v / PAPER[i])) * 255));
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
}

export class SimpleEngine implements PaintEngine {
  readonly kind = "simple" as const;
  readonly stepSeconds = 1 / 60;
  private screen: CanvasRenderingContext2D;
  /** paper grain, drawn once */
  private paper = make(SHEET_W, SHEET_H);
  /** everything painted so far, as a multiply layer (white = nothing) */
  private paint = make(SHEET_W, SHEET_H);
  /** paper × paint × strokes in progress */
  private sheet = make(SHEET_W, SHEET_H);
  private layers = new Map<object, Layer>();
  private dirty = true;
  private loose = {};
  private seed: number;

  constructor(
    readonly canvas: HTMLCanvasElement,
    seed: number,
    private sheetPaper: Paper = PAPERS[0],
  ) {
    this.seed = seed;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("This browser can't draw on a canvas.");
    this.screen = ctx;
    this.makePaper(seed);
    this.clear();
  }

  setPaper(paper: Paper): void {
    if (paper === this.sheetPaper) return;
    this.sheetPaper = paper;
    this.makePaper(this.seed);
    this.dirty = true;
  }

  get busy(): boolean {
    return this.layers.size > 0;
  }

  private makePaper(seed: number): void {
    // Soft grain: random noise at a few scales, blurred by scaling up.
    const { ctx } = this.paper;
    const p = this.sheetPaper.color.map((v) => Math.round(linearToSrgb(v) * 255));
    ctx.fillStyle = `rgb(${p[0]}, ${p[1]}, ${p[2]})`;
    ctx.fillRect(0, 0, SHEET_W, SHEET_H);
    let s = seed || 1;
    const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
    for (const [cell, strength] of [
      [9, 0.035],
      [4, 0.04],
      [1.5, 0.05],
    ] as const) {
      const w = Math.ceil(SHEET_W / cell), h = Math.ceil(SHEET_H / cell);
      const n = make(w, h);
      const img = n.ctx.createImageData(w, h);
      for (let i = 0; i < w * h; i++) {
        const v = rand() < 0.5 ? 0 : 255;
        img.data.set([v, v, v, Math.round(rand() * 255 * strength)], i * 4);
      }
      n.ctx.putImageData(img, 0, 0);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(n.canvas, 0, 0, SHEET_W, SHEET_H);
    }
  }

  private layerFor(st: Stamp): Layer {
    const key = st.stroke ?? this.loose;
    let l = this.layers.get(key);
    if (!l) {
      const { canvas, ctx } = make(SHEET_W, SHEET_H);
      l = { canvas, ctx, last: 0, opacity: WASH_OPACITY };
      this.layers.set(key, l);
    }
    l.last = performance.now();
    return l;
  }

  stamp(st: Stamp): void {
    if (st.tool === "water") return; // clear water carries no colour; there is nothing to move here
    this.dirty = true;
    if (st.kind === "pencil") {
      const ctx = this.paint.ctx;
      ctx.globalCompositeOperation = "multiply";
      ctx.fillStyle = glazeCss(st.mix, 0.7);
      for (const d of st.dabs) {
        ctx.globalAlpha = 0.06 + 0.16 * d.s;
        ctx.beginPath();
        ctx.arc(d.x, d.y, Math.max(0.6, d.r * 0.5), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      return;
    }
    const l = this.layerFor(st);
    const color = glazeCss(st.mix, st.pigment * st.water * 0.75);
    for (const d of st.dabs) {
      // A soft-edged disc, a little stronger towards the rim like a drying wash.
      const g = l.ctx.createRadialGradient(d.x, d.y, 0, d.x, d.y, d.r);
      const a = 0.55 + 0.45 * d.s;
      g.addColorStop(0, withAlpha(color, 0.75 * a));
      g.addColorStop(0.8, withAlpha(color, 0.9 * a));
      g.addColorStop(1, withAlpha(color, 0));
      l.ctx.fillStyle = g;
      l.ctx.beginPath();
      l.ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2);
      l.ctx.fill();
    }
  }

  step(): void {
    const now = performance.now();
    for (const [key, l] of this.layers) if (now - l.last > BAKE_AFTER_MS) this.bake(key, l);
  }

  fastDry(): void {
    for (const [key, l] of this.layers) this.bake(key, l);
  }

  private bake(key: object, l: Layer): void {
    this.glaze(this.paint.ctx, l);
    this.layers.delete(key);
    this.dirty = true;
  }

  /** Lay a stroke layer onto a canvas as a glaze: white where empty, its colour where painted. */
  private glaze(ctx: CanvasRenderingContext2D, l: Layer): void {
    ctx.globalCompositeOperation = "multiply";
    ctx.globalAlpha = l.opacity;
    ctx.drawImage(l.canvas, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
  }

  private composeSheet(): void {
    if (!this.dirty) return;
    const ctx = this.sheet.ctx;
    ctx.globalCompositeOperation = "source-over";
    ctx.drawImage(this.paper.canvas, 0, 0);
    ctx.globalCompositeOperation = "multiply";
    ctx.drawImage(this.paint.canvas, 0, 0);
    for (const l of this.layers.values()) this.glaze(ctx, l);
    ctx.globalCompositeOperation = "source-over";
    this.dirty = false;
  }

  render(view: SheetView, dpr: number): void {
    this.composeSheet();
    const ctx = this.screen;
    const W = this.canvas.width, H = this.canvas.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "rgb(219, 212, 199)";
    ctx.fillRect(0, 0, W, H);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.translate(view.tx, view.ty);
    ctx.rotate(view.angle);
    ctx.scale(view.k, view.k);
    ctx.shadowColor = "rgba(59, 53, 48, 0.22)";
    ctx.shadowBlur = 14 * dpr;
    ctx.shadowOffsetX = 6 * dpr;
    ctx.shadowOffsetY = 8 * dpr;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.sheet.canvas, -SHEET_W / 2, -SHEET_H / 2);
    ctx.shadowColor = "transparent";
  }

  clear(): void {
    const ctx = this.paint.ctx;
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, SHEET_W, SHEET_H);
    this.layers.clear();
    this.dirty = true;
  }

  async toPng(): Promise<Blob> {
    this.dirty = true;
    this.composeSheet();
    return new Promise((res, rej) => this.sheet.canvas.toBlob((b) => (b ? res(b) : rej(new Error("PNG export failed"))), "image/png"));
  }

  exportSnapshot(): null {
    return null;
  }

  /** A snapshot's pigment, turned into colour once on the CPU. */
  async loadSnapshot(s: Snapshot): Promise<void> {
    const bmp = await createImageBitmap(new Blob([s.png], { type: "image/png" }), {
      premultiplyAlpha: "none",
      colorSpaceConversion: "none",
    });
    const src = make(s.w, s.h * 3);
    src.ctx.drawImage(bmp, 0, 0);
    bmp.close();
    const px = src.ctx.getImageData(0, 0, s.w, s.h * 3).data;
    const out = make(s.w, s.h);
    const img = out.ctx.createImageData(s.w, s.h);
    const amounts = new Array(PIGMENT_COUNT).fill(0);
    const plane = s.w * s.h * 4;
    const dec = (v: number) => (v / 255) ** 2 * SNAPSHOT_MAX;
    for (let y = 0; y < s.h; y++) {
      // Planes are stored bottom row first; the canvas wants the top row first.
      const dst = (s.h - 1 - y) * s.w * 4;
      for (let x = 0; x < s.w; x++) {
        const i = (y * s.w + x) * 4;
        amounts[0] = dec(px[i]);
        amounts[1] = dec(px[i + 1]);
        amounts[2] = dec(px[i + 2]);
        amounts[3] = dec(px[plane + i]);
        amounts[4] = dec(px[plane + i + 1]);
        amounts[5] = dec(px[plane + i + 2]);
        amounts[6] = dec(px[2 * plane + i]);
        amounts[7] = dec(px[2 * plane + i + 1]);
        const R = reflectance(amounts);
        const o = dst + x * 4;
        img.data[o] = Math.round(linearToSrgb(Math.min(1, R[0] / PAPER[0])) * 255);
        img.data[o + 1] = Math.round(linearToSrgb(Math.min(1, R[1] / PAPER[1])) * 255);
        img.data[o + 2] = Math.round(linearToSrgb(Math.min(1, R[2] / PAPER[2])) * 255);
        img.data[o + 3] = 255;
      }
    }
    out.ctx.putImageData(img, 0, 0);
    this.clear();
    this.paint.ctx.imageSmoothingEnabled = true;
    this.paint.ctx.drawImage(out.canvas, 0, 0, SHEET_W, SHEET_H);
    this.dirty = true;
  }

  info(): Record<string, unknown> {
    return { kind: this.kind, strokesInProgress: this.layers.size };
  }
}

function withAlpha(rgb: string, a: number): string {
  return rgb.replace("rgb(", "rgba(").replace(")", `, ${a.toFixed(3)})`);
}
