// GLSL for the watercolor simulation. Simulation passes run at the simulation
// resolution (the sheet's, or half of it on slow devices) and read neighbours
// with texelFetch. y = 0 is the bottom row. Passes are drawn as quads over the
// tiles that are wet, so dry paper costs nothing.
//
// Fields (32-bit floats, or 16-bit on devices that can only render those):
//   W      R      water on the paper
//   wetA/B RGBA   pigment suspended in the water (8 pigments)
//   dryA/B RGBA   pigment settled into the paper (and pencil)
//   paper  RGBA16F r = surface height 0..1 (grain), fixed per sheet
//   salt   R      salt crystals lying in the wet paint (0 where there are none)

import { glslGranulation, glslPigmentArrays } from "./pigments";

export const MAX_DABS = 24;

const HEADER = `#version 300 es
precision highp float;
precision highp int;
`;

/** Vertex shader for everything: quads in clip space, from a buffer. */
export const QUAD_VS = `#version 300 es
layout(location = 0) in vec2 aPos;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

/**
 * Stochastic rounding for 16-bit fields: a value nudged by up to half a step
 * of its own precision rounds up or down by chance, so tiny per-step changes
 * (evaporation, settling) still add up correctly on average.
 */
const DITHER = `
uniform float uDither;
uniform float uDitherBias; // -0.5 where the GPU rounds to nearest, 0 where it truncates
uniform float uSeed;
float hash13(vec3 p3) {
  p3 = fract(p3 * 0.1031);
  p3 += dot(p3, p3.zyx + 31.32);
  return fract((p3.x + p3.y) * p3.z);
}
float dith(float v, float r) {
  if (uDither == 0.0 || v == 0.0) return v;
  return v + sign(v) * (r + uDitherBias) * exp2(floor(log2(abs(v))) - 10.0);
}
vec4 dith4(vec4 v, float r) {
  return vec4(dith(v.x, r), dith(v.y, fract(r + 0.37)), dith(v.z, fract(r + 0.61)), dith(v.w, fract(r + 0.83)));
}
float rnd(float salt) {
  return hash13(vec3(gl_FragCoord.xy, uSeed * 97.0 + salt));
}
`;

export const PAPER_FS = `${HEADER}
uniform float uSeed;
uniform float uScale; // simulation cells per sheet pixel: 1 or 0.5
uniform float uGrain; // size of the paper's texture: 1 cold-press, more is rougher
uniform float uSurface; // 0 cold-press, 1 felt, 2 cotton rag, 3 handmade, 4 laid
out vec4 o; // r: height, g: dark flecks in the paper (0 none)

float hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031 + uSeed);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x),
             mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
}
float worley(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  float d = 1.0;
  for (int y = -1; y <= 1; y++)
  for (int x = -1; x <= 1; x++) {
    vec2 g = vec2(x, y);
    vec2 r = g + vec2(hash(i + g), hash(i + g + 17.31)) - f;
    d = min(d, dot(r, r));
  }
  return sqrt(d);
}
// Cold-press: rounded bumps, a finer tooth on top, slow cockling underneath.
float coldPress(vec2 p) {
  float bumps = 1.0 - worley(p / 7.5);
  float tooth = vnoise(p / 1.7) * 0.6 + vnoise(p / 3.3) * 0.4;
  float felt = vnoise(vec2(p.x / 26.0, p.y / 5.0)) * 0.5 + vnoise(vec2(p.x / 6.0, p.y / 22.0)) * 0.5;
  float cockle = vnoise(p / 170.0);
  return bumps * 0.5 + tooth * 0.22 + felt * 0.13 + cockle * 0.15;
}
// Felt: soft mottling drawn out along the sheet's height, as the felt left it.
float felt(vec2 p) {
  float streaks = vnoise(vec2(p.x / 9.0, p.y / 34.0)) * 0.4 + vnoise(vec2(p.x / 20.0, p.y / 70.0)) * 0.25;
  float tooth = vnoise(vec2(p.x / 2.5, p.y / 6.0)) * 0.14 + vnoise(p / 1.6) * 0.1;
  return streaks + tooth + vnoise(p / 170.0) * 0.11;
}
// Cotton rag: a soft tooth with fibres lying every which way on top.
float rag(vec2 p) {
  float base = (1.0 - worley(p / 6.0)) * 0.24 + vnoise(p / 2.0) * 0.16 + vnoise(p / 4.0) * 0.14 + vnoise(p / 12.0) * 0.12 + vnoise(p / 160.0) * 0.1;
  float f = 0.0;
  vec2 cell = floor(p / 22.0);
  for (int y = -1; y <= 1; y++)
  for (int x = -1; x <= 1; x++)
  for (int k = 0; k < 3; k++) {
    vec2 g = cell + vec2(x, y);
    vec2 s = g * 1.37 + float(k) * 7.13;
    vec2 c = (g + vec2(hash(s), hash(s + 3.1))) * 22.0;
    float ang = hash(s + 5.7) * 3.14159;
    vec2 dir = vec2(cos(ang), sin(ang));
    float len = 3.0 + hash(s + 9.2) * 10.0;
    vec2 d = p - c;
    float t = clamp(dot(d, dir), -len, len);
    // a gentle bend, so fibres aren't ruler-straight
    vec2 q = d - dir * t - vec2(-dir.y, dir.x) * (t * t / len) * (hash(s + 2.2) - 0.5) * 0.25;
    float width = 0.8 + hash(s + 1.9) * 0.9;
    float along = 1.0 - smoothstep(len * 0.6, len, abs(t));
    f = max(f, (1.0 - smoothstep(0.0, width, length(q))) * along * (0.5 + 0.5 * hash(s + 4.4)));
  }
  return base + f * 0.24;
}
// Handmade: a coarse, granular tooth...
float handmade(vec2 p) {
  return (1.0 - worley(p / 3.2)) * 0.34 + (1.0 - worley(p / 9.0)) * 0.3 + vnoise(p / 1.2) * 0.18 + vnoise(p / 150.0) * 0.15;
}
// ...with dark flecks and faint brownish specks pressed into it.
float flecks(vec2 p) {
  vec2 cell = floor(p / 12.0);
  float v = 0.0;
  for (int y = -1; y <= 1; y++)
  for (int x = -1; x <= 1; x++) {
    vec2 g = cell + vec2(x, y);
    float kind = hash(g * 1.37 + 11.0);
    if (kind > 0.3) continue;
    vec2 c = (g + vec2(hash(g + 2.3), hash(g + 6.1))) * 12.0;
    // a few dark ones, more that are only faint
    float dark = kind < 0.09 ? 0.6 + 0.35 * hash(g + 4.2) : 0.2 + 0.2 * hash(g + 4.2);
    float r = kind < 0.09 ? 0.9 + hash(g + 8.8) * 0.9 : 0.8 + hash(g + 8.8) * 1.8;
    v = max(v, (1.0 - smoothstep(r * 0.3, r, length(p - c))) * dark);
  }
  // and soft smudges, hardly there
  v = max(v, smoothstep(0.62, 0.9, vnoise(p / 7.0)) * 0.1);
  return v;
}
// Laid: fine horizontal ribs, a little wavy, over a soft tooth.
float laid(vec2 p) {
  float y = p.y + (vnoise(vec2(p.x / 40.0, p.y / 60.0)) - 0.5) * 3.0;
  float row = floor(y / 4.5);
  // each rib wobbles a little on its own, and breaks into short strands
  float yy = y + (vnoise(vec2(p.x / 25.0, row * 3.7)) - 0.5) * 1.6;
  float rib = pow(0.5 + 0.5 * sin(yy * 6.2832 / 4.5), 1.6);
  float strands = smoothstep(0.3, 0.7, vnoise(vec2(p.x / 11.0 + row * 13.1, row * 1.7)));
  float fibre = vnoise(vec2(p.x / 3.0, p.y / 0.9));
  return rib * (0.15 + 0.3 * strands) + fibre * 0.14 + vnoise(p / 1.5) * 0.12 + vnoise(p / 160.0) * 0.12 + 0.12;
}
vec2 paper(vec2 p) {
  p /= uGrain;
  float h = uSurface < 0.5 ? coldPress(p) : uSurface < 1.5 ? felt(p) : uSurface < 2.5 ? rag(p) : uSurface < 3.5 ? handmade(p) : laid(p);
  float fl = uSurface > 2.5 && uSurface < 3.5 ? flecks(p) : 0.0;
  return vec2(clamp(h, 0.0, 1.0), fl);
}
void main() {
  if (uScale >= 1.0) {
    o = vec4(paper(gl_FragCoord.xy), 0.0, 1.0);
    return;
  }
  // A coarser cell is the average of the sheet pixels it covers.
  vec2 b = floor(gl_FragCoord.xy) * 2.0;
  vec2 h = paper(b + vec2(0.5, 0.5)) + paper(b + vec2(1.5, 0.5)) + paper(b + vec2(0.5, 1.5)) + paper(b + vec2(1.5, 1.5));
  o = vec4(h * 0.25, 0.0, 1.0);
}`;

/**
 * Wash and water brush: add water and pigment, pick settled paint back up,
 * push wet paint along the stroke. WebGL2 only promises four render targets,
 * so this runs twice with the same inputs: once writing the water and wet
 * pigment, once the settled pigment.
 */
export const dabWetFs = (part: "wet" | "dry") => `${HEADER}
uniform sampler2D uW, uWetA, uWetB, uDryA, uDryB, uPaper;
uniform int uCount;
uniform vec4 uDab[${MAX_DABS}];   // x, y, radius, brush load 0..1
uniform vec4 uDir[${MAX_DABS}];   // movement since the previous dab (sim px)
uniform float uWater, uPigment, uSmudge, uScrub;
uniform vec4 uPigA, uPigB;
uniform vec2 uSize;
${part === "wet" ? `layout(location = 0) out vec4 oW;
layout(location = 1) out vec4 oA;
layout(location = 2) out vec4 oB;` : `layout(location = 0) out vec4 oDA;
layout(location = 1) out vec4 oDB;`}

