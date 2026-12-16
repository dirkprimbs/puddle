// Wire format shared by the browser and the board server.
//
// Strokes travel as the painter's pointer path, not as pixels: every browser
// replays the path through the same brush logic. Binary frames carry strokes
// and cursors; small JSON text frames carry everything else.
//
// Only erasable TypeScript here (no enums), so Node can run it directly.

export const SHEET_W = 1200;
export const SHEET_H = 800;
export const PIGMENT_COUNT = 8;
export const TOOL_NAMES = ["wash", "water", "pencil", "salt"] as const;
export const SIZE_MIN = 0.3;
export const SIZE_MAX = 3;

/** Coordinates travel as u16 in 1/16 sheet pixel. */
const COORD_SCALE = 16;
/** Points per stroke chunk; a browser sends a chunk about every 50 ms. */
export const MAX_POINTS = 200;

export const MSG_STROKE = 1; // browser -> server
export const MSG_CURSOR = 2; // browser -> server
export const MSG_STROKE_STAMPED = 3; // server -> browsers
export const MSG_CURSOR_STAMPED = 4; // server -> browsers
export const MSG_SNAPSHOT = 5; // keeper browser -> server
export const MSG_SNAPSHOT_STAMPED = 6; // server -> a joining browser

/**
 * Biggest snapshot picture the server takes. A sheet painted over edge to edge
 * comes to about 0.5 MB as a JPEG; a usual one is well under 100 KB.
 */
export const SNAPSHOT_MAX_BYTES = 1536 * 1024;

export interface StrokePoint {
  /** sheet pixels, y down from the top */
  x: number;
  y: number;
  /** pressure 0..1 */
  p: number;
  /** ms since the stroke began */
  t: number;
}

export interface StrokeChunk {
  /** unique per painter */
  strokeId: number;
  start: boolean;
  end: boolean;
  tool: number;
  pigment: number;
  size: number;
  points: StrokePoint[];
}

export interface StampedChunk extends StrokeChunk {
  /** board-wide order */
  seq: number;
  clientId: number;
  /** ms since the board was created, by the server's clock */
  time: number;
}

export interface Cursor {
  clientId: number;
  x: number;
  y: number;
}

const BODY_HEAD = 4 + 1 + 1 + 1 + 2 + 2; // strokeId, flags, tool, pigment, size, count
const POINT_BYTES = 7; // x u16, y u16, p u8, t u16
const STAMP_HEAD = 1 + 4 + 2 + 4; // type, seq, clientId, time

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const isNum = (v: number) => typeof v === "number" && Number.isFinite(v);

/** Bring a chunk inside the rules; returns null if it can't be. */
export function sanitizeChunk(c: StrokeChunk): StrokeChunk | null {
  if (!isNum(c.strokeId) || !isNum(c.tool) || !isNum(c.pigment) || !isNum(c.size)) return null;
  if (c.tool < 0 || c.tool >= TOOL_NAMES.length || c.pigment < 0 || c.pigment >= PIGMENT_COUNT) return null;
  if (!Array.isArray(c.points) || c.points.length > MAX_POINTS) return null;
  const points: StrokePoint[] = [];
  for (const p of c.points) {
    if (!isNum(p.x) || !isNum(p.y) || !isNum(p.p) || !isNum(p.t)) return null;
    points.push({
      x: clamp(p.x, -40, SHEET_W + 40),
      y: clamp(p.y, -40, SHEET_H + 40),
      p: clamp(p.p, 0, 1),
      t: clamp(Math.round(p.t), 0, 65535),
    });
  }
  return {
    strokeId: Math.trunc(c.strokeId) >>> 0,
    start: !!c.start,
    end: !!c.end,
    tool: Math.trunc(c.tool),
    pigment: Math.trunc(c.pigment),
    size: clamp(c.size, SIZE_MIN, SIZE_MAX),
    points,
  };
}

// Coordinates are stored with a 40 px margin so strokes may start just off the sheet.
const encX = (x: number) => Math.round((x + 40) * COORD_SCALE);
const decX = (v: number) => v / COORD_SCALE - 40;

