import { describe, expect, it } from "vitest";
import { freshSamples, SALT_GRAINS, singlePigment, Stroke } from "./brush";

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

  it("scatters the same salt grains for the painter and for everyone replaying the stroke", () => {
    // The painter's pointer path, and the same path as it arrives over the wire (1/16 px).
    const raw = Array.from({ length: 40 }, (_, i) => ({ x: 300.37 + i * 4.13, y: 200.91 + i * 1.07, p: 0.5 }));
    const wire = raw.map((q) => ({ x: Math.round((q.x + 40) * 16) / 16 - 40, y: Math.round((q.y + 40) * 16) / 16 - 40, p: q.p }));
    const grains = (pts: typeof raw) => {
      const s = new Stroke("salt", 1, singlePigment(0));
      return pts.flatMap((q) => {
        const dabs = s.add(q);
        return dabs.length ? s.stampFor(dabs).dabs : [];
      });
    };
    const a = grains(raw), b = grains(wire);
    expect(a.length).toBeGreaterThan(SALT_GRAINS);
    expect(a.length).toBe(b.length);
    a.forEach((g, i) => {
      expect(g.x).toBeCloseTo(b[i].x, 1);
      expect(g.y).toBeCloseTo(b[i].y, 1);
      expect(g.r).toBeCloseTo(b[i].r, 3);
      expect(g.dx).toBe(b[i].dx);
    });
    // Another stroke elsewhere gets other grains.
    const c = grains(raw.map((q) => ({ ...q, x: q.x + 100 })));
    expect(c[0].dx).not.toBe(a[0].dx);
    expect(new Stroke("salt", 1, singlePigment(0)).stampFor([]).kind).toBe("salt");
  });
});