void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec2 p = gl_FragCoord.xy;
  float w = texelFetch(uW, c, 0).r;
  vec4 A = texelFetch(uWetA, c, 0);
  vec4 B = texelFetch(uWetB, c, 0);
  vec4 DA = texelFetch(uDryA, c, 0);
  vec4 DB = texelFetch(uDryB, c, 0);
  float h = texelFetch(uPaper, c, 0).r;
  for (int i = 0; i < ${MAX_DABS}; i++) {
    if (i >= uCount) break;
    vec4 d = uDab[i];
    float dist = length(p - d.xy) / d.z;
    if (dist > 1.3) continue;
    float edge = dist + (h - 0.5) * 0.3;           // ragged rim from the grain
    float fall = 1.0 - smoothstep(0.78, 1.0, edge);
    if (fall <= 0.0) continue;
    if (uScrub > 0.0) {
      // The brush works settled paint loose again; the smudge below then moves it.
      float s = uScrub * fall;
      A += DA * s;
      B += DB * s;
      DA *= 1.0 - s;
      DB *= 1.0 - s;
    }
    if (uSmudge > 0.0) {
      // Pull paint from half a brush behind, so colour travels with the stroke.
      vec2 dir = uDir[i].xy;
      float len = length(dir);
      vec2 back = len > 0.01 ? dir / len * d.z * 0.5 : vec2(0.0);
      ivec2 src = clamp(ivec2(p - back), ivec2(0), ivec2(uSize) - 1);
      float k = uSmudge * fall;
      A = mix(A, texelFetch(uWetA, src, 0), k);
      B = mix(B, texelFetch(uWetB, src, 0), k);
    }
    // A brush tops the paper up to its own water level and pigment
    // concentration; it never takes pigment away (no erasing).
    float k = 0.35 * fall;
    float level = uWater * (0.55 + 0.45 * d.w);   // d.w = brush load
    w = mix(w, max(w, level), k);
    float conc = uPigment * d.w;
    A += k * max(w * conc * uPigA - A, vec4(0.0));
    B += k * max(w * conc * uPigB - B, vec4(0.0));
  }
${part === "wet" ? `  oW = vec4(min(w, 2.0), 0.0, 0.0, 1.0);
  oA = min(A, vec4(4.0));
  oB = min(B, vec4(4.0));` : `  oDA = DA;
  oDB = DB;`}
}`;

/** Pencil: dry pigment on the tops of the grain; more pressure reaches the dips. */
export const DAB_PENCIL_FS = `${HEADER}
uniform sampler2D uDryA, uDryB, uPaper;
uniform int uCount;
uniform vec4 uDab[${MAX_DABS}];   // x, y, radius, pressure
uniform float uPigment;
uniform vec4 uPigA, uPigB;
layout(location = 0) out vec4 oA;
layout(location = 1) out vec4 oB;

void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec2 p = gl_FragCoord.xy;
  float h = texelFetch(uPaper, c, 0).r;
  float amt = 0.0;
  for (int i = 0; i < ${MAX_DABS}; i++) {
    if (i >= uCount) break;
    vec4 d = uDab[i];
    float dist = length(p - d.xy) / d.z;
    if (dist > 1.0) continue;
    float fall = 1.0 - smoothstep(0.45, 1.0, dist);
    float reach = 0.62 - d.w * 0.4;
    float tooth = smoothstep(reach, reach + 0.18, h);
    amt += fall * tooth * uPigment;
  }
  oA = min(texelFetch(uDryA, c, 0) + amt * uPigA, vec4(4.0));
  oB = min(texelFetch(uDryB, c, 0) + amt * uPigB, vec4(4.0));
}`;

/**
 * Water flows from higher to lower (water + grain height), carrying wet
 * pigment. Flux between two cells is a function of the pair only, so the
 * gather form conserves water. Water only creeps into dry paper from a
 * puddle; edges evaporate faster, which pulls pigment out to the rim.
 */
export const FLOW_FS = `${HEADER}
uniform sampler2D uW, uWetA, uWetB, uPaper, uEdge, uSalt;
uniform vec2 uSize;
uniform float uFlow, uGrav, uEvap, uEdgeEvap, uWet, uSpread, uCarry, uDrift, uGranFlow, uGranSpread;
uniform float uK; // simulated time per step, in 1/60 s
layout(location = 0) out vec4 oW;
layout(location = 1) out vec4 oA;
layout(location = 2) out vec4 oB;
${DITHER}
${glslGranulation()}
float flux(float wa, float ha, float wb, float hb) {
  if (wa < uWet * 0.5) return 0.0;
  float d = (wa + uGrav * ha) - (wb + uGrav * hb);
  if (d <= 0.0) return 0.0;
  float gate = wb > uWet ? 1.0 : smoothstep(uSpread, uSpread * 2.0, wa) * 0.5;
  return min(uFlow * uK * d * gate, wa * 0.2);
}

