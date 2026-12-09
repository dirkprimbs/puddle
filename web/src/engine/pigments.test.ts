import { describe, expect, it } from "vitest";
import { PAPER, reflectance } from "./pigments";

const YELLOW = 0;
const ULTRAMARINE = 6;

function amounts(map: Record<number, number>): number[] {
  return Array.from({ length: 8 }, (_, i) => map[i] ?? 0);
}

describe("Kubelka-Munk mixing", () => {
  it("returns the paper when there is no pigment", () => {
    const r = reflectance(amounts({}));
    r.forEach((v, i) => expect(v).toBeCloseTo(PAPER[i], 2));
  });

  it("darkens with more pigment", () => {
    const thin = reflectance(amounts({ [ULTRAMARINE]: 0.2 }));
    const thick = reflectance(amounts({ [ULTRAMARINE]: 1.5 }));
    expect(thick[0] + thick[1] + thick[2]).toBeLessThan(thin[0] + thin[1] + thin[2]);
  });

  it("mixes yellow and blue into green", () => {
    const [r, g, b] = reflectance(amounts({ [YELLOW]: 0.8, [ULTRAMARINE]: 0.8 }));
    expect(g).toBeGreaterThan(r);
    expect(g).toBeGreaterThan(b);
  });

  it("keeps every channel in 0..1", () => {
    for (let i = 0; i < 8; i++) {
      for (const a of [0.01, 0.5, 3]) {
        reflectance(amounts({ [i]: a })).forEach((v) => {
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(1);
        });
      }
    }
  });
});
