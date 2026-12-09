import { makeTexture, PingPong, Program, Targets } from "./gl";
import { BLIT_FS, COMPOSITE_FS, DAB_PENCIL_FS, DAB_WET_FS, EDGE_FS, FLOW_FS, MAX_DABS, PAPER_FS, SETTLE_FS } from "./shaders";

import { SHEET_H, SHEET_W } from "../../../shared/protocol.ts";

export { SHEET_H, SHEET_W };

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
  kind: "wet" | "pencil";
  water: number;
  pigment: number;
  smudge: number;
  /** share of dry paint a dab picks back up (water brush) */
  scrub: number;
  /** amount of each of the 8 pigments, sums to 1 */
  mix: number[];
  dabs: Dab[];
}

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
  gran: 0.6,
  lift: 0.003,
  dryAt: 0.008,
  wFull: 0.6,
  bump: 9.0,
};

export const STEP_SECONDS = 1 / 60;

export class Engine {
  readonly gl: WebGL2RenderingContext;
  private targets: Targets;
  private water: PingPong;
  private wetA: PingPong;
  private wetB: PingPong;
  private dryA: PingPong;
  private dryB: PingPong;
  private paper: WebGLTexture;
  private edge: WebGLTexture;
  private composite: WebGLTexture;
  private progs: Record<"paper" | "edge" | "dabWet" | "dabPencil" | "flow" | "settle" | "composite" | "blit", Program>;
  private dabBuf = new Float32Array(MAX_DABS * 4);
  private dirBuf = new Float32Array(MAX_DABS * 4);
  private dirty = true;

  constructor(readonly canvas: HTMLCanvasElement, seed: number) {
    const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error("This browser has no WebGL2.");
    if (!gl.getExtension("EXT_color_buffer_float")) throw new Error("This device can't render to float textures.");
    this.gl = gl;
    this.targets = new Targets(gl);
    const W = SHEET_W, H = SHEET_H;
    this.water = new PingPong(gl, W, H, "r32f");
    this.wetA = new PingPong(gl, W, H, "rgba32f");
    this.wetB = new PingPong(gl, W, H, "rgba32f");
    this.dryA = new PingPong(gl, W, H, "rgba32f");
    this.dryB = new PingPong(gl, W, H, "rgba32f");
    this.paper = makeTexture(gl, W, H, "rgba16f");
    this.edge = makeTexture(gl, W, H, "r16f");
    this.composite = makeTexture(gl, W, H, "rgba8", true);
    this.progs = {
      paper: new Program(gl, PAPER_FS),
      edge: new Program(gl, EDGE_FS),
      dabWet: new Program(gl, DAB_WET_FS),
      dabPencil: new Program(gl, DAB_PENCIL_FS),
      flow: new Program(gl, FLOW_FS),
      settle: new Program(gl, SETTLE_FS),
      composite: new Program(gl, COMPOSITE_FS),
      blit: new Program(gl, BLIT_FS),
    };
    gl.bindVertexArray(gl.createVertexArray());
    this.clear();
    this.makePaper(seed);
  }

  private draw(): void {
    this.gl.drawArrays(this.gl.TRIANGLES, 0, 3);
  }