void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  ivec2 size = ivec2(uSize);
  float w0 = texelFetch(uW, c, 0).r;
  float h0 = texelFetch(uPaper, c, 0).r;
  vec4 A0 = texelFetch(uWetA, c, 0);
  vec4 B0 = texelFetch(uWetB, c, 0);
  float e0 = texelFetch(uEdge, c, 0).r;
  float w = w0;
  vec4 A = A0, B = B0;
  float wetN = 0.0, n = 0.0;
  ivec2 offs[4] = ivec2[](ivec2(1, 0), ivec2(-1, 0), ivec2(0, 1), ivec2(0, -1));
  for (int k = 0; k < 4; k++) {
    ivec2 q = c + offs[k];
    if (q.x < 0 || q.y < 0 || q.x >= size.x || q.y >= size.y) continue;
    n += 1.0;
    float wn = texelFetch(uW, q, 0).r;
    float hn = texelFetch(uPaper, q, 0).r;
    if (wn > uWet) wetN += 1.0;
    float fo = flux(w0, h0, wn, hn);
    float fi = flux(wn, hn, w0, h0);
    w += fi - fo;
    vec4 An = texelFetch(uWetA, q, 0);
    vec4 Bn = texelFetch(uWetB, q, 0);
    // pigment rides along with the water
    float rin = fi > 0.0 ? uCarry * fi / max(wn, 1e-4) : 0.0;
    float rout = fo > 0.0 ? uCarry * fo / max(w0, 1e-4) : 0.0;
    // and creeps toward the edge of the wet area, which darkens the rim
    if (w0 > uWet && wn > uWet) {
      float en = texelFetch(uEdge, q, 0).r;
      rout += uDrift * uK * max(0.0, en - e0);
      rin += uDrift * uK * max(0.0, e0 - en);
    }
    A += rin * An - rout * A0;
    B += rin * Bn - rout * B0;
    // Granulating pigment slides down into the paper's dips while the paint is
    // wet, against its own spreading out, so it settles at a speckle (amount
    // about exp(-gran * height / spread)) instead of all ending in the dips.
    if (w0 > uWet && wn > uWet) {
      // capped so the step stays stable however long it is (slow devices take longer steps)
      float r = min(uGranFlow * uK, 0.05);
      // not where salt is working: its pale spots would fill straight back in
      r *= 1.0 - smoothstep(0.0, 0.12, max(texelFetch(uSalt, c, 0).r, texelFetch(uSalt, q, 0).r));
      vec4 onA = step(vec4(0.001), GRAN_A), onB = step(vec4(0.001), GRAN_B);
      A -= r * (GRAN_A * (h0 - hn) * 0.5 * (A0 + An) + uGranSpread * onA * (A0 - An));
      B -= r * (GRAN_B * (h0 - hn) * 0.5 * (B0 + Bn) + uGranSpread * onB * (B0 - Bn));
    }
  }
  if (w0 > 0.0) {
    float edge = 1.0 - wetN / max(n, 1.0);
    w -= (uEvap + uEdgeEvap * edge) * uK;
  }
  oW = vec4(max(dith(w, rnd(1.0)), 0.0), 0.0, 0.0, 1.0);
  oA = max(dith4(A, rnd(2.0)), vec4(0.0));
  oB = max(dith4(B, rnd(3.0)), vec4(0.0));
}`;

/** How close each wet pixel is to the edge of its wet area: 0 inside, up to ~1 at the rim. */
export const EDGE_FS = `${HEADER}
uniform sampler2D uW;
uniform vec2 uSize;
uniform float uWet;
uniform float uScale;
out vec4 o;
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  ivec2 size = ivec2(uSize);
  if (texelFetch(uW, c, 0).r <= uWet) { o = vec4(0.0); return; }
  float dry = 0.0, total = 0.0;
  for (int ring = 1; ring <= 3; ring++) {
    float r = max(1.0, float(ring) * 2.0 * uScale);
    for (int k = 0; k < 8; k++) {
      float a = float(k) * 0.7853982 + float(ring) * 0.39;
      ivec2 q = c + ivec2(round(vec2(cos(a), sin(a)) * r));
      float wt = 1.0 / float(ring);
      total += wt;
      if (q.x < 0 || q.y < 0 || q.x >= size.x || q.y >= size.y) continue;
      if (texelFetch(uW, q, 0).r <= uWet) dry += wt;
    }
  }
  o = vec4(dry / total * 2.0, 0.0, 0.0, 1.0);
}`;

/**
 * Wet pigment settles into the paper, faster in the dips (granulation, much
 * stronger for the granulating pigments); water lifts dried paint, and so does
 * salt lying in damp paint.
 */
export const SETTLE_FS = `${HEADER}
uniform sampler2D uW, uWetA, uWetB, uDryA, uDryB, uPaper, uSalt;
uniform float uDep, uGran, uGranPig, uLift, uSaltLift, uDryAt, uWFull;
uniform float uK;
layout(location = 0) out vec4 oWA;
layout(location = 1) out vec4 oWB;
layout(location = 2) out vec4 oDA;
layout(location = 3) out vec4 oDB;
${DITHER}
${glslGranulation()}
vec4 depRate(vec4 gran, float h, float wetness) {
  vec4 d = uDep * max(vec4(0.0), 1.0 + (uGran + uGranPig * gran) * (0.55 - h) * 2.0) * (1.15 - wetness);
  return 1.0 - pow(1.0 - clamp(d, 0.0, 1.0), vec4(uK));
}
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  float w = texelFetch(uW, c, 0).r;
  float h = texelFetch(uPaper, c, 0).r;
  float salt = texelFetch(uSalt, c, 0).r;
  vec4 wA = texelFetch(uWetA, c, 0), wB = texelFetch(uWetB, c, 0);
  vec4 dA = texelFetch(uDryA, c, 0), dB = texelFetch(uDryB, c, 0);
  float wetness = clamp(w / uWFull, 0.0, 1.0);
  vec4 depA = depRate(GRAN_A, h, wetness), depB = depRate(GRAN_B, h, wetness);
  // Salt keeps the paint around it from settling while it works (or fast-settling
  // granulating pigment would be down in the paper before the salt could move it).
  float hold = 1.0 - 0.85 * smoothstep(0.0, 0.15, salt);
  depA *= hold;
  depB *= hold;
  if (w < uDryAt) depA = depB = vec4(1.0);
  float lr = uLift * smoothstep(0.25, 0.9, wetness) + uSaltLift * salt * smoothstep(uDryAt, uDryAt * 4.0, w);
  float lift = 1.0 - pow(1.0 - clamp(lr, 0.0, 1.0), uK);
  float r = rnd(4.0);
  oWA = dith4(wA * (1.0 - depA) + dA * lift, r);
  oWB = dith4(wB * (1.0 - depB) + dB * lift, fract(r + 0.5));
  oDA = dith4(dA * (1.0 - lift) + wA * depA, fract(r + 0.25));
  oDB = dith4(dB * (1.0 - lift) + wB * depB, fract(r + 0.75));
}`;

/**
 * Salt grains dropped into the paint: star-shaped heaps in the salt field,
 * highest at the crystal. Salt only stays where the paint is still wet; on
 * dry paper it rolls off. uDab: x, y, grain radius, strength; uDir.x: the
 * grain's own shape (0..1).
 */
export const DAB_SALT_FS = `${HEADER}
uniform sampler2D uSalt, uW;
uniform int uCount;
uniform vec4 uDab[${MAX_DABS}];
uniform vec4 uDir[${MAX_DABS}];
uniform float uDryAt;
out vec4 o;
float hash(vec2 q) {
  vec3 p3 = fract(vec3(q.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 q) {
  vec2 i = floor(q), f = fract(q);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
}
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec2 p = gl_FragCoord.xy;
  float S = texelFetch(uSalt, c, 0).r;
  float stick = smoothstep(uDryAt, uDryAt * 5.0, texelFetch(uW, c, 0).r);
  for (int i = 0; i < ${MAX_DABS}; i++) {
    if (i >= uCount) break;
    vec4 d = uDab[i];
    vec2 v = p - d.xy;
    float dist = length(v);
    if (dist > d.z * 1.3) continue;
    float k = uDir[i].x * 6.2831853;
    // an irregular blot: its outline wanders with smooth noise, no regular spikes
    vec2 q = v / max(d.z, 1.0);
    float warp = vnoise(q * 2.2 + k * 5.0) * 0.65 + vnoise(q * 5.0 + k * 9.0) * 0.35;
    float rr = d.z * (0.5 + 0.6 * warp);
    float t = dist / max(rr, 0.5);
    // a frayed edge: fine mottling, a few short wisps
    float fray = vnoise(p * 0.45 + k * 31.0) * 0.6 + vnoise(p * 1.1 + k * 17.0) * 0.4;
    float body = pow(clamp(1.0 - t, 0.0, 1.0), 0.8);
    float fringe = (1.0 - smoothstep(0.7, 1.35, t)) * smoothstep(0.45, 0.85, fray) * 0.4;
    S = max(S, d.w * stick * max(body * (0.75 + 0.35 * fray), fringe));
  }
  o = vec4(S, 0.0, 0.0, 1.0);
}`;

/**
 * Salt at work: wet pigment moves from where there is more salt to where there
 * is less (out of the star, piling up at its rim), only while the paint is
 * damp, and the salt slowly dissolves. Face fluxes depend on the pair of cells
 * only, so pigment is moved, never lost. Dry paper drops what salt is left.
 */
export const SALT_FS = `${HEADER}
uniform sampler2D uW, uWetA, uWetB, uSalt;
uniform vec2 uSize;
uniform float uPush, uDissolve, uDryAt, uK;
layout(location = 0) out vec4 oA;
layout(location = 1) out vec4 oB;
layout(location = 2) out vec4 oS;
${DITHER}
// Salt down to this much stays until the paper dries: it no longer pushes, but
// marks where salt lay, so granulating paint doesn't fill the spots back in.
const float REST = 0.15;
// How much salt can do here: nothing on dry paper, most in damp paint, less in a puddle.
float act(float w) {
  return smoothstep(uDryAt, uDryAt * 4.0, w) * (1.0 - 0.6 * smoothstep(0.25, 0.7, w));
}
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  ivec2 size = ivec2(uSize);
  float S0 = texelFetch(uSalt, c, 0).r;
  float Se = max(S0 - REST, 0.0);
  float w0 = texelFetch(uW, c, 0).r;
  vec4 A0 = texelFetch(uWetA, c, 0), B0 = texelFetch(uWetB, c, 0);
  float a0 = act(w0);
  vec4 A = A0, B = B0;
  ivec2 offs[4] = ivec2[](ivec2(1, 0), ivec2(-1, 0), ivec2(0, 1), ivec2(0, -1));
  for (int k = 0; k < 4; k++) {
    ivec2 q = c + offs[k];
    if (q.x < 0 || q.y < 0 || q.x >= size.x || q.y >= size.y) continue;
    float Sn = max(texelFetch(uSalt, q, 0).r - REST, 0.0);
    if (Sn == Se) continue;
    float af = min(a0, act(texelFetch(uW, q, 0).r));
    float rate = min(uPush * uK * abs(Se - Sn) * af, 0.2);
    if (Se > Sn) {
      A -= rate * A0;
      B -= rate * B0;
    } else {
      A += rate * texelFetch(uWetA, q, 0);
      B += rate * texelFetch(uWetB, q, 0);
    }
  }
  // Salt dissolves while it works, and fast in a puddle (soft, weak blooms there).
  float S = S0 <= REST ? S0 : max(REST, S0 * (1.0 - min(uDissolve * uK * (a0 + 3.0 * smoothstep(0.2, 0.8, w0)), 1.0)));
  if (w0 < uDryAt) S = 0.0;
  oA = max(dith4(A, rnd(5.0)), vec4(0.0));
  oB = max(dith4(B, rnd(6.0)), vec4(0.0));
  oS = vec4(S, 0.0, 0.0, 1.0);
}`;

/** Final picture at sheet resolution: Kubelka-Munk over lit paper, with a sheen where wet. */
export const COMPOSITE_FS = `${HEADER}
uniform sampler2D uW, uWetA, uWetB, uDryA, uDryB, uPaper;
uniform vec2 uSize;    // sheet pixels
uniform vec2 uSimSize; // simulation cells
uniform float uScale;  // simulation cells per sheet pixel
uniform float uBump;
uniform vec3 uPaperColor;
out vec4 o;