function writeBody(v: DataView, o: number, c: StrokeChunk): void {
  v.setUint32(o, c.strokeId >>> 0, true);
  v.setUint8(o + 4, (c.start ? 1 : 0) | (c.end ? 2 : 0));
  v.setUint8(o + 5, c.tool);
  v.setUint8(o + 6, c.pigment);
  v.setUint16(o + 7, Math.round(c.size * 1000), true);
  v.setUint16(o + 9, c.points.length, true);
  let q = o + BODY_HEAD;
  for (const p of c.points) {
    v.setUint16(q, clamp(encX(p.x), 0, 65535), true);
    v.setUint16(q + 2, clamp(encX(p.y), 0, 65535), true);
    v.setUint8(q + 4, Math.round(p.p * 255));
    v.setUint16(q + 5, p.t, true);
    q += POINT_BYTES;
  }
}

function readBody(v: DataView, o: number): StrokeChunk | null {
  if (v.byteLength < o + BODY_HEAD) return null;
  const n = v.getUint16(o + 9, true);
  if (n > MAX_POINTS || v.byteLength !== o + BODY_HEAD + n * POINT_BYTES) return null;
  const flags = v.getUint8(o + 4);
  const points: StrokePoint[] = [];
  let q = o + BODY_HEAD;
  for (let i = 0; i < n; i++) {
    points.push({
      x: decX(v.getUint16(q, true)),
      y: decX(v.getUint16(q + 2, true)),
      p: v.getUint8(q + 4) / 255,
      t: v.getUint16(q + 5, true),
    });
    q += POINT_BYTES;
  }
  return sanitizeChunk({
    strokeId: v.getUint32(o, true),
    start: (flags & 1) !== 0,
    end: (flags & 2) !== 0,
    tool: v.getUint8(o + 5),
    pigment: v.getUint8(o + 6),
    size: v.getUint16(o + 7, true) / 1000,
    points,
  });
}

function view(buf: ArrayBuffer | Uint8Array): DataView {
  return buf instanceof Uint8Array ? new DataView(buf.buffer, buf.byteOffset, buf.byteLength) : new DataView(buf);
}

/** The type byte of a binary frame, or -1. */
export function messageType(buf: ArrayBuffer | Uint8Array): number {
  const v = view(buf);
  return v.byteLength ? v.getUint8(0) : -1;
}

export function encodeStroke(c: StrokeChunk): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(1 + BODY_HEAD + c.points.length * POINT_BYTES);
  const v = view(out);
  v.setUint8(0, MSG_STROKE);
  writeBody(v, 1, c);
  return out;
}

export function decodeStroke(buf: ArrayBuffer | Uint8Array): StrokeChunk | null {
  const v = view(buf);
  if (v.byteLength < 1 || v.getUint8(0) !== MSG_STROKE) return null;
  return readBody(v, 1);
}

export function encodeStamped(c: StrokeChunk, seq: number, clientId: number, time: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(STAMP_HEAD + BODY_HEAD + c.points.length * POINT_BYTES);
  const v = view(out);
  v.setUint8(0, MSG_STROKE_STAMPED);
  v.setUint32(1, seq >>> 0, true);
  v.setUint16(5, clientId, true);
  v.setUint32(7, Math.max(0, Math.round(time)) >>> 0, true);
  writeBody(v, STAMP_HEAD, c);
  return out;
}

export function decodeStamped(buf: ArrayBuffer | Uint8Array): StampedChunk | null {
  const v = view(buf);
  if (v.byteLength < STAMP_HEAD || v.getUint8(0) !== MSG_STROKE_STAMPED) return null;
  const body = readBody(v, STAMP_HEAD);
  if (!body) return null;
  return { ...body, seq: v.getUint32(1, true), clientId: v.getUint16(5, true), time: v.getUint32(7, true) };
}

export function encodeCursor(x: number, y: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(5);
  const v = view(out);
  v.setUint8(0, MSG_CURSOR);
  v.setUint16(1, clamp(encX(x), 0, 65535), true);
  v.setUint16(3, clamp(encX(y), 0, 65535), true);
  return out;
}

export function decodeCursor(buf: ArrayBuffer | Uint8Array): { x: number; y: number } | null {
  const v = view(buf);
  if (v.byteLength !== 5 || v.getUint8(0) !== MSG_CURSOR) return null;
  return { x: clamp(decX(v.getUint16(1, true)), -40, SHEET_W + 40), y: clamp(decX(v.getUint16(3, true)), -40, SHEET_H + 40) };
}

