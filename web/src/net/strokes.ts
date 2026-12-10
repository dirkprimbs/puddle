// Strokes between browsers: packing your own pointer path into chunks, and
// replaying everyone else's through the same brush logic at its original pace.

import { encodeStroke, TOOL_NAMES, type StampedChunk, type StrokePoint } from "../../../shared/protocol.ts";
import type { PaintEngine } from "../engine/types";
import { singlePigment, Stroke, type Tool } from "../tools/brush";

const FLUSH_MS = 50;
/** Remote strokes play this far behind real time, which hides network jitter. */
const JITTER_MS = 120;

export const toolIndex = (t: Tool) => TOOL_NAMES.indexOf(t);

/** Collects one local stroke's points and hands out chunks to send. */
export class OutgoingStroke {
  readonly id = (Math.random() * 0xffffffff) >>> 0;
  private points: StrokePoint[] = [];
  private started = false;
  private ended = false;
  private sentEnd = false;
  private t0 = performance.now();
  private lastFlush = 0;
  readonly tool: Tool;
  readonly pigment: number;
  readonly size: number;

  constructor(tool: Tool, pigment: number, size: number) {
    this.tool = tool;
    this.pigment = pigment;
    this.size = size;
  }

  /** Record a point; returns it with its time, as the others will receive it. */
  add(x: number, y: number, p: number): StrokePoint {
    const pt = { x, y, p, t: Math.min(65535, Math.round(performance.now() - this.t0)) };
    this.points.push(pt);
    return pt;
  }

  end(): void {
    this.ended = true;
  }

  /** true once the final chunk has been handed out */
  get done(): boolean {
    return this.sentEnd;
  }

  /** Chunks due now: every 50 ms, when 150 points are waiting, or at the end. */
  flush(now: number): Uint8Array<ArrayBuffer>[] {
    if (this.sentEnd) return [];
    const due = this.ended || now - this.lastFlush >= FLUSH_MS || this.points.length >= 150;
    if (!due || (!this.points.length && !this.ended)) return [];
    const out: Uint8Array<ArrayBuffer>[] = [];
    do {
      const pts = this.points.splice(0, 200);
      out.push(
        encodeStroke({
          strokeId: this.id,
          start: !this.started,
          end: this.ended && this.points.length === 0,
          tool: toolIndex(this.tool),
          pigment: this.pigment,
          size: this.size,
          points: pts,
        }),
      );
      this.started = true;
    } while (this.points.length);
    if (this.ended) this.sentEnd = true;
    this.lastFlush = now;
    return out;
  }
}

interface Playing {
  stroke: Stroke;
  queue: StrokePoint[];
  /** local time at which the stroke's t = 0 plays */
  base: number;
  ended: boolean;
  lastSeen: number;
}

/** Plays other painters' strokes. */
export class RemoteStrokes {
  private playing = new Map<string, Playing>();
  /** our own stroke ids, so our strokes coming back in history aren't painted twice */
  readonly mine = new Set<number>();
  private engine: PaintEngine;

  constructor(engine: PaintEngine) {
    this.engine = engine;
  }

  private entry(c: StampedChunk, now: number): Playing {
    const key = `${c.clientId}:${c.strokeId}`;
    let p = this.playing.get(key);
    if (!p) {
      const tool = TOOL_NAMES[c.tool];
      p = {
        stroke: new Stroke(tool, c.size, singlePigment(c.pigment)),
        queue: [],
        base: now + JITTER_MS - (c.points[0]?.t ?? 0),
        ended: false,
        lastSeen: now,
      };
      this.playing.set(key, p);
    }
    return p;
  }

  /** A live chunk: queue it to play at its own pace. */
  receive(c: StampedChunk, now: number): void {
    if (this.mine.has(c.strokeId)) return;
    const p = this.entry(c, now);
    p.queue.push(...c.points);
    p.ended ||= c.end;
    p.lastSeen = now;
  }

  /** A chunk from history: paint it right away. */
  replay(c: StampedChunk): void {
    if (this.mine.has(c.strokeId)) return;
    const p = this.entry(c, 0);
    this.paint(p, c.points);
    if (c.end) this.playing.delete(`${c.clientId}:${c.strokeId}`);
  }

  /** true while other painters' strokes are still being played */
  get busy(): boolean {
    return this.playing.size > 0;
  }

  /** Forget strokes still playing (the sheet was cleared). */
  reset(): void {
    this.playing.clear();
  }

  /** Play whatever is due. */
  tick(now: number): void {
    for (const [key, p] of this.playing) {
      let n = 0;
      while (n < p.queue.length && p.base + p.queue[n].t <= now) n++;
      // A stroke that stalled (painter vanished mid-stroke) is finished off.
      if (now - p.lastSeen > 5000) n = p.queue.length;
      if (n) this.paint(p, p.queue.splice(0, n));
      if ((p.ended && p.queue.length === 0) || now - p.lastSeen > 5000) this.playing.delete(key);
    }
  }

  private paint(p: Playing, points: StrokePoint[]): void {
    for (const pt of points) {
      const dabs = p.stroke.add(pt);
      if (dabs.length) this.engine.stamp(p.stroke.stampFor(dabs));
    }
  }
}
