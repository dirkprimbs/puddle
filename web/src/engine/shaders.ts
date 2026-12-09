// GLSL for the watercolor simulation. All simulation passes run at the sheet's
// resolution and read neighbours with texelFetch. y = 0 is the bottom row.
//
// Fields:
//   W      R32F   water on the paper
//   wetA/B RGBA32F pigment suspended in the water (8 pigments)
//   dryA/B RGBA32F pigment settled into the paper (and pencil)
//   paper  RGBA16F r = surface height 0..1 (grain), fixed per sheet

import { glslPigmentArrays } from "./pigments";

export const MAX_DABS = 24;

const HEADER = `#version 300 es
precision highp float;
precision highp int;
`;

export const PAPER_FS = `${HEADER}
uniform float uSeed;
out vec4 o;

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
void main() {
  vec2 p = gl_FragCoord.xy;
  // Cold-press: rounded bumps, a finer tooth on top, slow cockling underneath.
  float bumps = 1.0 - worley(p / 7.5);
  float tooth = vnoise(p / 1.7) * 0.6 + vnoise(p / 3.3) * 0.4;
  float felt = vnoise(vec2(p.x / 26.0, p.y / 5.0)) * 0.5 + vnoise(vec2(p.x / 6.0, p.y / 22.0)) * 0.5;
  float cockle = vnoise(p / 170.0);
  float h = bumps * 0.5 + tooth * 0.22 + felt * 0.13 + cockle * 0.15;
  o = vec4(clamp(h, 0.0, 1.0), 0.0, 0.0, 1.0);
}`;

/** Wash and water brush: add water and pigment, pick settled paint back up, push wet paint along the stroke. */
export const DAB_WET_FS = `${HEADER}
uniform sampler2D uW, uWetA, uWetB, uDryA, uDryB, uPaper;
uniform int uCount;
uniform vec4 uDab[${MAX_DABS}];   // x, y, radius, brush load 0..1
uniform vec4 uDir[${MAX_DABS}];   // movement since the previous dab (sim px)
uniform float uWater, uPigment, uSmudge, uScrub;
uniform vec4 uPigA, uPigB;
uniform vec2 uSize;
layout(location = 0) out vec4 oW;
layout(location = 1) out vec4 oA;
layout(location = 2) out vec4 oB;
layout(location = 3) out vec4 oDA;
layout(location = 4) out vec4 oDB;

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
  oW = vec4(min(w, 2.0), 0.0, 0.0, 1.0);
  oA = min(A, vec4(4.0));
  oB = min(B, vec4(4.0));
  oDA = DA;
  oDB = DB;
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
uniform sampler2D uW, uWetA, uWetB, uPaper, uEdge;
uniform vec2 uSize;
uniform float uFlow, uGrav, uEvap, uEdgeEvap, uWet, uSpread, uCarry, uDrift;
layout(location = 0) out vec4 oW;
layout(location = 1) out vec4 oA;
layout(location = 2) out vec4 oB;

float flux(float wa, float ha, float wb, float hb) {
  if (wa < uWet * 0.5) return 0.0;
  float d = (wa + uGrav * ha) - (wb + uGrav * hb);
  if (d <= 0.0) return 0.0;
  float gate = wb > uWet ? 1.0 : smoothstep(uSpread, uSpread * 2.0, wa) * 0.5;
  return min(uFlow * d * gate, wa * 0.2);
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
      rout += uDrift * max(0.0, en - e0);
      rin += uDrift * max(0.0, e0 - en);
    }
    A += rin * An - rout * A0;
    B += rin * Bn - rout * B0;
  }
  if (w0 > 0.0) {
    float edge = 1.0 - wetN / max(n, 1.0);
    w -= uEvap + uEdgeEvap * edge;
  }
  oW = vec4(max(w, 0.0), 0.0, 0.0, 1.0);
  oA = max(A, vec4(0.0));
  oB = max(B, vec4(0.0));
}`;

/** How close each wet pixel is to the edge of its wet area: 0 inside, up to ~1 at the rim. */
export const EDGE_FS = `${HEADER}
uniform sampler2D uW;
uniform vec2 uSize;
uniform float uWet;
out vec4 o;
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  ivec2 size = ivec2(uSize);
  if (texelFetch(uW, c, 0).r <= uWet) { o = vec4(0.0); return; }
  float dry = 0.0, total = 0.0;
  for (int ring = 1; ring <= 3; ring++) {
    float r = float(ring) * 2.0;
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

/** Wet pigment settles into the paper (faster in the dips: granulation); water lifts dried paint. */
export const SETTLE_FS = `${HEADER}
uniform sampler2D uW, uWetA, uWetB, uDryA, uDryB, uPaper;
uniform float uDep, uGran, uLift, uDryAt, uWFull;
layout(location = 0) out vec4 oWA;
layout(location = 1) out vec4 oWB;
layout(location = 2) out vec4 oDA;
layout(location = 3) out vec4 oDB;

void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  float w = texelFetch(uW, c, 0).r;
  float h = texelFetch(uPaper, c, 0).r;
  vec4 wA = texelFetch(uWetA, c, 0), wB = texelFetch(uWetB, c, 0);
  vec4 dA = texelFetch(uDryA, c, 0), dB = texelFetch(uDryB, c, 0);
  float wetness = clamp(w / uWFull, 0.0, 1.0);
  float dep = uDep * (1.0 + uGran * (0.55 - h) * 2.0) * (1.15 - wetness);
  dep = clamp(dep, 0.0, 1.0);
  if (w < uDryAt) dep = 1.0;
  float lift = uLift * smoothstep(0.25, 0.9, wetness);
  oWA = wA * (1.0 - dep) + dA * lift;
  oWB = wB * (1.0 - dep) + dB * lift;
  oDA = dA * (1.0 - lift) + wA * dep;
  oDB = dB * (1.0 - lift) + wB * dep;
}`;

/** Final picture at sheet resolution: Kubelka-Munk over lit paper, with a sheen where wet. */
export const COMPOSITE_FS = `${HEADER}
uniform sampler2D uW, uWetA, uWetB, uDryA, uDryB, uPaper;
uniform vec2 uSize;
uniform float uBump;
out vec4 o;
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
  vec3 Rg = PAPER * mix(0.86, 1.05, lit);

  float w = texelFetch(uW, c, 0).r;
  vec4 a = texelFetch(uDryA, c, 0) + texelFetch(uWetA, c, 0) * 1.1;
  vec4 b = texelFetch(uDryB, c, 0) + texelFetch(uWetB, c, 0) * 1.1;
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
