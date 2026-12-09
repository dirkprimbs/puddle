import { describe, expect, it } from "vitest";
import {
  decodeCursor,
  decodeCursorStamped,
  decodeStamped,
  decodeStroke,
  encodeCursor,
  encodeCursorStamped,
  encodeStamped,
  encodeStroke,
  isSlug,
  MAX_POINTS,
  seedFromSlug,
  type StrokeChunk,
} from "../../shared/protocol.ts";

const chunk: StrokeChunk = {
  strokeId: 77,
  start: true,
  end: false,
  tool: 0,
  pigment: 6,
  size: 1.5,
  points: [
    { x: 10.5, y: 20.25, p: 0.5, t: 0 },
    { x: 1199, y: 799, p: 1, t: 48 },
  ],
};

describe("stroke frames", () => {
  it("round-trip within 1/16 px", () => {
    const out = decodeStroke(encodeStroke(chunk))!;
    expect(out.strokeId).toBe(77);
    expect(out.start).toBe(true);
    expect(out.end).toBe(false);
    expect(out.size).toBeCloseTo(1.5, 3);
    out.points.forEach((p, i) => {
      expect(p.x).toBeCloseTo(chunk.points[i].x, 1);
      expect(p.y).toBeCloseTo(chunk.points[i].y, 1);
      expect(p.t).toBe(chunk.points[i].t);
    });
  });

  it("carry the server stamp", () => {
    const s = decodeStamped(encodeStamped(chunk, 12, 3, 5000))!;
    expect([s.seq, s.clientId, s.time, s.points.length]).toEqual([12, 3, 5000, 2]);
  });

  it("clamp what a modified browser might send", () => {
    const wild = { ...chunk, size: 50, points: [{ x: -9999, y: 99999, p: 7, t: -5 }] };
    const out = decodeStroke(encodeStroke(wild))!;
    expect(out.size).toBe(3);
    expect(out.points[0].x).toBeGreaterThanOrEqual(-40);
    expect(out.points[0].y).toBeLessThanOrEqual(840);
    expect(out.points[0].p).toBeLessThanOrEqual(1);
  });

  it("reject unknown tools and pigments, wrong lengths and too many points", () => {
    expect(decodeStroke(encodeStroke({ ...chunk, tool: 9 }))).toBeNull();
    expect(decodeStroke(encodeStroke({ ...chunk, pigment: 8 }))).toBeNull();
    const bytes = encodeStroke(chunk);
    expect(decodeStroke(bytes.slice(0, bytes.length - 1))).toBeNull();
    const many = { ...chunk, points: Array.from({ length: MAX_POINTS + 1 }, () => chunk.points[0]) };
    expect(decodeStroke(encodeStroke(many))).toBeNull();
    expect(decodeStroke(new Uint8Array([1]))).toBeNull();
  });
});

describe("cursor frames", () => {
  it("round-trip", () => {
    expect(decodeCursor(encodeCursor(300, 400))).toEqual({ x: 300, y: 400 });
    expect(decodeCursorStamped(encodeCursorStamped(5, 300, 400))).toEqual({ clientId: 5, x: 300, y: 400 });
  });
});

describe("board names", () => {
  it("accept words and digits joined by hyphens", () => {
    expect(isSlug("amber-heron-drift")).toBe(true);
    expect(isSlug("thursday-meetup-2")).toBe(true);
    for (const bad of ["ab", "Amber", "a--b", "-abc", "abc-", "a b c", "../etc", "x".repeat(49)]) {
      expect(isSlug(bad)).toBe(false);
    }
  });

  it("give every painter the same paper", () => {
    expect(seedFromSlug("amber-heron-drift")).toBe(seedFromSlug("amber-heron-drift"));
    expect(seedFromSlug("amber-heron-drift")).not.toBe(seedFromSlug("amber-heron-drifts"));
  });
});
