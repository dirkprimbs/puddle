// What the board needs from a paint engine. Two engines implement it: the
// watercolor simulation on the graphics card (engine.ts) and a plain canvas
// fallback for browsers without WebGL2 (simple.ts).

import type { Paper } from "../../../shared/sheet.ts";

/** One brush stamp in sheet coordinates (y down from the top). */
export interface Dab {
  x: number;
  y: number;
  r: number;
  /** brush load 0..1 (wet tools) or pressure 0..1 (pencil) */
  s: number;
  /** movement since the previous dab */
  dx: number;
  dy: number;
}

export interface Stamp {
  /** salt: the dabs are salt grains (radius = grain size, s = strength, dx = the grain's shape 0..1) */
  kind: "wet" | "pencil" | "salt";
  water: number;
  pigment: number;
  smudge: number;
  /** share of dry paint a dab picks back up (water brush) */
  scrub: number;
  /** amount of each of the 8 pigments, sums to 1 */
  mix: number[];
  dabs: Dab[];
  /** the stroke these dabs belong to (lets the simple engine build strokes up as layers) */
  stroke?: object;
  /** the tool's name, for engines that treat tools differently */
  tool?: string;
}

/** Where the sheet sits on screen: centre (tx, ty) in CSS pixels, k CSS pixels per sheet pixel, turned by angle. */
export interface SheetView {
  k: number;
  angle: number;
  tx: number;
  ty: number;
}

/** The sheet's pigment as a picture, for painters who join late. */
export interface Snapshot {
  /** size of one plane in cells */
  w: number;
  h: number;
  image: Uint8Array<ArrayBuffer>;
}

export interface PaintEngine {
  readonly kind: "gl" | "simple";
  /** simulated seconds per step() */
  readonly stepSeconds: number;
  /** true while something is wet and step() has work to do */
  readonly busy: boolean;
  stamp(st: Stamp): void;
  /** One step; boost > 1 dries faster (the host's hair dryer). */
  step(boost?: number): void;
  /** Another paper under the same painting. */
  setPaper(paper: Paper): void;
  /** Let wet paint dry quickly (catching up on history), then settle everything. */
  fastDry(): void;
  render(view: SheetView, dpr: number): void;
  clear(): void;
  toPng(): Promise<Blob>;
  /** null if this engine can't make snapshots */
  exportSnapshot(): Promise<Snapshot> | null;
  /** Replace the sheet with a snapshot. */
  loadSnapshot(s: Snapshot): Promise<void>;
  info(): Record<string, unknown>;
}
