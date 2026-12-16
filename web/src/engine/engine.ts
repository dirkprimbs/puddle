import { makeTexture, Program, Targets, type TexFormat } from "./gl";
import {
  BLIT_FS,
  COMPOSITE_FS,
  copyFs,
  DAB_PENCIL_FS,
  DAB_SALT_FS,
  dabWetFs,
  DRY_ALL_FS,
  EDGE_FS,
  FLOW_FS,
  MASK1_FS,
  MASK2_FS,
  MAX_DABS,
  PACK_FS,
  PAPER_FS,
  QUAD_VS,
  resampleFs,
  ROUND_READ_FS,
  ROUND_WRITE_FS,
  SALT_FS,
  SETTLE_FS,
  UNPACK_FS,
} from "./shaders";
import { decodeSnapshotImage, encodeSnapshotImage } from "./snapshot";
import type { Dab, PaintEngine, SheetView, Snapshot, Stamp } from "./types";
import { PAPERS, SURFACES, type Paper } from "../../../shared/sheet.ts";

import { SHEET_H, SHEET_W } from "../../../shared/protocol.ts";

export { SHEET_H, SHEET_W };
export type { Dab, Stamp };

/** Simulation constants, per step at 60 steps a second. Exposed for tuning. */
export const PARAMS = {
  flow: 0.2,
  grav: 0.15,
  evap: 0.0003,
  edgeEvap: 0.0008,
  wet: 0.02,
  spread: 1.2,
  carry: 0.9,
  drift: 0.02,
  dep: 0.0015,
  /** how much faster every pigment settles in the paper's dips */
  gran: 0.6,
  /** the same, extra, for granulating pigments (times the pigment's own factor) */
  granPig: 1.4,
  /** how fast granulating pigment slides into the dips while wet... */
  granFlow: 0.05,
  /** ...against its spreading out: smaller means a stronger speckle */
  granSpread: 0.8,
  lift: 0.003,
  /** salt: how fast it pushes wet pigment out of its star */
  saltPush: 0.34,
  /** salt: how fast it loosens settled paint under it */
  saltLift: 0.02,
  /** salt: how fast it dissolves in damp paint */
  saltDissolve: 0.006,
  dryAt: 0.008,
  wFull: 0.6,
  bump: 9.0,
};

export const STEP_SECONDS = 1 / 60;

/**
 * Quality levels, best first. Slow devices step down: first fewer, longer
 * simulation steps, then half the simulation resolution (softer edges,
 * coarser pencil), and last the colours computed at half resolution too
 * (a softer picture, scaled up smoothly).
 */
export const QUALITIES = [
  { scale: 1, k: 1, picture: 1 },
  { scale: 1, k: 2, picture: 1 },
  { scale: 0.5, k: 2, picture: 1 },
  { scale: 0.5, k: 2, picture: 0.5 },
] as const;
export type Quality = 0 | 1 | 2 | 3;

/** Simulation tiles are 32×32 cells; only tiles that may be wet are simulated. */
const TILE = 32;
/** Look for wet tiles every this many steps... */
const MASK_EVERY = 16;
/** ...and wait for the answer at most this many steps (dilation covers 32 cells of spreading). */
const MASK_MAX_AGE = 28;
/** Catching up: this many quick-drying steps before everything settles at once. */
const FAST_DRY_STEPS = 45;
const FAST_DRY_BOOST = 20;

export class EngineError extends Error {}

/**
 * A simulation field: the live texture and a scratch texture passes write
 * into. Simulation steps swap the two; brushes copy their small area back.
 * Passes only draw the wet tiles, so the scratch texture is only up to date
 * outside `diverged`: tiles there are brought in line before a pass skips them.
 */
class Field {
  tex: WebGLTexture;
  tmp: WebGLTexture;
  /** tiles where tmp may differ from tex */
  diverged: Uint8Array;
  constructor(
    private gl: WebGL2RenderingContext,
    w: number,
    h: number,
    format: TexFormat,
    tiles: number,
  ) {
    this.tex = makeTexture(gl, w, h, format);
    this.tmp = makeTexture(gl, w, h, format);
    this.diverged = new Uint8Array(tiles);
  }
  swap(): void {
    [this.tex, this.tmp] = [this.tmp, this.tex];
  }
  dispose(): void {
    this.gl.deleteTexture(this.tex);
    this.gl.deleteTexture(this.tmp);
  }
}

interface Fields {
  water: Field;
  salt: Field;
  wetA: Field;
  wetB: Field;
  dryA: Field;
  dryB: Field;
}

export interface EngineOptions {
  quality?: Quality;
  /** force 16-bit fields even where 32-bit work (testing) */
  half?: boolean;
  /** the sheet's paper (from its name) */
  paper?: Paper;
}