// A simulation field at this sheet pixel: the cell itself at full
// resolution, smoothly interpolated between cells at half.
vec4 field(sampler2D t, ivec2 c) {
  if (uScale >= 1.0) return texelFetch(t, c, 0);
  vec2 q = (vec2(c) + 0.5) * uScale - 0.5;
  ivec2 b = ivec2(floor(q));
  vec2 f = q - floor(q);
  ivec2 hi = ivec2(uSimSize) - 1;
  vec4 a = texelFetch(t, clamp(b, ivec2(0), hi), 0);
  vec4 bx = texelFetch(t, clamp(b + ivec2(1, 0), ivec2(0), hi), 0);
  vec4 by = texelFetch(t, clamp(b + ivec2(0, 1), ivec2(0), hi), 0);
  vec4 bxy = texelFetch(t, clamp(b + ivec2(1, 1), ivec2(0), hi), 0);
  return mix(mix(a, bx, f.x), mix(by, bxy, f.x), f.y);
}
${glslPigmentArrays()}

vec3 km(vec3 K, vec3 S, vec3 Rg) {
  S = max(S, vec3(1e-4));
  K = max(K, vec3(1e-5));
  vec3 a = 1.0 + K / S;
  vec3 b = sqrt(a * a - 1.0);
  vec3 c = 1.0 / tanh(max(b * S, vec3(1e-4)));
  return (1.0 - Rg * (a - b * c)) / (a - Rg + b * c);
}
float paper(ivec2 q) {
  return texelFetch(uPaper, clamp(q, ivec2(0), ivec2(uSize) - 1), 0).r;
}
vec3 toSrgb(vec3 x) {
  x = clamp(x, 0.0, 1.0);
  return mix(12.92 * x, 1.055 * pow(x, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), x));
}
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  float hx = paper(c + ivec2(1, 0)) - paper(c - ivec2(1, 0));
  float hy = paper(c + ivec2(0, 1)) - paper(c - ivec2(0, 1));
  vec3 n = normalize(vec3(-hx * uBump, -hy * uBump, 1.0));
  vec3 L = normalize(vec3(-0.45, 0.55, 0.7));
  float lit = dot(n, L);
  vec3 Rg = uPaperColor * mix(0.86, 1.05, lit);
  // Flecks in handmade paper: small, dark, a little brown.
  float fleck = texelFetch(uPaper, clamp(c, ivec2(0), ivec2(uSize) - 1), 0).g;
  Rg *= mix(vec3(1.0), vec3(0.42, 0.38, 0.34), fleck);

  float w = field(uW, c).r;
  vec4 a = field(uDryA, c) + field(uWetA, c) * 1.1;
  vec4 b = field(uDryB, c) + field(uWetB, c) * 1.1;
  float amt[8] = float[](a.x, a.y, a.z, a.w, b.x, b.y, b.z, b.w);
  vec3 K = vec3(0.0), S = vec3(0.0);
  for (int i = 0; i < 8; i++) {
    K += amt[i] * PIG_K[i];
    S += amt[i] * PIG_S[i];
  }
  vec3 R = km(K, S, Rg);
  float sheen = smoothstep(0.03, 0.5, w);
  R *= mix(1.0, 0.93, sheen);
  R += sheen * 0.06 * pow(clamp(lit, 0.0, 1.0), 24.0);
  o = vec4(toSrgb(R), 1.0);
}`;

/** Sheet onto the screen, zoomed and turned, on a desk colour with a soft shadow. */
export const BLIT_FS = `${HEADER}
uniform sampler2D uTex;
uniform vec2 uT;      // sheet centre on screen, device pixels from the top-left
uniform float uK;     // device pixels per sheet pixel
uniform vec2 uRot;    // cos, sin of the sheet's turn
uniform float uCanvasH;
uniform vec2 uSize;   // sheet size in sheet pixels
uniform vec3 uDesk;
out vec4 o;
// screen (device px, top-left origin) -> sheet pixels
vec2 toSheet(vec2 p) {
  vec2 d = p - uT;
  return vec2(uRot.x * d.x + uRot.y * d.y, -uRot.y * d.x + uRot.x * d.y) / uK + uSize * 0.5;
}
void main() {
  vec2 p = vec2(gl_FragCoord.x, uCanvasH - gl_FragCoord.y);
  vec2 s = toSheet(p);
  // shadow: the sheet shifted a little right and down on screen
  vec2 sh = toSheet(p - vec2(6.0, 8.0));
  vec2 dq = max(max(-sh, sh - uSize), 0.0) * uK;
  float shadow = exp(-length(dq) / 14.0) * 0.22;
  vec4 desk = vec4(uDesk * (1.0 - shadow), 1.0);
  // distance inside the sheet's edge in device pixels, for a smooth border at any angle
  vec2 inside = min(s, uSize - s) * uK;
  float cover = clamp(min(inside.x, inside.y) + 0.5, 0.0, 1.0);
  if (cover <= 0.0) { o = desk; return; }
  vec2 uv = clamp(vec2(s.x, uSize.y - s.y) / uSize, 0.0, 1.0);
  o = mix(desk, texture(uTex, uv), cover);
}`;

/** Copy n textures cell by cell (scratch back into the live fields). */
export const copyFs = (n: number) => `${HEADER}
${Array.from({ length: n }, (_, i) => `uniform sampler2D uT${i};\nlayout(location = ${i}) out vec4 o${i};`).join("\n")}
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
${Array.from({ length: n }, (_, i) => `  o${i} = texelFetch(uT${i}, c, 0);`).join("\n")}
}`;

/** Wet-paint detector, step 1: is anything wet in each 8×8 block of cells? */
export const MASK1_FS = `${HEADER}
uniform sampler2D uW, uWetA, uWetB;
uniform vec2 uSimSize;
out vec4 o;
void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * 8;
  ivec2 size = ivec2(uSimSize);
  float wet = 0.0;
  for (int y = 0; y < 8; y++)
  for (int x = 0; x < 8; x++) {
    ivec2 c = base + ivec2(x, y);
    if (c.x >= size.x || c.y >= size.y) continue;
    vec4 a = texelFetch(uWetA, c, 0), b = texelFetch(uWetB, c, 0);
    wet = max(wet, max(texelFetch(uW, c, 0).r, dot(a + b, vec4(1.0))));
  }
  o = vec4(wet > 0.0 ? 1.0 : 0.0, 0.0, 0.0, 1.0);
}`;

/** Wet-paint detector, step 2: one value per 32×32 tile, from 4×4 blocks. */
export const MASK2_FS = `${HEADER}
uniform sampler2D uM;
out vec4 o;
void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * 4;
  ivec2 size = textureSize(uM, 0);
  float wet = 0.0;
  for (int y = 0; y < 4; y++)
  for (int x = 0; x < 4; x++) {
    ivec2 c = base + ivec2(x, y);
    if (c.x < size.x && c.y < size.y) wet = max(wet, texelFetch(uM, c, 0).r);
  }
  o = vec4(wet, 0.0, 0.0, 1.0);
}`;

/** Let everything dry at once: wet pigment settles where it is. */
export const DRY_ALL_FS = `${HEADER}
uniform sampler2D uWetA, uWetB, uDryA, uDryB;
layout(location = 0) out vec4 oWA;
layout(location = 1) out vec4 oWB;
layout(location = 2) out vec4 oDA;
layout(location = 3) out vec4 oDB;
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  oWA = vec4(0.0);
  oWB = vec4(0.0);
  oDA = min(texelFetch(uDryA, c, 0) + texelFetch(uWetA, c, 0), vec4(4.0));
  oDB = min(texelFetch(uDryB, c, 0) + texelFetch(uWetB, c, 0), vec4(4.0));
}`;

/** Fields from another resolution (switching quality): smooth sampling by sheet position. */
export const resampleFs = (n: number) => `${HEADER}
${Array.from({ length: n }, (_, i) => `uniform sampler2D uT${i};\nlayout(location = ${i}) out vec4 o${i};`).join("\n")}
uniform float uRatio; // source cells per destination cell
vec4 samp(sampler2D t) {
  vec2 q = gl_FragCoord.xy * uRatio - 0.5;
  ivec2 b = ivec2(floor(q));
  vec2 f = q - floor(q);
  ivec2 hi = textureSize(t, 0) - 1;
  vec4 a = texelFetch(t, clamp(b, ivec2(0), hi), 0);
  vec4 bx = texelFetch(t, clamp(b + ivec2(1, 0), ivec2(0), hi), 0);
  vec4 by = texelFetch(t, clamp(b + ivec2(0, 1), ivec2(0), hi), 0);
  vec4 bxy = texelFetch(t, clamp(b + ivec2(1, 1), ivec2(0), hi), 0);
  return mix(mix(a, bx, f.x), mix(by, bxy, f.x), f.y);
}
void main() {
${Array.from({ length: n }, (_, i) => `  o${i} = samp(uT${i});`).join("\n")}
}`;

/** Largest pigment amount a snapshot can hold. */
export const SNAPSHOT_MAX = 4.0;

/**
 * The sheet's pigment as an ordinary 8-bit picture for late joiners: three
 * planes stacked vertically, RGB each (pigments 0-2, 3-5, 6-7), square-root
 * encoded so faint washes keep their detail. Wet paint counts as settled.
 */
export const PACK_FS = `${HEADER}
uniform sampler2D uWetA, uWetB, uDryA, uDryB;
uniform float uH; // simulation rows per plane
out vec4 o;
vec3 enc(vec3 v) { return sqrt(clamp(v / ${SNAPSHOT_MAX.toFixed(1)}, 0.0, 1.0)); }
void main() {
  int plane = int(gl_FragCoord.y / uH);
  ivec2 c = ivec2(int(gl_FragCoord.x), int(gl_FragCoord.y) - plane * int(uH));
  vec4 a = texelFetch(uDryA, c, 0) + texelFetch(uWetA, c, 0);
  vec4 b = texelFetch(uDryB, c, 0) + texelFetch(uWetB, c, 0);
  vec3 v = plane == 0 ? a.xyz : plane == 1 ? vec3(a.w, b.xy) : vec3(b.zw, 0.0);
  o = vec4(enc(v), 1.0);
}`;

/** A snapshot picture back into settled pigment, at this device's resolution. */
export const UNPACK_FS = `${HEADER}
uniform sampler2D uSnap;  // W x 3H, linear filtering
uniform vec2 uSnapSize;   // W, H of one plane
uniform vec2 uSimSize;
layout(location = 0) out vec4 oDA;
layout(location = 1) out vec4 oDB;
vec3 plane(int i, vec2 uv) {
  float y = clamp(uv.y * uSnapSize.y, 0.5, uSnapSize.y - 0.5) + float(i) * uSnapSize.y;
  vec3 e = texture(uSnap, vec2(uv.x, y / (uSnapSize.y * 3.0))).rgb;
  return e * e * ${SNAPSHOT_MAX.toFixed(1)};
}
void main() {
  vec2 uv = gl_FragCoord.xy / uSimSize;
  vec3 p0 = plane(0, uv), p1 = plane(1, uv), p2 = plane(2, uv);
  oDA = vec4(p0, p1.x);
  oDB = vec4(p1.yz, p2.xy);
}`;

/** Rounding probe, step 1: store 1 + 0.75 of a 16-bit step. */
export const ROUND_WRITE_FS = `${HEADER}
out vec4 o;
void main() { o = vec4(1.0 + 0.75 / 1024.0); }`;

/** Rounding probe, step 2: did it round up (to nearest) or down (truncate)? */
export const ROUND_READ_FS = `${HEADER}
uniform sampler2D uT;
out vec4 o;
void main() { o = vec4((texelFetch(uT, ivec2(0), 0).r - 1.0) * 1024.0, 0.0, 0.0, 1.0); }`;
