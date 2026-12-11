import { describe, expect, it } from "vitest";
import { planesToTiles, tilesToPlanes } from "./snapshot";

describe("snapshot picture layout", () => {
  it("puts each pigment on its own grey tile and gets it back", () => {
    const w = 5, h = 3;
    const planes = new Uint8ClampedArray(w * h * 3 * 4);
    // pigment n (layer n/3, channel n%3) gets its own values; unused channels stay 0
    for (let n = 0; n < 8; n++) {
      for (let i = 0; i < w * h; i++) planes[Math.floor(n / 3) * w * h * 4 + i * 4 + (n % 3)] = 10 + n * 20 + i;
    }
    for (let i = 3; i < planes.length; i += 4) planes[i] = 255;

    const tiles = planesToTiles(planes, w, h);
    expect(tiles.length).toBe(w * 4 * h * 2 * 4);
    // pigment 5 is the second tile of the second row; its first pixel is grey
    const at = (h * (w * 4) + w) * 4;
    expect([...tiles.slice(at, at + 4)]).toEqual([110, 110, 110, 255]);

    expect([...tilesToPlanes(tiles, w, h)]).toEqual([...planes]);
  });
});
