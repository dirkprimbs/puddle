// The sheets this browser has painted on, newest first, for the start page.
// Kept only in this browser's localStorage: nothing about other people's
// sheets is ever fetched, and nothing here leaves the device.

import { isSlug } from "../../shared/protocol.ts";

const KEY = "puddle-recent";
/** at most this many sheets are remembered */
const MAX = 12;
/** a sheet whose dry-up time we never heard is forgotten after this long (the server's idle limit) */
const FALLBACK_LIFE_MS = 2 * 60 * 60 * 1000;
const THUMB_PREFIX = "data:image/jpeg;base64,";

export interface RecentSheet {
  slug: string;
  /** when this browser was last on the sheet, ms since epoch */
  at: number;
  /** when the sheet dries up, ms since epoch (0 if unknown) */
  expiresAt: number;
  /** a small JPEG of the painting, as a data URL */
  thumb?: string;
}

function load(): RecentSheet[] {
  let raw: unknown;
  try {
    raw = JSON.parse(localStorage.getItem(KEY) ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: RecentSheet[] = [];
  for (const r of raw) {
    if (typeof r !== "object" || r === null) continue;
    const { slug, at, expiresAt, thumb } = r as Record<string, unknown>;
    if (typeof slug !== "string" || !isSlug(slug) || typeof at !== "number" || typeof expiresAt !== "number") continue;
    out.push({ slug, at, expiresAt, ...(typeof thumb === "string" && thumb.startsWith(THUMB_PREFIX) ? { thumb } : {}) });
  }
  return out;
}

const alive = (s: RecentSheet, now: number) => (s.expiresAt || s.at + FALLBACK_LIFE_MS) > now;

function save(list: RecentSheet[]): void {
  const sorted = list.sort((a, b) => b.at - a.at).slice(0, MAX);
  // If the pictures don't fit, drop them from the oldest sheets first.
  for (let drop = sorted.length; drop >= 0; drop--) {
    try {
      localStorage.setItem(KEY, JSON.stringify(sorted));
      return;
    } catch {
      const victim = sorted[drop - 1];
      if (victim) delete victim.thumb;
    }
  }
}

/** Sheets that haven't dried up yet, newest first. */
export function recentSheets(now = Date.now()): RecentSheet[] {
  return load()
    .filter((s) => alive(s, now))
    .sort((a, b) => b.at - a.at);
}

/** Note that this browser is on `slug` now, with whatever else is known. */
export function rememberSheet(slug: string, update: { expiresAt?: number; thumb?: string } = {}, now = Date.now()): void {
  const list = load().filter((s) => alive(s, now));
  const old = list.find((s) => s.slug === slug);
  const entry: RecentSheet = { slug, at: now, expiresAt: update.expiresAt ?? old?.expiresAt ?? 0 };
  const thumb = update.thumb ?? old?.thumb;
  if (thumb && thumb.startsWith(THUMB_PREFIX)) entry.thumb = thumb;
  save([entry, ...list.filter((s) => s.slug !== slug)]);
}

/** Forget a sheet (it dried up, or the painter removed it from the start page). */
export function forgetSheet(slug: string): void {
  save(load().filter((s) => s.slug !== slug));
}