export function encodeCursorStamped(clientId: number, x: number, y: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(7);
  const v = view(out);
  v.setUint8(0, MSG_CURSOR_STAMPED);
  v.setUint16(1, clientId, true);
  v.setUint16(3, clamp(encX(x), 0, 65535), true);
  v.setUint16(5, clamp(encX(y), 0, 65535), true);
  return out;
}

export function decodeCursorStamped(buf: ArrayBuffer | Uint8Array): Cursor | null {
  const v = view(buf);
  if (v.byteLength !== 7 || v.getUint8(0) !== MSG_CURSOR_STAMPED) return null;
  return { clientId: v.getUint16(1, true), x: decX(v.getUint16(3, true)), y: decX(v.getUint16(5, true)) };
}

// ---- snapshots: the sheet as a picture for painters who join late ----
// [type u8][seq u32][w u16][h u16][picture bytes]; seq is the last stroke chunk
// the picture includes, w × h the simulation's size. The picture holds the
// pigment, see web/src/engine/snapshot.ts: a JPEG of 4w × 2h (eight grey
// tiles), or, from pages before that, a PNG of w × 3h.

const SNAP_HEAD = 1 + 4 + 2 + 2;

export interface SnapshotFrame {
  seq: number;
  w: number;
  h: number;
  image: Uint8Array<ArrayBuffer>;
}

export function encodeSnapshot(type: typeof MSG_SNAPSHOT | typeof MSG_SNAPSHOT_STAMPED, s: SnapshotFrame): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(SNAP_HEAD + s.image.byteLength);
  const v = view(out);
  v.setUint8(0, type);
  v.setUint32(1, s.seq >>> 0, true);
  v.setUint16(5, s.w, true);
  v.setUint16(7, s.h, true);
  out.set(s.image, SNAP_HEAD);
  return out;
}

const PNG_START = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]; // signature, IHDR

/**
 * What kind of picture the bytes start as, and the size its header states.
 * Null for anything but a PNG or a JPEG.
 */
export function pictureSize(b: Uint8Array): { type: "png" | "jpeg"; w: number; h: number } | null {
  if (b.byteLength < 24) return null;
  if (PNG_START.every((v, i) => b[i] === v)) {
    const v = view(b);
    return { type: "png", w: v.getUint32(16), h: v.getUint32(20) };
  }
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  // JPEG: walk the segments up to the frame header, which holds the size.
  let i = 2;
  while (i + 9 <= b.byteLength) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xff) {
      i++; // padding
      continue;
    }
    const len = (b[i + 2] << 8) | b[i + 3];
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return { type: "jpeg", h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
    }
    if (len < 2 || marker === 0xda || marker === 0xd9) return null; // picture data before any size
    i += 2 + len;
  }
  return null;
}

/**
 * Null unless the frame holds a picture of exactly the size a snapshot of
 * w × h has: it is the one thing a painter's browser passes to the others
 * nearly as it is, so nothing else gets through (no other file type, no
 * picture that unpacks to something huge).
 */
export function decodeSnapshot(buf: ArrayBuffer | Uint8Array): SnapshotFrame | null {
  const v = view(buf);
  if (v.byteLength <= SNAP_HEAD) return null;
  const t = v.getUint8(0);
  if (t !== MSG_SNAPSHOT && t !== MSG_SNAPSHOT_STAMPED) return null;
  const w = v.getUint16(5, true), h = v.getUint16(7, true);
  if (w < 1 || h < 1 || w > SHEET_W || h > SHEET_H) return null;
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const image = bytes.slice(SNAP_HEAD);
  const size = pictureSize(image);
  if (!size) return null;
  const fits = size.type === "jpeg" ? size.w === w * 4 && size.h === h * 2 : size.w === w && size.h === h * 3;
  return fits ? { seq: v.getUint32(1, true), w, h, image } : null;
}

// ---- JSON control messages ----

export interface Peer {
  id: number;
  name: string;
}