  clear(): void {
    const gl = this.gl;
    for (const pp of [this.water, this.wetA, this.wetB, this.dryA, this.dryB]) {
      for (const t of [pp.cur, pp.next]) {
        this.targets.bind([t], SHEET_W, SHEET_H);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
    }
    this.dirty = true;
  }

  private makePaper(seed: number): void {
    this.targets.bind([this.paper], SHEET_W, SHEET_H);
    this.progs.paper.use().f("uSeed", (seed % 9973) / 9973);
    this.draw();
  }

  /** Apply brush stamps. Dab y is measured from the top of the sheet. */
  stamp(st: Stamp): void {
    for (let i = 0; i < st.dabs.length; i += MAX_DABS) this.stampBatch(st, st.dabs.slice(i, i + MAX_DABS));
    this.dirty = true;
  }

  private stampBatch(st: Stamp, dabs: Dab[]): void {
    this.dabBuf.fill(0);
    this.dirBuf.fill(0);
    dabs.forEach((d, i) => {
      this.dabBuf.set([d.x, SHEET_H - d.y, d.r, d.s], i * 4);
      this.dirBuf.set([d.dx, -d.dy, 0, 0], i * 4);
    });
    const m = st.mix;
    if (st.kind === "wet") {
      this.targets.bind([this.water.next, this.wetA.next, this.wetB.next, this.dryA.next, this.dryB.next], SHEET_W, SHEET_H);
      this.progs.dabWet
        .use()
        .textures({
          uW: this.water.cur,
          uWetA: this.wetA.cur,
          uWetB: this.wetB.cur,
          uDryA: this.dryA.cur,
          uDryB: this.dryB.cur,
          uPaper: this.paper,
        })
        .i("uCount", dabs.length)
        .vec4v("uDab", this.dabBuf)
        .vec4v("uDir", this.dirBuf)
        .f("uWater", st.water)
        .f("uPigment", st.pigment)
        .f("uSmudge", st.smudge)
        .f("uScrub", st.scrub)
        .f("uPigA", m[0], m[1], m[2], m[3])
        .f("uPigB", m[4], m[5], m[6], m[7])
        .f("uSize", SHEET_W, SHEET_H);
      this.draw();
      this.water.swap();
      this.wetA.swap();
      this.wetB.swap();
      this.dryA.swap();
      this.dryB.swap();
    } else {
      this.targets.bind([this.dryA.next, this.dryB.next], SHEET_W, SHEET_H);
      this.progs.dabPencil
        .use()
        .textures({ uDryA: this.dryA.cur, uDryB: this.dryB.cur, uPaper: this.paper })
        .i("uCount", dabs.length)
        .vec4v("uDab", this.dabBuf)
        .f("uPigment", st.pigment)
        .f("uPigA", m[0], m[1], m[2], m[3])
        .f("uPigB", m[4], m[5], m[6], m[7]);
      this.draw();
      this.dryA.swap();
      this.dryB.swap();
    }
  }

  /** One simulation step: water flows and evaporates, pigment settles or lifts. */
  step(): void {
    const P = PARAMS;
    this.targets.bind([this.edge], SHEET_W, SHEET_H);
    this.progs.edge.use().textures({ uW: this.water.cur }).f("uSize", SHEET_W, SHEET_H).f("uWet", P.wet);
    this.draw();

    this.targets.bind([this.water.next, this.wetA.next, this.wetB.next], SHEET_W, SHEET_H);
    this.progs.flow
      .use()
      .textures({ uW: this.water.cur, uWetA: this.wetA.cur, uWetB: this.wetB.cur, uPaper: this.paper, uEdge: this.edge })
      .f("uSize", SHEET_W, SHEET_H)
      .f("uFlow", P.flow)
      .f("uGrav", P.grav)
      .f("uEvap", P.evap)
      .f("uEdgeEvap", P.edgeEvap)
      .f("uWet", P.wet)
      .f("uSpread", P.spread)
      .f("uCarry", P.carry)
      .f("uDrift", P.drift);
    this.draw();
    this.water.swap();
    this.wetA.swap();
    this.wetB.swap();

    this.targets.bind([this.wetA.next, this.wetB.next, this.dryA.next, this.dryB.next], SHEET_W, SHEET_H);
    this.progs.settle
      .use()
      .textures({
        uW: this.water.cur,
        uWetA: this.wetA.cur,
        uWetB: this.wetB.cur,
        uDryA: this.dryA.cur,
        uDryB: this.dryB.cur,
        uPaper: this.paper,
      })
      .f("uDep", P.dep)
      .f("uGran", P.gran)
      .f("uLift", P.lift)
      .f("uDryAt", P.dryAt)
      .f("uWFull", P.wFull);
    this.draw();
    this.wetA.swap();
    this.wetB.swap();
    this.dryA.swap();
    this.dryB.swap();
    this.dirty = true;
  }

  private renderComposite(): void {
    if (!this.dirty) return;
    this.targets.bind([this.composite], SHEET_W, SHEET_H);
    this.progs.composite
      .use()
      .textures({
        uW: this.water.cur,
        uWetA: this.wetA.cur,
        uWetB: this.wetB.cur,
        uDryA: this.dryA.cur,
        uDryB: this.dryB.cur,
        uPaper: this.paper,
      })
      .f("uSize", SHEET_W, SHEET_H)
      .f("uBump", PARAMS.bump);
    this.draw();
    this.dirty = false;
  }

  /** Draw the sheet into the canvas at `rect` (CSS pixels from the top-left, scaled by dpr). */
  /** Draw the sheet: its centre at (tx, ty) CSS pixels, k CSS pixels per sheet pixel, turned by angle. */
  render(view: { k: number; angle: number; tx: number; ty: number }, dpr: number): void {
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
    this.draw();
  }

  /** The sheet as a PNG at full simulation resolution. */
  async toPng(): Promise<Blob> {
    this.dirty = true;
    this.renderComposite();
    const gl = this.gl;
    const px = new Uint8Array(SHEET_W * SHEET_H * 4);
    gl.readPixels(0, 0, SHEET_W, SHEET_H, gl.RGBA, gl.UNSIGNED_BYTE, px);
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
}
