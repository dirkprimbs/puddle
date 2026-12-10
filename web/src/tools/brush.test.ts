import { describe, expect, it } from "vitest";
import { singlePigment, Stroke } from "./brush";

describe("Stroke", () => {
  it("places dabs evenly however the pointer samples the path", () => {
    const coarse = new Stroke("wash", 1, singlePigment(0));
    const fine = new Stroke("wash", 1, singlePigment(0));
    const a = [...coarse.add({ x: 0, y: 0, p: 0.5 }), ...coarse.add({ x: 200, y: 0, p: 0.5 })];
    const b = [fine.add({ x: 0, y: 0, p: 0.5 })];
    for (let x = 5; x <= 200; x += 5) b.push(fine.add({ x, y: 0, p: 0.5 }));
    const bf = b.flat();
    expect(Math.abs(a.length - bf.length)).toBeLessThanOrEqual(1);
    for (let i = 1; i < bf.length; i++) expect(bf[i].x - bf[i - 1].x).toBeCloseTo(a[1].x - a[0].x, 3);
  });

  it("runs dry along a long wash stroke but never below its minimum", () => {
    const s = new Stroke("wash", 1, singlePigment(0));
    s.add({ x: 0, y: 0, p: 0.5 });
    const dabs = s.add({ x: 5000, y: 0, p: 0.5 });
    expect(dabs[dabs.length - 1].s).toBeLessThan(dabs[0].s);
    expect(s.load()).toBeGreaterThanOrEqual(0.15);
  });

  it("gives the pencil its pressure as strength", () => {
    const s = new Stroke("pencil", 1, singlePigment(7));
    const [d] = s.add({ x: 10, y: 10, p: 0.8 });
    expect(d.s).toBeCloseTo(0.8);
  });
});

describe("splatter", () => {
  const run = (speed: number, tool: "wash" | "water" = "wash") => {
    const s = new Stroke(tool, 1, singlePigment(0));
    const dabs = [];
    for (let i = 0; i <= 30; i++) dabs.push(...s.add({ x: 100 + i * speed * 8, y: 300, p: 0.5, t: i * 8 }));
    return dabs;
  };
  const droplets = (dabs: { dx: number; dy: number; r: number }[]) => dabs.filter((d) => d.dx === 0 && d.dy === 0 && d.r < 8);

  it("throws no droplets for an ordinary stroke", () => {
    expect(droplets(run(0.8)).length).toBeLessThanOrEqual(1); // only the first dab has no movement
  });

  it("throws droplets ahead of a fast flick, the same ones every time", () => {
    const a = run(4), b = run(4);
    const da = droplets(a);
    expect(da.length).toBeGreaterThan(3);
    expect(da.length).toBeLessThanOrEqual(41);
    expect(a).toEqual(b);
  });

  it("only splatters with the wash brush", () => {
    expect(droplets(run(4, "water")).length).toBeLessThanOrEqual(1);
  });
});
