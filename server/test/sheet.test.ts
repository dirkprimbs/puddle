import { describe, expect, it } from "vitest";
import { PALETTES, PAPERS, paletteFor, paperFor } from "../../shared/sheet.ts";

describe("a sheet's paper and colours", () => {
  it("every name gets one, the same each time, and all of them get used", () => {
    const papers = new Set<string>(), palettes = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const slug = `sheet-${i}-${(i * 7919).toString(36)}`;
      const p = paperFor(slug), c = paletteFor(slug);
      expect(p).toBeDefined();
      expect(c).toBeDefined();
      expect(paperFor(slug)).toBe(p);
      papers.add(p.name);
      palettes.add(c.name);
    }
    expect(papers.size).toBe(PAPERS.length);
    expect(palettes.size).toBe(PALETTES.length);
  });
});
