import jsQR from "jsqr";
import { describe, expect, it } from "vitest";
import { qrPath } from "./info";

/** Draw the path's runs ("Mx yhNv1h-Nz") into RGBA pixels, `scale` pixels per module. */
function rasterize(size: number, d: string, scale = 8): { data: Uint8ClampedArray; w: number } {
  const w = size * scale;
  const data = new Uint8ClampedArray(w * w * 4).fill(255);
  for (const m of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    const [x, y, run] = [Number(m[1]), Number(m[2]), Number(m[3])];
    for (let py = y * scale; py < (y + 1) * scale; py++)
      for (let px = x * scale; px < (x + run) * scale; px++) data.fill(0, (py * w + px) * 4, (py * w + px) * 4 + 3);
  }
  return { data, w };
}

describe("QR code", () => {
  it.each([
    "https://apps.primbs.ca/puddle/b/amber-heron-drift",
    "https://apps.primbs.ca/puddle/b/a-very-long-name-for-a-sheet-at-the-thursday-meetup",
  ])("decodes back to %s", (link) => {
    const { size, d } = qrPath(link);
    const { data, w } = rasterize(size, d);
    expect(jsQR(data, w, w)?.data).toBe(link);
  });
});
