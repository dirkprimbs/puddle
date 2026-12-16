// The eight pigments on the tray. Each has Kubelka-Munk absorption (K) and
// scattering (S) per RGB channel, per unit of pigment. The display shader sums
// K and S over all pigments in a pixel and computes the reflectance of that
// layer over the paper, which is what makes mixes behave like paint
// (yellow + blue -> green) instead of averaging RGB.
//
// Starting values follow the measured watercolor pigments in Curtis et al.,
// "Computer-Generated Watercolor" (1997); Payne's grey is our own. Tune by eye.

export type RGB = [number, number, number];

export interface Pigment {
  name: string;
  K: RGB;
  S: RGB;
  /**
   * Granulation 0..1: how strongly the pigment's coarse particles gather in the
   * paper's dips as the wash dries, which speckles it with the grain.
   */
  gran: number;
}

export const PIGMENTS: Pigment[] = [
  { name: "Hansa yellow", K: [0.06, 0.21, 1.78], S: [0.5, 0.88, 0.009], gran: 0 },
  { name: "Cadmium red", K: [0.14, 1.08, 1.68], S: [0.77, 0.015, 0.018], gran: 0 },
  { name: "Quinacridone rose", K: [0.22, 1.47, 0.57], S: [0.05, 0.003, 0.03], gran: 0 },
  { name: "Burnt umber", K: [0.74, 1.54, 2.1], S: [0.09, 0.09, 0.004], gran: 0.7 },
  { name: "Hooker's green", K: [1.62, 0.61, 1.64], S: [0.01, 0.012, 0.003], gran: 0 },
  { name: "Cerulean blue", K: [1.52, 0.32, 0.25], S: [0.06, 0.26, 0.4], gran: 0.8 },
  { name: "French ultramarine", K: [1.3, 1.15, 0.07], S: [0.005, 0.005, 0.09], gran: 1 },
  { name: "Payne's grey", K: [1.1, 1.0, 0.85], S: [0.02, 0.02, 0.03], gran: 0 },
];

export const PIGMENT_COUNT = PIGMENTS.length; // 8: two RGBA textures

/** Paper white, slightly warm, in linear RGB. */
export const PAPER: RGB = [0.92, 0.89, 0.82];

/** Reflectance of a pigment layer (amounts per pigment) over a background. Linear RGB. */
export function reflectance(amounts: number[], background: RGB = PAPER): RGB {
  const out: RGB = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    let K = 1e-5;
    let S = 1e-4;
    for (let i = 0; i < PIGMENT_COUNT; i++) {
      K += (amounts[i] ?? 0) * PIGMENTS[i].K[ch];
      S += (amounts[i] ?? 0) * PIGMENTS[i].S[ch];
    }
    out[ch] = kmLayer(K, S, background[ch]);
  }
  return out;
}

/** Kubelka-Munk reflectance of a layer of thickness 1 over background reflectance Rg. */
export function kmLayer(K: number, S: number, Rg: number): number {
  const a = 1 + K / S;
  const b = Math.sqrt(a * a - 1);
  const c = 1 / Math.tanh(Math.max(b * S, 1e-4));
  return (1 - Rg * (a - b * c)) / (a - Rg + b * c);
}

export function linearToSrgb(x: number): number {
  const v = Math.min(1, Math.max(0, x));
  return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

/** CSS color of a single pigment at a given amount over paper, for swatches. */
export function swatchCss(index: number, amount = 0.8): string {
  const amounts = new Array(PIGMENT_COUNT).fill(0);
  amounts[index] = amount;
  const [r, g, b] = reflectance(amounts).map((v) => Math.round(linearToSrgb(v) * 255));
  return `rgb(${r}, ${g}, ${b})`;
}

/** GLSL constants for the simulation: each pigment's granulation, as two vec4s (pigments 0-3, 4-7). */
export function glslGranulation(): string {
  const g = PIGMENTS.map((p) => p.gran.toFixed(3));
  return `const vec4 GRAN_A = vec4(${g.slice(0, 4).join(", ")});\nconst vec4 GRAN_B = vec4(${g.slice(4, 8).join(", ")});`;
}

/** GLSL constant arrays for the display shader. */
export function glslPigmentArrays(): string {
  const v = (c: RGB) => `vec3(${c.map((x) => x.toFixed(4)).join(", ")})`;
  return [
    `const vec3 PIG_K[${PIGMENT_COUNT}] = vec3[](${PIGMENTS.map((p) => v(p.K)).join(", ")});`,
    `const vec3 PIG_S[${PIGMENT_COUNT}] = vec3[](${PIGMENTS.map((p) => v(p.S)).join(", ")});`,
    `const vec3 PAPER = ${v(PAPER)};`,
  ].join("\n");
}
