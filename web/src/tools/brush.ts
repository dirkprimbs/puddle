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
  /** dab spacing as a fraction of the radius (default SPACING) */
  spacing?: number;
}

export const TOOLS: Record<Tool, ToolSpec> = {
  wash: { kind: "wet", radius: 22, water: 0.55, pigment: 1.6, smudge: 0.08, scrub: 0, loadHalfLife: 2500, minLoad: 0.3 },
  water: { kind: "wet", radius: 22, water: 0.6, pigment: 0, smudge: 0.6, scrub: 0.2, loadHalfLife: 1400, minLoad: 0.3 },
  pencil: { kind: "pencil", radius: 2.2, water: 0, pigment: 0.5, smudge: 0, scrub: 0, loadHalfLife: 0, minLoad: 1 },
  // A pinch of salt: each dab drops a few grains somewhere inside the brush's circle.
  salt: { kind: "salt", radius: 26, water: 0, pigment: 0, smudge: 0, scrub: 0, loadHalfLife: 0, minLoad: 1, spacing: 0.9 },
};

/** Salt: grains per dab, and their size as a share of the brush radius. */
export const SALT_GRAINS = 2;
const GRAIN_MIN = 0.3;
const GRAIN_MAX = 1.05;

/** Small seeded random numbers (mulberry32), the same in every browser. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A position as it travels on the wire (1/16 px), so sender and receivers seed alike. */
const wireCoord = (v: number) => Math.round((v + 40) * 16);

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
  /** salt: seed from where the stroke began, and how many dabs have become grains */
  private seed = 0;
  private grained = 0;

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
      this.seed = Math.imul(wireCoord(pt.x), 0x9e3779b1) ^ Math.imul(wireCoord(pt.y), 0x85ebca6b);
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
      const spacing = Math.max(0.6, this.radius(p) * (this.spec().spacing ?? SPACING));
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

  /** Salt: every dab becomes a few grains, scattered by a random sequence the stroke's start seeds. */
  private grains(dabs: Dab[]): Dab[] {
    const out: Dab[] = [];
    for (const d of dabs) {
      const rand = rng(this.seed ^ Math.imul(++this.grained, 0x27d4eb2f));
      for (let g = 0; g < SALT_GRAINS; g++) {
        const a = rand() * Math.PI * 2;
        const dist = d.r * Math.sqrt(rand()) * 0.85;
        out.push({
          x: d.x + Math.cos(a) * dist,
          y: d.y + Math.sin(a) * dist,
          // many small grains, a few big ones
          r: d.r * (GRAIN_MIN + (GRAIN_MAX - GRAIN_MIN) * rand() ** 2),
          s: 0.75 + 0.25 * rand(),
          dx: rand(),
          dy: 0,
        });
      }
    }
    return out;
  }

  stampFor(dabs: Dab[]): Stamp {
    const s = this.spec();
    if (s.kind === "salt") dabs = this.grains(dabs);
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
