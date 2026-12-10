import { describe, expect, it } from "vitest";
import { PROMPTS } from "../../shared/prompts.ts";
import { Board, type Conn } from "../src/board.ts";

class FakeConn implements Conn {
  sent: (Uint8Array | string)[] = [];
  send(d: Uint8Array | string) {
    this.sent.push(d);
  }
  close() {}
  json() {
    return this.sent.filter((d): d is string => typeof d === "string").map((s) => JSON.parse(s));
  }
}
const clock = () => {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => (t += ms) };
};
const secret = "h".repeat(30);

function setup() {
  const t = clock();
  const b = new Board("host-acts", t.now);
  const h = new FakeConn(), o = new FakeConn();
  const ph = b.join(h)!;
  const po = b.join(o)!;
  b.receiveText(ph.id, JSON.stringify({ type: "host", secret }));
  return { t, b, h, o, ph, po };
}

describe("host actions and waves", () => {
  it("lets only the host tilt, dry and hand out prompts, to everyone", () => {
    const { b, h, o, ph, po } = setup();
    b.receiveText(po.id, JSON.stringify({ type: "tilt" }));
    expect(o.json().some((m) => m.type === "tilt")).toBe(false);
    b.receiveText(ph.id, JSON.stringify({ type: "tilt" }));
    b.receiveText(ph.id, JSON.stringify({ type: "dry" }));
    b.receiveText(ph.id, JSON.stringify({ type: "prompt" }));
    for (const c of [h, o]) {
      const types = c.json().map((m) => m.type);
      expect(types).toContain("tilt");
      expect(types).toContain("dry");
      const p = c.json().find((m) => m.type === "prompt");
      expect(PROMPTS).toContain(p.text);
    }
  });

  it("doesn't repeat a host action too quickly", () => {
    const { t, b, o, ph } = setup();
    b.receiveText(ph.id, JSON.stringify({ type: "tilt" }));
    b.receiveText(ph.id, JSON.stringify({ type: "tilt" }));
    expect(o.json().filter((m) => m.type === "tilt")).toHaveLength(1);
    t.advance(3000);
    b.receiveText(ph.id, JSON.stringify({ type: "tilt" }));
    expect(o.json().filter((m) => m.type === "tilt")).toHaveLength(2);
  });

  it("tells newcomers the current prompt, for a while", () => {
    const { t, b, ph } = setup();
    b.receiveText(ph.id, JSON.stringify({ type: "prompt" }));
    const n = new FakeConn();
    b.join(n);
    expect(PROMPTS).toContain(n.json()[0].prompt);
    t.advance(11 * 60 * 1000);
    const late = new FakeConn();
    b.join(late);
    expect(late.json()[0].prompt).toBeUndefined();
  });

  it("passes waves on to the others, rate-limited, and drops nonsense", () => {
    const { b, h, o, po } = setup();
    expect(b.receiveText(po.id, JSON.stringify({ type: "wave", x: 100.4, y: 200 }))).toBe(true);
    expect(h.json().at(-1)).toEqual({ type: "wave", id: po.id, x: 100, y: 200 });
    expect(o.json().some((m) => m.type === "wave")).toBe(false);
    for (let i = 0; i < 10; i++) b.receiveText(po.id, JSON.stringify({ type: "wave", x: 1, y: 1 }));
    expect(h.json().filter((m) => m.type === "wave").length).toBeLessThanOrEqual(4);
    expect(b.receiveText(po.id, JSON.stringify({ type: "wave", x: "a", y: 1 }))).toBe(false);
  });
});
