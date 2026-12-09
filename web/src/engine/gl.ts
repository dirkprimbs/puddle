// Small WebGL2 helpers: programs, float textures, ping-pong pairs and MRT framebuffers.

export const FULLSCREEN_VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

export class Program {
  readonly prog: WebGLProgram;
  private uniforms = new Map<string, WebGLUniformLocation | null>();

  constructor(private gl: WebGL2RenderingContext, fs: string, vs = FULLSCREEN_VS) {
    const p = gl.createProgram()!;
    gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
    gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error("Program link failed: " + gl.getProgramInfoLog(p));
    }
    this.prog = p;
  }

  use(): this {
    this.gl.useProgram(this.prog);
    return this;
  }

  loc(name: string): WebGLUniformLocation | null {
    if (!this.uniforms.has(name)) this.uniforms.set(name, this.gl.getUniformLocation(this.prog, name));
    return this.uniforms.get(name)!;
  }

  /** Bind textures to consecutive units and point the named samplers at them. */
  textures(map: Record<string, WebGLTexture>): this {
    const gl = this.gl;
    let unit = 0;
    for (const [name, tex] of Object.entries(map)) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(this.loc(name), unit);
      unit++;
    }
    return this;
  }

  f(name: string, ...v: number[]): this {
    const l = this.loc(name);
    const gl = this.gl;
    if (v.length === 1) gl.uniform1f(l, v[0]);
    else if (v.length === 2) gl.uniform2f(l, v[0], v[1]);
    else if (v.length === 3) gl.uniform3f(l, v[0], v[1], v[2]);
    else gl.uniform4f(l, v[0], v[1], v[2], v[3]);
    return this;
  }

  i(name: string, v: number): this {
    this.gl.uniform1i(this.loc(name), v);
    return this;
  }

  vec4v(name: string, data: Float32Array): this {
    this.gl.uniform4fv(this.loc(name), data);
    return this;
  }
}

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s);
    const numbered = src.split("\n").map((l, i) => `${i + 1}: ${l}`).join("\n");
    throw new Error(`Shader compile failed: ${log}\n${numbered}`);
  }
  return s;
}

export type TexFormat = "r16f" | "r32f" | "rgba32f" | "rgba16f" | "rgba8";

const FORMATS = {
  r16f: [WebGL2RenderingContext.R16F, WebGL2RenderingContext.RED, WebGL2RenderingContext.HALF_FLOAT],
  r32f: [WebGL2RenderingContext.R32F, WebGL2RenderingContext.RED, WebGL2RenderingContext.FLOAT],
  rgba32f: [WebGL2RenderingContext.RGBA32F, WebGL2RenderingContext.RGBA, WebGL2RenderingContext.FLOAT],
  rgba16f: [WebGL2RenderingContext.RGBA16F, WebGL2RenderingContext.RGBA, WebGL2RenderingContext.HALF_FLOAT],
  rgba8: [WebGL2RenderingContext.RGBA8, WebGL2RenderingContext.RGBA, WebGL2RenderingContext.UNSIGNED_BYTE],
} as const;

export function makeTexture(gl: WebGL2RenderingContext, w: number, h: number, format: TexFormat, linear = false): WebGLTexture {
  const t = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, t);
  const [internal, fmt, type] = FORMATS[format];
  gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, fmt, type, null);
  const filter = linear ? gl.LINEAR : gl.NEAREST;
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

/** Two textures of one simulation field: read from `cur`, write into `next`, then swap. */
export class PingPong {
  cur: WebGLTexture;
  next: WebGLTexture;
  constructor(gl: WebGL2RenderingContext, w: number, h: number, format: TexFormat) {
    this.cur = makeTexture(gl, w, h, format);
    this.next = makeTexture(gl, w, h, format);
  }
  swap(): void {
    [this.cur, this.next] = [this.next, this.cur];
  }
}

/** Framebuffers for sets of output textures, created on first use and cached. */
export class Targets {
  private cache = new Map<string, WebGLFramebuffer>();
  private ids = new WeakMap<WebGLTexture, number>();
  private nextId = 1;

  constructor(private gl: WebGL2RenderingContext) {}

  bind(textures: WebGLTexture[], w: number, h: number): void {
    const gl = this.gl;
    const key = textures.map((t) => this.id(t)).join(",");
    let fb = this.cache.get(key);
    if (!fb) {
      fb = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      textures.forEach((t, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0));
      gl.drawBuffers(textures.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE) throw new Error("Framebuffer incomplete: 0x" + status.toString(16));
      this.cache.set(key, fb);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.viewport(0, 0, w, h);
  }

  private id(t: WebGLTexture): number {
    let id = this.ids.get(t);
    if (!id) {
      id = this.nextId++;
      this.ids.set(t, id);
    }
    return id;
  }
}
