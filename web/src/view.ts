// Where the sheet sits on screen: zoomed, turned and moved by two-finger gestures.
//
//   screen = (tx, ty) + k · R(angle) · (sheet − sheet centre)
//
// Screen coordinates are CSS pixels from the top-left; sheet coordinates are
// simulation pixels. `k` is screen pixels per sheet pixel.

import { SHEET_H, SHEET_W } from "../../shared/protocol.ts";

export interface View {
  k: number;
  angle: number;
  tx: number;
  ty: number;
}

export interface Pt {
  x: number;
  y: number;
}

/** How far painters may zoom, relative to the sheet fitting the window. */
export const ZOOM_MIN = 0.6;
export const ZOOM_MAX = 8;
/** Rotation snaps to straight (0°, 90°, …) within this many radians. */
export const SNAP = (6 * Math.PI) / 180;

export function toScreen(v: View, x: number, y: number): Pt {
  const dx = (x - SHEET_W / 2) * v.k, dy = (y - SHEET_H / 2) * v.k;
  const c = Math.cos(v.angle), s = Math.sin(v.angle);
  return { x: v.tx + c * dx - s * dy, y: v.ty + s * dx + c * dy };
}

export function toSheet(v: View, x: number, y: number): Pt {
  const dx = x - v.tx, dy = y - v.ty;
  const c = Math.cos(v.angle), s = Math.sin(v.angle);
  return { x: (c * dx + s * dy) / v.k + SHEET_W / 2, y: (-s * dx + c * dy) / v.k + SHEET_H / 2 };
}

/** Bring an angle into (−π, π]. */
export function wrapAngle(a: number): number {
  a = a % (2 * Math.PI);
  if (a > Math.PI) a -= 2 * Math.PI;
  if (a <= -Math.PI) a += 2 * Math.PI;
  return a;
}

/** Snap to the nearest quarter turn when close to it. */
export function snapAngle(a: number, tol = SNAP): number {
  const q = Math.round(a / (Math.PI / 2)) * (Math.PI / 2);
  return Math.abs(a - q) < tol ? wrapAngle(q) : wrapAngle(a);
}

/**
 * Two fingers moved from (a0, b0) to (a1, b1), starting from view `start`.
 * The spot under the fingers stays under the fingers: their spread zooms,
 * their turn rotates, their midpoint drags. `kFit` is the zoom at which the
 * sheet fits the window; zoom stays within ZOOM_MIN..ZOOM_MAX of it.
 */
export function pinch(start: View, a0: Pt, b0: Pt, a1: Pt, b1: Pt, kFit: number): View {
  const d0 = Math.hypot(b0.x - a0.x, b0.y - a0.y);
  const d1 = Math.hypot(b1.x - a1.x, b1.y - a1.y);
  const spread = d0 > 1 ? d1 / d0 : 1;
  const k = Math.min(kFit * ZOOM_MAX, Math.max(kFit * ZOOM_MIN, start.k * spread));
  const turn = Math.atan2(b1.y - a1.y, b1.x - a1.x) - Math.atan2(b0.y - a0.y, b0.x - a0.x);
  const angle = snapAngle(start.angle + turn);
  const m0 = { x: (a0.x + b0.x) / 2, y: (a0.y + b0.y) / 2 };
  const m1 = { x: (a1.x + b1.x) / 2, y: (a1.y + b1.y) / 2 };
  // The sheet point that was under the old midpoint goes under the new one.
  const held = toSheet(start, m0.x, m0.y);
  const v = { k, angle, tx: 0, ty: 0 };
  const at = toScreen(v, held.x, held.y);
  v.tx = m1.x - at.x;
  v.ty = m1.y - at.y;
  return v;
}

/** Keep at least some of the sheet on screen: its centre may not leave the window. */
export function keepOnScreen(v: View, width: number, height: number): View {
  return { ...v, tx: Math.min(width, Math.max(0, v.tx)), ty: Math.min(height, Math.max(0, v.ty)) };
}

/** True when the view is (close to) the plain fitted one. */
export function isFitted(v: View, fit: View): boolean {
  return Math.abs(v.k / fit.k - 1) < 0.02 && Math.abs(wrapAngle(v.angle)) < 1e-3 && Math.hypot(v.tx - fit.tx, v.ty - fit.ty) < 4;
}
