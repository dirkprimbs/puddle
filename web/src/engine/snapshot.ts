// The snapshot picture: the sheet's settled pigment, for painters who join late.
//
// The engine hands over and takes back "planes": RGBA bytes, w wide and 3h high,
// with the eight pigments in the colour channels of three stacked layers
// (see PACK_FS). On the wire it is a grey JPEG instead: one tile per pigment,
// four across and two down. Grey, so the JPEG's colour handling can't mix
// pigments; lossy, because a late joiner's sheet needn't match to the last
// bit, and it is several times smaller than a PNG of the same sheet.

import { pictureSize, PIGMENT_COUNT } from "../../../shared/protocol.ts";

export const TILE_COLS = 4;
export const TILE_ROWS = 2;
const JPEG_QUALITY = 0.9;

/** Where pigment n lives in the planes: which layer, which colour channel. */
const layerOf = (n: number) => Math.floor(n / 3);
const channelOf = (n: number) => n % 3;

/** Planes (RGBA, w × 3h) → grey tiles (RGBA, 4w × 2h). */
export function planesToTiles(planes: Uint8ClampedArray | Uint8Array, w: number, h: number): Uint8ClampedArray<ArrayBuffer> {
  const tw = w * TILE_COLS;
  const out = new Uint8ClampedArray(tw * h * TILE_ROWS * 4);
  for (let n = 0; n < PIGMENT_COUNT; n++) {
    const from = layerOf(n) * h * w * 4 + channelOf(n);
    const ox = (n % TILE_COLS) * w, oy = Math.floor(n / TILE_COLS) * h;
    for (let y = 0; y < h; y++) {
      let s = from + y * w * 4;
      let d = ((oy + y) * tw + ox) * 4;
      for (let x = 0; x < w; x++, s += 4, d += 4) {
        const v = planes[s];
        out[d] = out[d + 1] = out[d + 2] = v;
        out[d + 3] = 255;
      }
    }
  }
  return out;
}

/** Grey tiles (RGBA, 4w × 2h) → planes (RGBA, w × 3h). */
export function tilesToPlanes(tiles: Uint8ClampedArray | Uint8Array, w: number, h: number): Uint8ClampedArray<ArrayBuffer> {
  const tw = w * TILE_COLS;
  const out = new Uint8ClampedArray(w * h * 3 * 4);
  for (let i = 3; i < out.length; i += 4) out[i] = 255;
  for (let n = 0; n < PIGMENT_COUNT; n++) {
    const to = layerOf(n) * h * w * 4 + channelOf(n);
    const ox = (n % TILE_COLS) * w, oy = Math.floor(n / TILE_COLS) * h;
    for (let y = 0; y < h; y++) {
      let d = to + y * w * 4;
      let s = ((oy + y) * tw + ox) * 4 + 1; // green: the closest to the JPEG's grey
      for (let x = 0; x < w; x++, s += 4, d += 4) out[d] = tiles[s];
    }
  }
  return out;
}

/** Planes → the bytes that travel. */
export function encodeSnapshotImage(planes: Uint8ClampedArray<ArrayBuffer>, w: number, h: number): Promise<Uint8Array<ArrayBuffer>> {
  const c = document.createElement("canvas");
  c.width = w * TILE_COLS;
  c.height = h * TILE_ROWS;
  c.getContext("2d")!.putImageData(new ImageData(planesToTiles(planes, w, h), c.width, c.height), 0, 0);
  return new Promise((res, rej) =>
    c.toBlob(
      async (b) => (b ? res(new Uint8Array(await b.arrayBuffer())) : rej(new Error("snapshot encoding failed"))),
      "image/jpeg",
      JPEG_QUALITY,
    ),
  );
}

/**
 * The bytes that travelled → planes. Also reads the PNG of the planes
 * themselves, which pages from before the JPEG still send.
 */
export async function decodeSnapshotImage(image: Uint8Array<ArrayBuffer>, w: number, h: number): Promise<Uint8ClampedArray<ArrayBuffer>> {
  const size = pictureSize(image);
  const tiled = size?.type === "jpeg";
  const pw = tiled ? w * TILE_COLS : w, ph = tiled ? h * TILE_ROWS : h * 3;
  if (!size || size.w !== pw || size.h !== ph) throw new Error("not a snapshot picture");
  const bmp = await createImageBitmap(new Blob([image], { type: `image/${size.type}` }), {
    premultiplyAlpha: "none",
    colorSpaceConversion: "none",
  });
  const c = document.createElement("canvas");
  c.width = pw;
  c.height = ph;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const px = ctx.getImageData(0, 0, pw, ph).data as Uint8ClampedArray<ArrayBuffer>;
  return tiled ? tilesToPlanes(px, w, h) : px;
}
