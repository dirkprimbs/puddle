import { describe, expect, it } from "vitest";
import { SHEET_H, SHEET_W } from "../../shared/protocol.ts";
import { keepOnScreen, pinch, snapAngle, toScreen, toSheet, type View } from "./view";

const fit: View = { k: 0.5, angle: 0, tx: 400, ty: 300 };

describe("view", () => {
  it("maps the sheet centre to the view's centre and back", () => {
    const v: View = { k: 1.7, angle: 0.8, tx: 120, ty: 340 };
    expect(toScreen(v, SHEET_W / 2, SHEET_H / 2)).toEqual({ x: 120, y: 340 });
    const s = toScreen(v, 100, 700);
    const back = toSheet(v, s.x, s.y);
    expect(back.x).toBeCloseTo(100);
    expect(back.y).toBeCloseTo(700);
  });

  it("keeps the spot under the fingers while zooming and turning", () => {
    const a0 = { x: 300, y: 300 }, b0 = { x: 500, y: 300 };
    const held = toSheet(fit, 400, 300);
    // spread to twice the distance, turn a quarter, and move right by 50
    const a1 = { x: 450, y: 100 }, b1 = { x: 450, y: 500 };
    const v = pinch(fit, a0, b0, a1, b1, fit.k);
    expect(v.k).toBeCloseTo(1);
    expect(v.angle).toBeCloseTo(Math.PI / 2);
    const now = toScreen(v, held.x, held.y);
    expect(now.x).toBeCloseTo(450);
    expect(now.y).toBeCloseTo(300);
  });

  it("limits zoom", () => {
    const v = pinch(fit, { x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 0 }, { x: 1000, y: 0 }, fit.k);
    expect(v.k).toBeCloseTo(fit.k * 8);
  });

  it("snaps nearly straight angles", () => {
    expect(snapAngle(0.05)).toBe(0);
    expect(snapAngle(Math.PI / 2 - 0.03)).toBeCloseTo(Math.PI / 2);
    expect(snapAngle(0.4)).toBeCloseTo(0.4);
    expect(snapAngle(-Math.PI + 0.02)).toBeCloseTo(Math.PI);
  });

  it("keeps the sheet centre inside the window", () => {
    expect(keepOnScreen({ ...fit, tx: -50, ty: 900 }, 800, 600)).toMatchObject({ tx: 0, ty: 600 });
  });
});
