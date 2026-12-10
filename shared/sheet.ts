// What a sheet's name decides, the same in every browser: its paper and the
// colours on the tray. Only erasable TypeScript.

import { seedFromSlug } from "./protocol.ts";

/** The kinds of paper surface the page can make. */
export const SURFACES = ["cold-press", "felt", "rag", "handmade", "laid"] as const;
export type Surface = (typeof SURFACES)[number];

export interface Paper {
  name: string;
  surface: Surface;
  /** relief: grain size and strength */
  grain: number;
  relief: number;
  /** paper colour, linear RGB */
  color: [number, number, number];
}

export const PAPERS: Paper[] = [
  { name: "cold-press", surface: "cold-press", grain: 1, relief: 1, color: [0.92, 0.89, 0.82] },
  { name: "rough", surface: "cold-press", grain: 1.6, relief: 1.35, color: [0.93, 0.9, 0.84] },
  { name: "smooth", surface: "cold-press", grain: 0.7, relief: 0.45, color: [0.94, 0.92, 0.87] },
  { name: "felt", surface: "felt", grain: 1, relief: 0.6, color: [0.91, 0.91, 0.89] },
  { name: "cotton rag", surface: "rag", grain: 1, relief: 1, color: [0.87, 0.85, 0.81] },
  { name: "handmade", surface: "handmade", grain: 1, relief: 1.1, color: [0.92, 0.91, 0.88] },
  { name: "laid", surface: "laid", grain: 1, relief: 0.7, color: [0.92, 0.92, 0.91] },
  { name: "cream", surface: "cold-press", grain: 1, relief: 0.9, color: [0.93, 0.86, 0.72] },
  { name: "grey", surface: "cold-press", grain: 1.1, relief: 1, color: [0.8, 0.8, 0.79] },
  { name: "blue-grey", surface: "cold-press", grain: 1, relief: 0.9, color: [0.78, 0.82, 0.86] },
];

/** Five pigments that go well together (indices into the eight on the tray). */
export const PALETTES: { name: string; pigments: number[] }[] = [
  { name: "primaries", pigments: [0, 1, 6, 3, 7] },
  { name: "spring", pigments: [0, 2, 4, 5, 6] },
  { name: "autumn", pigments: [0, 1, 3, 4, 7] },
  { name: "sea", pigments: [5, 6, 4, 0, 7] },
  { name: "rose garden", pigments: [2, 1, 4, 0, 6] },
  { name: "earth and sky", pigments: [3, 0, 5, 6, 7] },
];

function pick(slug: string, salt: number, n: number): number {
  // Mix the name's seed with a salt so paper and palette vary independently.
  let h = (seedFromSlug(slug) ^ Math.imul(salt, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) % n;
}

/** The paper and colours a sheet starts with, from its name (the host may pick others). */
export const paperIndexFor = (slug: string): number => pick(slug, 1, PAPERS.length);
export const paletteIndexFor = (slug: string): number => pick(slug, 2, PALETTES.length);
export const paperFor = (slug: string): Paper => PAPERS[paperIndexFor(slug)];
export const paletteFor = (slug: string) => PALETTES[paletteIndexFor(slug)];
