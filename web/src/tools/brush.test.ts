import { describe, expect, it } from "vitest";
import { freshSamples, singlePigment, Stroke } from "./brush";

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

describe("freshSamples", () => {
  const at = (...ts: number[]) => ts.map((timeStamp) => ({ timeStamp }));
  const times = (list: { timeStamp: number }[]) => list.map((s) => s.timeStamp);

  it("keeps a clean list as it is", () => {
    expect(times(freshSamples(at(11, 12, 13), 10))).toEqual([11, 12, 13]);
  });

  it("drops samples the previous event already delivered", () => {
    expect(times(freshSamples(at(8, 9, 10, 11, 12), 10))).toEqual([11, 12]);
  });

  it("drops samples that step back in time", () => {
    expect(times(freshSamples(at(11, 13, 12, 14), 10))).toEqual([11, 13, 14]);
  });
});
