import { describe, expect, it } from "vitest";
import { encodeStroke, MSG_STROKE_STAMPED, type StrokeChunk } from "../../shared/protocol.ts";
import { Board, CLOSE, type Conn } from "../src/board.ts";
import { LIMITS } from "../src/limits.ts";

class FakeConn implements Conn {
  sent: (Uint8Array | string)[] = [];
  closed: number | null = null;
  send(d: Uint8Array | string) {
    this.sent.push(d);
  }
  close(code: number) {
    this.closed = code;
  }
  json() {
    return this.sent.filter((d): d is string => typeof d === "string").map((s) => JSON.parse(s));
  }
  strokes() {
    return this.sent.filter((d): d is Uint8Array => typeof d !== "string" && d[0] === MSG_STROKE_STAMPED).length;
  }
}
const clock = () => {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => (t += ms) };
};
const secret = "h".repeat(30);
const chunk = (strokeId: number, start: boolean, end: boolean): Uint8Array =>
  encodeStroke({ strokeId, start, end, tool: 0, pigment: 1, size: 1, points: [{ x: 10, y: 10, p: 0.5, t: 0 }] } satisfies StrokeChunk);

function setup() {
  const t = clock();
  const b = new Board("pause-remove", t.now);
  const h = new FakeConn(), o = new FakeConn();
  const ph = b.join(h, 0, undefined, false, { browserId: "host-browser-0001" })!;
  const po = b.join(o, 0, undefined, false, { browserId: "other-browser-0001" })!;
  b.receiveText(ph.id, JSON.stringify({ type: "host", secret }));
  return { t, b, h, o, ph, po };
}

describe("pause", () => {
  it("only the host pauses; then only the host's strokes go through", () => {
    const { b, h, o, ph, po } = setup();
    b.receiveText(po.id, JSON.stringify({ type: "pause", on: true }));
    expect(b.isPaused).toBe(false);
    b.receiveText(ph.id, JSON.stringify({ type: "pause", on: true }));
    expect(b.isPaused).toBe(true);
    expect(o.json().some((m) => m.type === "pause" && m.on === true)).toBe(true);
    b.receive(po.id, chunk(1, true, true));
    expect(h.strokes()).toBe(0);
    b.receive(ph.id, chunk(2, true, true));
    expect(o.strokes()).toBe(1);
  });

  it("lets a stroke begun before the pause finish", () => {
    const { b, h, ph, po } = setup();
    b.receive(po.id, chunk(7, true, false));
    b.receiveText(ph.id, JSON.stringify({ type: "pause", on: true }));
    b.receive(po.id, chunk(7, false, true));
    b.receive(po.id, chunk(8, true, true));
    expect(h.strokes()).toBe(2);
  });

  it("tells newcomers, and ends once the host has been gone a while", () => {
    const { t, b, ph } = setup();
    b.receiveText(ph.id, JSON.stringify({ type: "pause", on: true }));
    const n = new FakeConn();
    b.join(n);
    expect(n.json()[0].paused).toBe(true);
    b.leave(ph.id);
    b.endOrphanedPause();
    expect(b.isPaused).toBe(true);
    t.advance(LIMITS.pauseWithoutHostMs);
    b.endOrphanedPause();
    expect(b.isPaused).toBe(false);
    expect(n.json().some((m) => m.type === "pause" && m.on === false)).toBe(true);
  });
});

describe("remove a painter", () => {
  it("only the host removes; the removed browser can't come back", () => {
    const { b, h, o, ph, po } = setup();
    b.receiveText(po.id, JSON.stringify({ type: "remove", id: ph.id }));
    expect(h.closed).toBe(null);
    b.receiveText(ph.id, JSON.stringify({ type: "remove", id: po.id }));
    expect(o.json().some((m) => m.type === "removed")).toBe(true);
    expect(o.closed).toBe(CLOSE.removed);
    expect(h.json().some((m) => m.type === "leave" && m.id === po.id)).toBe(true);
    const again = new FakeConn();
    expect(b.join(again, 0, undefined, false, { browserId: "other-browser-0001" })).toBe(null);
    expect(again.closed).toBe(CLOSE.removed);
    // Another browser on the same network is fine.
    expect(b.join(new FakeConn(), 0, undefined, false, { browserId: "third-browser-001" })).not.toBe(null);
  });

  it("can't remove the host", () => {
    const { b, h, ph } = setup();
    b.receiveText(ph.id, JSON.stringify({ type: "remove", id: ph.id }));
    expect(h.closed).toBe(null);
  });
});

describe("projector view (watcher)", () => {
  it("isn't listed or announced, sees strokes, can't paint or become host", () => {
    const t = clock();
    const b = new Board("watch-me", t.now);
    const w = new FakeConn();
    const pw = b.join(w, 0, undefined, true, { watch: true })!;
    expect(w.json()[0].watcher).toBe(true);
    const p = new FakeConn();
    const pp = b.join(p)!;
    expect(p.json()[0].peers).toHaveLength(0);
    expect(b.painters).toBe(1);
    // The first painter, not the projector, sets the host secret.
    b.receiveText(pw.id, JSON.stringify({ type: "host", secret }));
    expect(w.json().some((m) => m.type === "host")).toBe(false);
    b.receiveText(pp.id, JSON.stringify({ type: "host", secret }));
    expect(p.json().some((m) => m.type === "host")).toBe(true);
    b.receive(pw.id, chunk(1, true, true));
    expect(p.strokes()).toBe(0);
    b.receive(pp.id, chunk(2, true, true));
    expect(w.strokes()).toBe(1);
    b.leave(pw.id);
    expect(p.json().some((m) => m.type === "leave")).toBe(false);
  });

  it("keeps the snapshot ahead of ordinary painters, behind the host", () => {
    const t = clock();
    const b = new Board("watch-keep", t.now);
    const pa = b.join(new FakeConn(), 0, undefined, true)!;
    const pw = b.join(new FakeConn(), 0, undefined, true, { watch: true })!;
    expect(b.keeper).toBe(pw.id);
    b.receiveText(pa.id, JSON.stringify({ type: "host", secret }));
    expect(b.keeper).toBe(pa.id);
  });

  it("doesn't take a painter's place", () => {
    const t = clock();
    const b = new Board("watch-cap", t.now);
    for (let i = 0; i < LIMITS.watchersPerBoard; i++) expect(b.join(new FakeConn(), 0, undefined, false, { watch: true })).not.toBe(null);
    expect(b.join(new FakeConn(), 0, undefined, false, { watch: true })).toBe(null);
    expect(b.join(new FakeConn())).not.toBe(null);
  });
});

describe("finish", () => {
  it("only the host finishes; everyone gets the dried message and nobody can join after", () => {
    const { b, h, o, ph, po } = setup();
    b.receiveText(po.id, JSON.stringify({ type: "finish" }));
    expect(b.isExpired()).toBe(false);
    b.receiveText(ph.id, JSON.stringify({ type: "finish" }));
    for (const c of [h, o]) {
      expect(c.json().some((m) => m.type === "dried" && m.byHost === true)).toBe(true);
      expect(c.closed).toBe(CLOSE.dried);
    }
    expect(b.isExpired()).toBe(true);
    const late = new FakeConn();
    expect(b.join(late)).toBe(null);
    expect(late.closed).toBe(CLOSE.dried);
  });
});