export type ServerControl =
  | {
      type: "welcome";
      you: Peer;
      peers: Peer[];
      /** last seq in the board's history; stamped chunks up to it are history */
      seq: number;
      /** ms since the board was created */
      boardTime: number;
      /** when the board will dry up, ms since epoch */
      expiresAt: number;
      /** seq at the host's last "clear"; a browser that saw less must clear its sheet */
      clearSeq: number;
      /**
       * A snapshot frame up to this seq follows: the browser replaces its sheet
       * with it, then gets only the strokes after it.
       */
      snapshot?: number;
      /** the host's current prompt, if one was given recently */
      prompt?: string;
      /** the sheet's paper and colours (indices into PAPERS and PALETTES) */
      paper: number;
      palette: number;
      /** the host has paused painting for everyone but themselves */
      paused?: boolean;
      /** you joined as a watcher (the projector view): you see everything and paint nothing */
      watcher?: boolean;
    }
  | { type: "join"; peer: Peer }
  | { type: "leave"; id: number }
  | { type: "expires"; expiresAt: number }
  | { type: "rename"; id: number; name: string }
  /** you are this sheet's host */
  | { type: "host" }
  /** the host cleared the sheet */
  | { type: "clear"; clearSeq: number }
  /** you (don't) keep the sheet's snapshot up to date for late joiners */
  | { type: "keeper"; on: boolean }
  /** the host picked another paper or other colours */
  | { type: "look"; paper: number; palette: number }
  /** the host's hair dryer: wet paint dries now */
  | { type: "dry" }
  /** something to paint, from the host */
  | { type: "prompt"; text: string }
  /** a painter waves at a spot on the sheet */
  | { type: "wave"; id: number; x: number; y: number }
  /** the host paused painting, or let everyone paint again */
  | { type: "pause"; on: boolean }
  /** the host took you off this sheet; the connection closes next */
  | { type: "removed" }
  | { type: "full" }
  /** the sheet dried up (or the host finished it): no more painting */
  | { type: "dried"; byHost?: boolean };

/** Text frames a browser sends. */
export type ClientControl =
  | { type: "rename"; name: string }
  /** claim the host role with this sheet's secret (the first painter sets it) */
  | { type: "host"; secret: string }
  /** host only: wipe the sheet for everyone */
  | { type: "clear" }
  /** host only: pick the sheet's paper and/or colours (indices into PAPERS and PALETTES) */
  | { type: "look"; paper?: number; palette?: number }
  /** host only: dry the sheet, hand out a prompt */
  | { type: "dry" }
  | { type: "prompt" }
  /** wave at a spot (sheet pixels) */
  | { type: "wave"; x: number; y: number }
  /** host only: pause painting for everyone else, or end the pause */
  | { type: "pause"; on: boolean }
  /** host only: end the sheet now for everyone: it dries and plays its time-lapse */
  | { type: "finish" }
  /** host only: take a painter off the sheet; their browser can't come back to it */
  | { type: "remove"; id: number }
  /**
   * Keeper only: "my picture of the sheet, taken now, has every stroke up to
   * seq, and all of mine sent so far". The snapshot frame follows.
   */
  | { type: "snapshot"; seq: number };

/** A browser's own random id (localStorage), so a painter the host removed stays out. */
export const BROWSER_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** Host secrets: 22–128 URL-safe characters, made by the host's browser. */
export const HOST_SECRET_RE = /^[A-Za-z0-9_-]{22,128}$/;

export const NAME_MAX = 15;

/**
 * What may be typed into the name field: letters of any language (so ä, é, ł),
 * digits, single spaces and single hyphens (Anna-Lena); no other symbols,
 * punctuation or emoji; at most 15 characters. Fancy look-alike letters
 * (𝓐, ｆｕｌｌ ｗｉｄｔｈ) become plain ones. A trailing space or hyphen
 * stays while typing, so the next word can follow.
 */
export function filterNameInput(raw: string): string {
  const kept = raw
    .normalize("NFKC")
    .replace(/\s/gu, " ")
    .replace(/[\u2010-\u2015\u2212]/gu, "-") // typographic dashes count as hyphens
    .replace(/[^\p{L}\p{Nd} -]/gu, "")
    .replace(/ {2,}/g, " ")
    .replace(/-{2,}/g, "-")
    .replace(/ ?- ?/g, "-")
    .replace(/^[ -]+/, "");
  return [...kept].slice(0, NAME_MAX).join("");
}

/** A painter's chosen name, ready to use. Empty means "keep the given name". */
export function cleanName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return filterNameInput(raw).replace(/[ -]+$/, "");
}

/** Board names: lower-case words and digits joined by hyphens. */
export const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const SLUG_MAX = 48;

export function isSlug(s: string): boolean {
  return s.length >= 3 && s.length <= SLUG_MAX && SLUG_RE.test(s);
}

/** Paper seed from a board name, so every painter gets the same grain. */
export function seedFromSlug(slug: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < slug.length; i++) {
    h ^= slug.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % 1_000_000;
}
