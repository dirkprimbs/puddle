// Turns pointer movement into evenly spaced dabs and knows each tool's character.
// Pure logic, no WebGL, so it can be tested and later replayed from the network.

import { SIZE_MAX, SIZE_MIN, TOOL_NAMES } from "../../../shared/protocol.ts";
import type { Dab, Stamp } from "../engine/types";

export type Tool = (typeof TOOL_NAMES)[number];
export { SIZE_MAX, SIZE_MIN };
/** Brush size as a multiple of the tool's base radius. */
export type Size = number;
/** The three size buttons: small, medium, large. */
export const SIZE_PRESETS = [0.45, 1, 2];

export function clampSize(s: number): Size {
  return Math.min(SIZE_MAX, Math.max(SIZE_MIN, s));
}

interface ToolSpec {
  kind: Stamp["kind"];
  radius: number; // base radius in sheet pixels, at size 1 and medium pressure
  water: number;
  pigment: number;
  smudge: number;
  /** share of settled (dry) paint each dab picks back up into the wet layer, at the brush centre */
  scrub: number;
  /** distance in sheet pixels over which the brush load halves; 0 = never runs dry */
  loadHalfLife: number;
  minLoad: number;
}

export const TOOLS: Record<Tool, ToolSpec> = {
  wash: { kind: "wet", radius: 22, water: 0.55, pigment: 1.6, smudge: 0.08, scrub: 0, loadHalfLife: 2500, minLoad: 0.3 },
  water: { kind: "wet", radius: 22, water: 0.6, pigment: 0, smudge: 0.6, scrub: 0.2, loadHalfLife: 1400, minLoad: 0.3 },
  pencil: { kind: "pencil", radius: 2.2, water: 0, pigment: 0.5, smudge: 0, scrub: 0, loadHalfLife: 0, minLoad: 1 },
};

/** Spacing between dabs as a fraction of the radius. */
const SPACING = 0.2;

export interface Point {
  x: number;
  y: number;
  /** 0..1; mice report 0.5 while pressed */
  p: number;
}

/**
 * The samples of one pointer event that are really new: later than `after` (the
 * newest sample already taken) and in time order.
 */
export function freshSamples<T extends { timeStamp: number }>(samples: T[], after: number): T[] {
  const out: T[] = [];
  let newest = after;
  for (const s of samples) {
    if (s.timeStamp <= after || s.timeStamp < newest) continue;
    newest = s.timeStamp;
    out.push(s);
  }
  return out;
}

export class Stroke {
  private last: Point | null = null;
  private lastDab: { x: number; y: number } | null = null;
  private carry = 0; // distance travelled since the last dab
  private travelled = 0;

  constructor(
    readonly tool: Tool,
    readonly size: Size,
    readonly mix: number[],
  ) {}

  private spec(): ToolSpec {
    return TOOLS[this.tool];
  }

  private radius(p: number): number {
    return this.spec().radius * this.size * (0.55 + 0.9 * p);
  }

  /** Brush load 1 -> minLoad as the stroke goes on: the brush runs dry. */
  load(): number {
    const s = this.spec();
    if (!s.loadHalfLife) return 1;
    return Math.max(s.minLoad, Math.pow(0.5, this.travelled / s.loadHalfLife));
  }

  /** Add a pointer position; returns the dabs it produces. */
  add(pt: Point): Dab[] {
    const dabs: Dab[] = [];
    if (!this.last) {
      this.last = pt;
      this.lastDab = { x: pt.x, y: pt.y };
      dabs.push(this.dab(pt, 0, 0));
      return dabs;
    }
    const a = this.last;
    const dx = pt.x - a.x, dy = pt.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len === 0) return dabs;
    let t = 0;
    while (true) {
      const p = a.p + (pt.p - a.p) * t;
      const spacing = Math.max(0.6, this.radius(p) * SPACING);
      const need = spacing - this.carry;
      if (t * len + need > len) {
        this.carry += len - t * len;
        break;
      }
      t += need / len;
      this.carry = 0;
      const q = { x: a.x + dx * t, y: a.y + dy * t, p: a.p + (pt.p - a.p) * t };
      this.travelled += spacing;
      const prev = this.lastDab!;
      dabs.push(this.dab(q, q.x - prev.x, q.y - prev.y));
      this.lastDab = { x: q.x, y: q.y };
    }
    this.last = pt;
    return dabs;
  }

  private dab(q: Point, dx: number, dy: number): Dab {
    const s = this.spec();
    const r = this.radius(q.p);
    // Wet tools carry the brush load (they fill up to a level, so dab spacing
    // doesn't change the amount). Pencil carries the pressure.
    const strength = s.kind === "pencil" ? q.p : this.load();
    return { x: q.x, y: q.y, r, s: strength, dx, dy };
  }

  stampFor(dabs: Dab[]): Stamp {
    const s = this.spec();
    return {
      kind: s.kind,
      water: s.water,
      pigment: s.kind === "pencil" ? s.pigment * SPACING : s.pigment,
      smudge: s.smudge,
      scrub: s.scrub,
      mix: this.mix,
      dabs,
      stroke: this,
      tool: this.tool,
    };
  }
}

/** A brush loaded with one pigment. */
export function singlePigment(index: number): number[] {
  const m = new Array(8).fill(0);
  m[index] = 1;
  return m;
}