export class Engine implements PaintEngine {
  readonly kind = "gl" as const;
  readonly gl: WebGL2RenderingContext;
  readonly precision: "32f" | "16f";
  quality: Quality;
  private targets: Targets;
  private progs: ReturnType<Engine["makePrograms"]>;
  private quadBuf: WebGLBuffer;
  private fullQuad = new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]);
  private dabBuf = new Float32Array(MAX_DABS * 4);
  private dirBuf = new Float32Array(MAX_DABS * 4);
  private seq = 0;
  /** 16-bit fields: offset for stochastic rounding, depending on how this GPU rounds */
  private ditherBias = -0.5;

  // ---- resolution-dependent state (rebuilt when the quality changes) ----
  private scale = 1;
  private k = 1;
  private SW = SHEET_W;
  private SH = SHEET_H;
  private f!: Fields;
  private simPaper!: WebGLTexture;
  private edge!: WebGLTexture;
  private mask1!: WebGLTexture;
  private mask2!: WebGLTexture;
  private tilesX = 0;
  private tilesY = 0;
  /** tiles that may be wet: simulated every step */
  private need!: Uint8Array;
  /** tiles stamped wet since the last wet-tile check was taken */
  private stampedSince!: Uint8Array;
  /** tiles whose picture is out of date */
  private dirty!: Uint8Array;
  private stepsSinceMask = 0;
  /** salt has been dropped and may still be at work (its pass runs only then) */
  private saltActive = false;
  private maskRead: { buf: WebGLBuffer; fence: WebGLSync; age: number } | null = null;

  // ---- fixed ----
  private displayPaper: WebGLTexture;
  private composite: WebGLTexture;
  /** the picture's resolution relative to the sheet */
  private picture = 1;
  private paper: Paper;
  private seed: number;

  constructor(
    readonly canvas: HTMLCanvasElement,
    seed: number,
    opts: EngineOptions = {},
  ) {
    const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, preserveDrawingBuffer: false });
    if (!gl) throw new EngineError("This browser has no WebGL2.");
    const f32 = !opts.half && !!gl.getExtension("EXT_color_buffer_float");
    if (!f32 && !gl.getExtension("EXT_color_buffer_half_float") && !gl.getExtension("EXT_color_buffer_float")) {
      throw new EngineError("This device can't render to float textures.");
    }
    this.gl = gl;
    this.precision = f32 ? "32f" : "16f";
    this.seed = seed;
    this.paper = opts.paper ?? PAPERS[0];
    this.targets = new Targets(gl);
    this.progs = this.makePrograms();

    this.quadBuf = gl.createBuffer()!;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.displayPaper = makeTexture(gl, SHEET_W, SHEET_H, "rgba16f");
    this.composite = makeTexture(gl, SHEET_W, SHEET_H, "rgba8", true);
    this.drawPaper(this.displayPaper, SHEET_W, SHEET_H, 1);

    if (this.precision === "16f") this.ditherBias = this.truncates() ? 0 : -0.5;
    this.quality = opts.quality ?? 0;
    this.build(QUALITIES[this.quality].scale);
    this.k = QUALITIES[this.quality].k;
    this.setPicture(QUALITIES[this.quality].picture);
    this.clear();
  }

  private makePrograms() {
    const gl = this.gl;
    const p = (fs: string) => new Program(gl, fs, QUAD_VS);
    // Rarely needed programs compile on first use, so the sheet appears sooner.
    const lazy = (fs: () => string) => {
      let prog: Program | null = null;
      return () => (prog ??= p(fs()));
    };
    return {
      paper: p(PAPER_FS),
      edge: p(EDGE_FS),
      dabWet: p(dabWetFs("wet")),
      dabDry: p(dabWetFs("dry")),
      dabPencil: p(DAB_PENCIL_FS),
      dabSalt: lazy(() => DAB_SALT_FS),
      salt: lazy(() => SALT_FS),
      flow: p(FLOW_FS),
      settle: p(SETTLE_FS),
      dryAll: lazy(() => DRY_ALL_FS),
      composite: p(COMPOSITE_FS),
      blit: p(BLIT_FS),
      copy1: p(copyFs(1)),
      copy2: p(copyFs(2)),
      copy3: p(copyFs(3)),
      copy4: p(copyFs(4)),
      mask1: p(MASK1_FS),
      mask2: p(MASK2_FS),
      resample2: lazy(() => resampleFs(2)),
      resample3: lazy(() => resampleFs(3)),
      pack: lazy(() => PACK_FS),
      unpack: lazy(() => UNPACK_FS),
    };
  }

  /** Does this GPU truncate when it stores 16-bit floats (instead of rounding to nearest)? */
  private truncates(): boolean {
    const gl = this.gl;
    const half = makeTexture(gl, 1, 1, "rgba16f");
    const out = makeTexture(gl, 1, 1, "rgba8");
    this.targets.bind([half], 1, 1);
    new Program(gl, ROUND_WRITE_FS, QUAD_VS).use();
    this.drawFull();
    this.targets.bind([out], 1, 1);
    new Program(gl, ROUND_READ_FS, QUAD_VS).use().textures({ uT: half });
    this.drawFull();
    const px = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.deleteTexture(half);
    gl.deleteTexture(out);
    return px[0] < 128;
  }

  get stepSeconds(): number {
    return STEP_SECONDS * this.k;
  }

  /** true while some tile may be wet */
  get busy(): boolean {
    return this.need.some((v) => v !== 0) || this.maskRead !== null;
  }

  // ---- resolution ----

  /** Create the simulation textures for a scale; fields come from `from` when switching. */
  private build(scale: number, from?: { f: Fields; scale: number }): void {
    const gl = this.gl;
    const fmt = this.precision === "32f" ? "32f" : "16f";
    const SW = Math.round(SHEET_W * scale), SH = Math.round(SHEET_H * scale);
    const n = Math.ceil(SW / TILE) * Math.ceil(SH / TILE);
    const f: Fields = {
      water: new Field(gl, SW, SH, `r${fmt}` as TexFormat, n),
      salt: new Field(gl, SW, SH, `r${fmt}` as TexFormat, n),
      wetA: new Field(gl, SW, SH, `rgba${fmt}` as TexFormat, n),
      wetB: new Field(gl, SW, SH, `rgba${fmt}` as TexFormat, n),
      dryA: new Field(gl, SW, SH, `rgba${fmt}` as TexFormat, n),
      dryB: new Field(gl, SW, SH, `rgba${fmt}` as TexFormat, n),
    };
    if (from) {
      const ratio = from.scale / scale;
      this.targets.bind([f.water.tex, f.wetA.tex, f.wetB.tex], SW, SH);
      this.progs.resample3().use().textures({ uT0: from.f.water.tex, uT1: from.f.wetA.tex, uT2: from.f.wetB.tex }).f("uRatio", ratio);
      this.drawFull();
      this.targets.bind([f.dryA.tex, f.dryB.tex], SW, SH);
      this.progs.resample2().use().textures({ uT0: from.f.dryA.tex, uT1: from.f.dryB.tex }).f("uRatio", ratio);
      this.drawFull();
      for (const fl of Object.values(from.f)) fl.dispose();
      gl.deleteTexture(this.simPaper);
      gl.deleteTexture(this.edge);
      gl.deleteTexture(this.mask1);
      gl.deleteTexture(this.mask2);
    }
    this.f = f;
    this.scale = scale;
    this.SW = SW;
    this.SH = SH;
    this.simPaper = makeTexture(gl, SW, SH, "rgba16f");
    this.edge = makeTexture(gl, SW, SH, "r16f");
    this.drawPaper(this.simPaper, SW, SH, scale);
    this.tilesX = Math.ceil(SW / TILE);
    this.tilesY = Math.ceil(SH / TILE);
    this.mask1 = makeTexture(gl, Math.ceil(SW / 8), Math.ceil(SH / 8), "rgba8");
    this.mask2 = makeTexture(gl, this.tilesX, this.tilesY, "rgba8");
    this.need = new Uint8Array(n);
    this.stampedSince = new Uint8Array(n);
    this.dirty = new Uint8Array(n).fill(1);
    this.dropMaskRead();
    if (from) {
      // Wherever there was water, there may still be; the scratch textures are empty.
      this.need.fill(1);
      for (const fl of Object.values(f)) fl.diverged.fill(1);
    }
  }

  /** Switch quality (only ever downwards at runtime). */
  setQuality(q: Quality): void {
    if (q === this.quality) return;
    const { scale, k, picture } = QUALITIES[q];
    this.quality = q;
    this.k = k;
    if (scale !== this.scale) this.build(scale, { f: this.f, scale: this.scale });
    this.setPicture(picture);
  }

  private setPicture(picture: number): void {
    if (picture === this.picture) return;
    this.gl.deleteTexture(this.composite);
    this.picture = picture;
    this.composite = makeTexture(this.gl, SHEET_W * picture, SHEET_H * picture, "rgba8", true);
    this.dirty.fill(1);
  }

  // ---- drawing helpers ----

  private uploadFull(): number {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.fullQuad, gl.STREAM_DRAW);
    return 6;
  }

  private drawFull(): void {
    this.gl.drawArrays(this.gl.TRIANGLES, 0, this.uploadFull());
  }

  /** Upload quads covering the marked tiles (runs along each row merged). Returns the vertex count. */
  private uploadTiles(tiles: Uint8Array): number {
    const quads: number[] = [];
    const tx = (x: number) => ((x * TILE) / this.SW) * 2 - 1;
    const ty = (y: number) => ((y * TILE) / this.SH) * 2 - 1;
    for (let y = 0; y < this.tilesY; y++) {
      let x = 0;
      while (x < this.tilesX) {
        if (!tiles[y * this.tilesX + x]) {
          x++;
          continue;
        }
        const x0 = x;
        while (x < this.tilesX && tiles[y * this.tilesX + x]) x++;
        const a = tx(x0), b = Math.min(1, tx(x)), c = ty(y), d = Math.min(1, ty(y + 1));
        quads.push(a, c, b, c, a, d, a, d, b, c, b, d);
      }
    }
    if (!quads.length) return 0;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(quads), gl.STREAM_DRAW);
    return quads.length / 2;
  }

  /** Upload one quad for a rectangle of cells. */
  private uploadRect(x0: number, y0: number, x1: number, y1: number): number {
    const cx = (x: number) => Math.max(-1, Math.min(1, (x / this.SW) * 2 - 1));
    const cy = (y: number) => Math.max(-1, Math.min(1, (y / this.SH) * 2 - 1));
    const a = cx(x0), b = cx(x1), c = cy(y0), d = cy(y1);
    if (a >= b || c >= d) return 0;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([a, c, b, c, a, d, a, d, b, c, b, d]), gl.STREAM_DRAW);
    return 6;
  }

  /** Mark the tiles a rectangle of cells touches. */
  private markRect(arr: Uint8Array, x0: number, y0: number, x1: number, y1: number): void {
    const tx0 = Math.max(0, Math.floor(x0 / TILE)), tx1 = Math.min(this.tilesX - 1, Math.floor(x1 / TILE));
    const ty0 = Math.max(0, Math.floor(y0 / TILE)), ty1 = Math.min(this.tilesY - 1, Math.floor(y1 / TILE));
    for (let y = ty0; y <= ty1; y++) for (let x = tx0; x <= tx1; x++) arr[y * this.tilesX + x] = 1;
  }

  /** Copy scratch back into the live textures over the current geometry. */
  private copyBack(fields: Field[], verts: number): void {
    const gl = this.gl;
    this.targets.bind(fields.map((f) => f.tex), this.SW, this.SH);
    const prog = this.copyProg(fields.length);
    const tex: Record<string, WebGLTexture> = {};
    fields.forEach((f, i) => (tex[`uT${i}`] = f.tmp));
    prog.use().textures(tex);
    gl.drawArrays(gl.TRIANGLES, 0, verts);
  }

  private copyProg(n: number): Program {
    return n === 1 ? this.progs.copy1 : n === 2 ? this.progs.copy2 : n === 3 ? this.progs.copy3 : this.progs.copy4;
  }

  private clearTex(tex: WebGLTexture, w: number, h: number): void {
    const gl = this.gl;
    this.targets.bind([tex], w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  clear(): void {
    for (const f of Object.values(this.f)) {
      this.clearTex(f.tex, this.SW, this.SH);
      this.clearTex(f.tmp, this.SW, this.SH);
      f.diverged.fill(0);
    }
    this.clearTex(this.edge, this.SW, this.SH);
    this.need.fill(0);
    this.stampedSince.fill(0);
    this.dirty.fill(1);
    this.dropMaskRead();
    this.saltActive = false;
  }

  // ---- brushes ----

  /** Apply brush stamps. Dab y is measured from the top of the sheet. */
  stamp(st: Stamp): void {
    for (let i = 0; i < st.dabs.length; i += MAX_DABS) this.stampBatch(st, st.dabs.slice(i, i + MAX_DABS));
  }

  private stampBatch(st: Stamp, dabs: Dab[]): void {
    const gl = this.gl;
    const s = this.scale;
    this.dabBuf.fill(0);
    this.dirBuf.fill(0);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    dabs.forEach((d, i) => {
      const x = d.x * s, y = (SHEET_H - d.y) * s, r = d.r * s;
      this.dabBuf.set([x, y, r, d.s], i * 4);
      this.dirBuf.set([d.dx * s, -d.dy * s, 0, 0], i * 4);
      const reach = r * 1.3 + 2;
      x0 = Math.min(x0, x - reach);
      y0 = Math.min(y0, y - reach);
      x1 = Math.max(x1, x + reach);
      y1 = Math.max(y1, y + reach);
    });
    x0 = Math.floor(x0);
    y0 = Math.floor(y0);
    x1 = Math.ceil(x1);
    y1 = Math.ceil(y1);
    const verts = this.uploadRect(x0, y0, x1, y1);
    if (!verts) return;
    this.markRect(this.dirty, x0, y0, x1, y1);
    const m = st.mix;
    const { water, wetA, wetB, dryA, dryB, salt } = this.f;
    if (st.kind === "salt") {
      // Grains: x, y, radius, strength; the shape seed is not a distance, so it isn't scaled.
      dabs.forEach((d, i) => this.dirBuf.set([d.dx, 0, 0, 0], i * 4));
      this.targets.bind([salt.tmp], this.SW, this.SH);
      this.progs
        .dabSalt()
        .use()
        .textures({ uSalt: salt.tex, uW: water.tex })
        .i("uCount", dabs.length)
        .vec4v("uDab", this.dabBuf)
        .vec4v("uDir", this.dirBuf)
        .f("uDryAt", PARAMS.dryAt);
      gl.drawArrays(gl.TRIANGLES, 0, verts);
      this.copyBack([salt], verts);
      this.saltActive = true;
      // Salt only matters where the paint is wet, and those tiles are simulated already.
      return;
    }
    if (st.kind === "wet") {
      this.markRect(this.need, x0, y0, x1, y1);
      this.markRect(this.stampedSince, x0, y0, x1, y1);
      for (const [prog, outs] of [
        [this.progs.dabWet, [water.tmp, wetA.tmp, wetB.tmp]],
        [this.progs.dabDry, [dryA.tmp, dryB.tmp]],
      ] as const) {
        this.targets.bind([...outs], this.SW, this.SH);
        prog
          .use()
          .textures({ uW: water.tex, uWetA: wetA.tex, uWetB: wetB.tex, uDryA: dryA.tex, uDryB: dryB.tex, uPaper: this.simPaper })
          .i("uCount", dabs.length)
          .vec4v("uDab", this.dabBuf)
          .vec4v("uDir", this.dirBuf)
          .f("uWater", st.water)
          .f("uPigment", st.pigment)
          .f("uSmudge", st.smudge)
          .f("uScrub", st.scrub)
          .f("uPigA", m[0], m[1], m[2], m[3])
          .f("uPigB", m[4], m[5], m[6], m[7])
          .f("uSize", this.SW, this.SH);
        gl.drawArrays(gl.TRIANGLES, 0, verts);
      }
      this.copyBack([water, wetA, wetB], verts);
      this.copyBack([dryA, dryB], verts);
    } else {
      this.targets.bind([dryA.tmp, dryB.tmp], this.SW, this.SH);
      this.progs.dabPencil
        .use()
        .textures({ uDryA: dryA.tex, uDryB: dryB.tex, uPaper: this.simPaper })
        .i("uCount", dabs.length)
        .vec4v("uDab", this.dabBuf)
        .f("uPigment", st.pigment)
        .f("uPigA", m[0], m[1], m[2], m[3])
        .f("uPigB", m[4], m[5], m[6], m[7]);
      gl.drawArrays(gl.TRIANGLES, 0, verts);
      this.copyBack([dryA, dryB], verts);
    }
  }

  // ---- simulation ----

  /** One simulation step over the wet tiles: water flows and evaporates, pigment settles or lifts. */
  step(boost = 1): void {
    this.updateNeed();
    if (!this.need.some((v) => v)) {
      this.saltActive = false;
      return;
    }
    this.syncScratch(this.need);
    const verts = this.uploadTiles(this.need);
    const gl = this.gl;
    const P = PARAMS;
    const { water, wetA, wetB, dryA, dryB, salt } = this.f;
    const dither = this.precision === "16f" ? 1 : 0;
    this.seq = (this.seq + 1) % 1000;
    for (let i = 0; i < this.need.length; i++) if (this.need[i]) this.dirty[i] = 1;

    this.targets.bind([this.edge], this.SW, this.SH);
    this.progs.edge.use().textures({ uW: water.tex }).f("uSize", this.SW, this.SH).f("uWet", P.wet).f("uScale", this.scale);
    gl.drawArrays(gl.TRIANGLES, 0, verts);

    this.targets.bind([water.tmp, wetA.tmp, wetB.tmp], this.SW, this.SH);
    this.progs.flow
      .use()
      .textures({ uW: water.tex, uWetA: wetA.tex, uWetB: wetB.tex, uPaper: this.simPaper, uEdge: this.edge, uSalt: salt.tex })
      .f("uSize", this.SW, this.SH)
      .f("uFlow", P.flow)
      .f("uGrav", P.grav)
      .f("uEvap", P.evap * boost)
      .f("uEdgeEvap", P.edgeEvap * boost)
      .f("uWet", P.wet)
      .f("uSpread", P.spread)
      .f("uCarry", P.carry)
      .f("uDrift", P.drift)
      .f("uGranFlow", P.granFlow)
      .f("uGranSpread", P.granSpread)
      .f("uK", this.k)
      .f("uDither", dither)
      .f("uDitherBias", this.ditherBias)
      .f("uSeed", this.seq / 1000);
    gl.drawArrays(gl.TRIANGLES, 0, verts);
    this.swapAll([water, wetA, wetB]);

    if (this.saltActive) {
      this.targets.bind([wetA.tmp, wetB.tmp, salt.tmp], this.SW, this.SH);
      this.progs
        .salt()
        .use()
        .textures({ uW: water.tex, uWetA: wetA.tex, uWetB: wetB.tex, uSalt: salt.tex })
        .f("uSize", this.SW, this.SH)
        .f("uPush", P.saltPush)
        .f("uDissolve", P.saltDissolve)
        .f("uDryAt", P.dryAt)
        .f("uK", this.k)
        .f("uDither", dither)
        .f("uDitherBias", this.ditherBias)
        .f("uSeed", this.seq / 1000 + 0.25);
      gl.drawArrays(gl.TRIANGLES, 0, verts);
      this.swapAll([wetA, wetB, salt]);
    }

    this.targets.bind([wetA.tmp, wetB.tmp, dryA.tmp, dryB.tmp], this.SW, this.SH);
    this.progs.settle
      .use()
      .textures({ uW: water.tex, uWetA: wetA.tex, uWetB: wetB.tex, uDryA: dryA.tex, uDryB: dryB.tex, uPaper: this.simPaper, uSalt: salt.tex })
      .f("uDep", P.dep * boost)
      .f("uGran", P.gran)
      .f("uGranPig", P.granPig)
      .f("uLift", P.lift)
      .f("uSaltLift", P.saltLift)
      .f("uDryAt", P.dryAt)
      .f("uWFull", P.wFull)
      .f("uK", this.k)
      .f("uDither", dither)
      .f("uDitherBias", this.ditherBias)
      .f("uSeed", this.seq / 1000 + 0.5);
    gl.drawArrays(gl.TRIANGLES, 0, verts);
    this.swapAll([wetA, wetB, dryA, dryB]);

    this.stepsSinceMask++;
    if (this.maskRead) this.maskRead.age++;
    if (!this.maskRead && this.stepsSinceMask >= MASK_EVERY) this.startMaskRead(verts);
  }

  /** After a step pass: the pass's output becomes live; the two now differ on the wet tiles. */
  private swapAll(fields: Field[]): void {
    for (const f of fields) {
      f.swap();
      f.diverged.set(this.need);
    }
  }

  /** Before a step over `tiles`: scratch must equal live everywhere the step won't draw. */
  private syncScratch(tiles: Uint8Array): void {
    const groups: Field[][] = [
      [this.f.water, this.f.wetA, this.f.wetB],
      [this.f.dryA, this.f.dryB],
      [this.f.salt],
    ];
    for (const fields of groups) {
      const todo = new Uint8Array(tiles.length);
      let any = false;
      for (const f of fields)
        for (let i = 0; i < todo.length; i++)
          if (f.diverged[i] && !tiles[i]) {
            todo[i] = 1;
            any = true;
          }
      if (!any) continue;
      const verts = this.uploadTiles(todo);
      this.targets.bind(fields.map((f) => f.tmp), this.SW, this.SH);
      const prog = this.copyProg(fields.length);
      const tex: Record<string, WebGLTexture> = {};
      fields.forEach((f, i) => (tex[`uT${i}`] = f.tex));
      prog.use().textures(tex);
      this.gl.drawArrays(this.gl.TRIANGLES, 0, verts);
      for (const f of fields) for (let i = 0; i < todo.length; i++) if (todo[i]) f.diverged[i] = 0;
    }
  }

  /** The paper's relief into a texture (w × h cells, `scale` cells per sheet pixel). */
  private drawPaper(tex: WebGLTexture, w: number, h: number, scale: number): void {
    this.targets.bind([tex], w, h);
    this.progs.paper
      .use()
      .f("uSeed", (this.seed % 9973) / 9973)
      .f("uScale", scale)
      .f("uGrain", this.paper.grain)
      .f("uSurface", SURFACES.indexOf(this.paper.surface));
    this.drawFull();
  }

  /** Another paper under the same painting (the host picked one). */
  setPaper(paper: Paper): void {
    if (paper === this.paper) return;
    this.paper = paper;
    this.drawPaper(this.displayPaper, SHEET_W, SHEET_H, 1);
    this.drawPaper(this.simPaper, this.SW, this.SH, this.scale);
    this.dirty.fill(1);
  }

  /** Catching up on history: let what's wet dry quickly, then settle everything that's left. */
  fastDry(): void {
    for (let i = 0; i < FAST_DRY_STEPS && this.busy; i++) this.step(FAST_DRY_BOOST);
    const verts = this.uploadTiles(this.need);
    if (verts) {
      const { water, wetA, wetB, dryA, dryB } = this.f;
      this.targets.bind([wetA.tmp, wetB.tmp, dryA.tmp, dryB.tmp], this.SW, this.SH);
      this.progs.dryAll().use().textures({ uWetA: wetA.tex, uWetB: wetB.tex, uDryA: dryA.tex, uDryB: dryB.tex });
      this.gl.drawArrays(this.gl.TRIANGLES, 0, verts);
      this.copyBack([wetA, wetB, dryA, dryB], verts);
      for (const fl of [water, this.f.salt]) {
        this.clearTex(fl.tex, this.SW, this.SH);
        this.clearTex(fl.tmp, this.SW, this.SH);
        fl.diverged.fill(0);
      }
      this.saltActive = false;
      for (let i = 0; i < this.need.length; i++) if (this.need[i]) this.dirty[i] = 1;
    }
    this.need.fill(0);
    this.stampedSince.fill(0);
    this.dropMaskRead();
  }

  // ---- finding the wet tiles ----

  /** Ask the GPU which tiles are wet; the answer comes back a frame or so later. */
  private startMaskRead(verts: number): void {
    const gl = this.gl;
    const m1w = Math.ceil(this.SW / 8), m1h = Math.ceil(this.SH / 8);
    // step 1 over the simulated tiles (the same quads, in clip space, line up with the 8×8 blocks)
    this.clearTex(this.mask1, m1w, m1h);
    this.progs.mask1.use().textures({ uW: this.f.water.tex, uWetA: this.f.wetA.tex, uWetB: this.f.wetB.tex }).f("uSimSize", this.SW, this.SH);
    gl.drawArrays(gl.TRIANGLES, 0, verts);
    this.targets.bind([this.mask2], this.tilesX, this.tilesY);
    this.progs.mask2.use().textures({ uM: this.mask1 });
    this.drawFull();
    const buf = gl.createBuffer()!;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buf);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, this.tilesX * this.tilesY * 4, gl.STREAM_READ);
    gl.readPixels(0, 0, this.tilesX, this.tilesY, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!;
    gl.flush();
    this.maskRead = { buf, fence, age: 0 };
    this.stampedSince.fill(0);
    this.stepsSinceMask = 0;
  }

  /** Use the wet-tile answer once it's there (or wait for it if it's getting old). */
  private updateNeed(): void {
    const r = this.maskRead;
    if (!r) return;
    const gl = this.gl;
    const status = gl.getSyncParameter(r.fence, gl.SYNC_STATUS);
    if (status !== gl.SIGNALED && r.age < MASK_MAX_AGE) return;
    const px = new Uint8Array(this.tilesX * this.tilesY * 4);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, r.buf);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, px);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    this.dropMaskRead();
    // Wet tiles and their neighbours (water spreads at most a cell a step), plus anything painted since.
    const X = this.tilesX, Y = this.tilesY;
    const next = new Uint8Array(X * Y);
    for (let y = 0; y < Y; y++)
      for (let x = 0; x < X; x++) {
        if (!px[(y * X + x) * 4]) continue;
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy;
            if (nx >= 0 && ny >= 0 && nx < X && ny < Y) next[ny * X + nx] = 1;
          }
      }
    for (let i = 0; i < next.length; i++) this.need[i] = next[i] | this.stampedSince[i];
  }

  private dropMaskRead(): void {
    if (!this.maskRead) return;
    this.gl.deleteSync(this.maskRead.fence);
    this.gl.deleteBuffer(this.maskRead.buf);
    this.maskRead = null;
  }

  // ---- picture ----

  private renderComposite(): void {
    const verts = this.uploadTiles(this.dirty);
    if (!verts) return;
    this.drawPicture(this.composite, this.picture, verts);
    this.dirty.fill(0);
  }

  /** Colour from pigment, into `tex` at `picture` × the sheet's resolution, over the uploaded quads. */
  private drawPicture(tex: WebGLTexture, picture: number, verts: number): void {
    const { water, wetA, wetB, dryA, dryB } = this.f;
    const W = SHEET_W * picture, H = SHEET_H * picture;
    // The paper's relief at the picture's resolution: the sheet's own, or the simulation's when that matches.
    const paper = picture === 1 ? this.displayPaper : this.simPaper;
    this.targets.bind([tex], W, H);
    this.progs.composite
      .use()
      .textures({ uW: water.tex, uWetA: wetA.tex, uWetB: wetB.tex, uDryA: dryA.tex, uDryB: dryB.tex, uPaper: paper })
      .f("uSize", W, H)
      .f("uSimSize", this.SW, this.SH)
      .f("uScale", this.SW / W)
      .f("uBump", PARAMS.bump * picture * this.paper.relief)
      .f("uPaperColor", ...this.paper.color);
    this.gl.drawArrays(this.gl.TRIANGLES, 0, verts);
  }

  render(view: SheetView, dpr: number): void {
    this.renderComposite();
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this.progs.blit
      .use()
      .textures({ uTex: this.composite })
      .f("uT", view.tx * dpr, view.ty * dpr)
      .f("uK", view.k * dpr)
      .f("uRot", Math.cos(view.angle), Math.sin(view.angle))
      .f("uCanvasH", this.canvas.height)
      .f("uSize", SHEET_W, SHEET_H)
      .f("uDesk", 0.86, 0.83, 0.78);
    this.drawFull();
  }

  /** The sheet as a PNG at full resolution. */
  async toPng(): Promise<Blob> {
    const gl = this.gl;
    // Always at full resolution, even when the screen gets a softer picture.
    const full = this.picture === 1 ? this.composite : makeTexture(gl, SHEET_W, SHEET_H, "rgba8");
    if (full === this.composite) this.dirty.fill(0);
    this.drawPicture(full, 1, this.uploadFull());
    const px = new Uint8Array(SHEET_W * SHEET_H * 4);
    gl.readPixels(0, 0, SHEET_W, SHEET_H, gl.RGBA, gl.UNSIGNED_BYTE, px);
    if (full !== this.composite) gl.deleteTexture(full);
    const c = document.createElement("canvas");
    c.width = SHEET_W;
    c.height = SHEET_H;
    const ctx = c.getContext("2d")!;
    const img = ctx.createImageData(SHEET_W, SHEET_H);
    const row = SHEET_W * 4;
    for (let y = 0; y < SHEET_H; y++) img.data.set(px.subarray((SHEET_H - 1 - y) * row, (SHEET_H - y) * row), y * row);
    ctx.putImageData(img, 0, 0);
    return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("PNG export failed"))), "image/png"));
  }

  // ---- snapshots for late joiners ----

  exportSnapshot(): Promise<Snapshot> {
    const gl = this.gl;
    const W = this.SW, H = this.SH;
    const tex = makeTexture(gl, W, H * 3, "rgba8");
    this.targets.bind([tex], W, H * 3);
    const { wetA, wetB, dryA, dryB } = this.f;
    this.progs.pack().use().textures({ uWetA: wetA.tex, uWetB: wetB.tex, uDryA: dryA.tex, uDryB: dryB.tex }).f("uH", H);
    this.drawFull();
    const px = new Uint8ClampedArray(W * H * 3 * 4);
    gl.readPixels(0, 0, W, H * 3, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.deleteTexture(tex);
    // Rows stay in GL order (bottom first); loadSnapshot reads them back the same way.
    return encodeSnapshotImage(px, W, H).then((image) => ({ w: W, h: H, image }));
  }

  async loadSnapshot(s: Snapshot): Promise<void> {
    const px = await decodeSnapshotImage(s.image, s.w, s.h);
    const gl = this.gl;
    const tex = makeTexture(gl, 1, 1, "rgba8", true);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, s.w, s.h * 3, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(px.buffer));
    this.clear();
    this.targets.bind([this.f.dryA.tex, this.f.dryB.tex], this.SW, this.SH);
    this.progs.unpack().use().textures({ uSnap: tex }).f("uSnapSize", s.w, s.h).f("uSimSize", this.SW, this.SH);
    this.drawFull();
    this.f.dryA.diverged.fill(1);
    this.f.dryB.diverged.fill(1);
    gl.deleteTexture(tex);
    this.dirty.fill(1);
  }

  // ---- measuring ----

  /** Milliseconds for one simulation step over the whole sheet (empty sheet, so nothing changes). */
  benchmark(steps = 4): number {
    const gl = this.gl;
    const px = new Uint8Array(4);
    const sync = () => {
      this.targets.bind([this.composite], SHEET_W, SHEET_H);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    };
    this.need.fill(1);
    this.step();
    sync();
    const t0 = performance.now();
    let n = 0;
    // A slow device shows itself in one step; don't keep it waiting for more.
    while (n < steps && (n === 0 || performance.now() - t0 < 60)) {
      this.need.fill(1);
      this.dropMaskRead();
      this.step();
      sync();
      n++;
    }
    const ms = (performance.now() - t0) / n;
    this.need.fill(0);
    this.dropMaskRead();
    return ms;
  }

  info(): Record<string, unknown> {
    return {
      kind: this.kind,
      precision: this.precision,
      ...(this.precision === "16f" ? { rounding: this.ditherBias === 0 ? "truncates" : "nearest" } : {}),
      quality: this.quality,
      scale: this.scale,
      stepSeconds: +this.stepSeconds.toFixed(4),
      wetTiles: this.need.reduce((a, v) => a + v, 0),
      tiles: this.need.length,
    };
  }
}
