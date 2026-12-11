import { describe, expect, it } from "vitest";
import {
  decodeSnapshot,
  decodeStamped,
  encodeSnapshot,
  encodeStroke,
  MSG_SNAPSHOT,
  MSG_SNAPSHOT_STAMPED,
  pictureSize,
  type StrokeChunk,
} from "../../shared/protocol.ts";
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
  binary() {
    return this.sent.filter((d): d is Uint8Array => typeof d !== "string");
  }
  strokeSeqs() {
    return this.binary().map((d) => decodeStamped(d)?.seq).filter((s) => s !== undefined);
  }
}

const stroke = (id: number): Uint8Array => {
  const c: StrokeChunk = { strokeId: id, start: true, end: true, tool: 0, pigment: 2, size: 1, points: [{ x: 100, y: 100, p: 0.5, t: 0 }] };
  return encodeStroke(c);
};
/** The first bytes of a PNG file that says it is w × h pixels (no picture data: nothing here decodes it). */
const pngHead = (w: number, h: number): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(40);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const v = new DataView(out.buffer);
  v.setUint32(16, w);
  v.setUint32(20, h);
  return out;
};
/** The same for a JPEG, as a browser writes it: start, JFIF block, one table, then the frame header with the size. */
const jpegHead = (w: number, h: number): Uint8Array<ArrayBuffer> => {
  const jfif = [0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0];
  const table = [0xff, 0xdb, 0, 67, ...new Array(65).fill(1)];
  const frame = [0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  return new Uint8Array([0xff, 0xd8, ...jfif, ...table, ...frame, 0xff, 0xda, 0, 2]);
};
// A 600 × 400 snapshot is a JPEG of eight grey tiles, four across and two down.
const image = jpegHead(2400, 800);
const snap = (seq = 0) => encodeSnapshot(MSG_SNAPSHOT, { seq, w: 600, h: 400, image });
const clock = () => {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => (t += ms) };
};

describe("snapshots for late joiners", () => {
  it("makes the longest-connected capable painter the keeper, and hands over when they leave", () => {
    const b = new Board("keep-a");
    const a = new FakeConn(), c = new FakeConn(), d = new FakeConn();
    b.join(d, 0, undefined, false); // can't keep (no WebGL)
    const pa = b.join(a, 0, undefined, true)!;
    const pc = b.join(c, 0, undefined, true)!;
    expect(b.keeper).toBe(pa.id);
    expect(a.json()).toContainEqual({ type: "keeper", on: true });
    expect(c.json().some((m) => m.type === "keeper")).toBe(false);
    b.leave(pa.id);
    expect(b.keeper).toBe(pc.id);
    expect(c.json()).toContainEqual({ type: "keeper", on: true });
  });

  it("prefers the host as keeper", () => {
    const b = new Board("keep-b");
    const a = new FakeConn(), h = new FakeConn();
    const pa = b.join(a, 0, undefined, true)!;
    const ph = b.join(h, 0, undefined, true)!;
    expect(b.keeper).toBe(pa.id);
    // The first painter sets the host secret; a later window with the same secret is host too.
    const secret = "s".repeat(30);
    b.receiveText(pa.id, JSON.stringify({ type: "host", secret }));
    b.receiveText(ph.id, JSON.stringify({ type: "host", secret }));
    b.leave(pa.id);
    expect(b.keeper).toBe(ph.id);
  });

  it("sends a newcomer the snapshot and only the strokes it doesn't hold", () => {
    const t = clock();
    const b = new Board("keep-c", t.now);
    const k = new FakeConn(), o = new FakeConn();
    const pk = b.join(k, 0, undefined, true)!;
    const po = b.join(o, 0, undefined, true)!;
    b.receive(po.id, stroke(1)); // seq 1, other painter
    b.receive(pk.id, stroke(2)); // seq 2, keeper's own
    b.receive(po.id, stroke(3)); // seq 3, other painter, not yet seen by the keeper
    // The keeper has seen everything of the others up to seq 1, and painted its own.
    expect(b.receiveText(pk.id, JSON.stringify({ type: "snapshot", seq: 1 }))).toBe(true);
    b.receive(pk.id, stroke(4)); // seq 4, keeper's own, sent after the picture was taken
    expect(b.receive(pk.id, snap())).toBe(true);
    expect(b.snapshotSeq).toBe(1);

    const n = new FakeConn();
    b.join(n);
    const welcome = n.json()[0];
    expect(welcome).toMatchObject({ type: "welcome", snapshot: 1 });
    const frames = n.binary();
    const first = decodeSnapshot(frames[0])!;
    expect(frames[0][0]).toBe(MSG_SNAPSHOT_STAMPED);
    expect(first).toMatchObject({ seq: 1, w: 600, h: 400 });
    expect([...first.image]).toEqual([...image]);
    // seq 2 is the keeper's own and already in the picture; 3 and 4 are not
    expect(n.strokeSeqs()).toEqual([3, 4]);
  });

  it("gives a reconnecting painter the strokes it missed, not the snapshot", () => {
    const b = new Board("keep-d");
    const k = new FakeConn();
    const pk = b.join(k, 0, undefined, true)!;
    b.receive(pk.id, stroke(1));
    b.receive(pk.id, stroke(2));
    b.receiveText(pk.id, JSON.stringify({ type: "snapshot", seq: 2 }));
    b.receive(pk.id, snap());
    const r = new FakeConn();
    b.join(r, 1);
    expect(r.json()[0].snapshot).toBeUndefined();
    expect(r.strokeSeqs()).toEqual([2]);
  });

  it("ignores pictures from anyone but the keeper, unannounced ones and too many", () => {
    const t = clock();
    const b = new Board("keep-e", t.now);
    const k = new FakeConn(), o = new FakeConn();
    const pk = b.join(k, 0, undefined, true)!;
    const po = b.join(o, 0, undefined, true)!;
    b.receive(po.id, stroke(1));
    b.receiveText(po.id, JSON.stringify({ type: "snapshot", seq: 1 }));
    expect(b.receive(po.id, snap())).toBe(true);
    expect(b.snapshotSeq).toBeNull();
    expect(b.receive(pk.id, snap())).toBe(true); // not announced
    expect(b.snapshotSeq).toBeNull();
    for (let i = 0; i < 4; i++) {
      b.receiveText(pk.id, JSON.stringify({ type: "snapshot", seq: 1 }));
      b.receive(pk.id, snap());
    }
    expect(b.snapshotSeq).toBe(1);
    // a snapshot claiming strokes that don't exist yet is ignored
    b.receiveText(pk.id, JSON.stringify({ type: "snapshot", seq: 99 }));
    t.advance(60_000);
    b.receive(pk.id, snap());
    expect(b.snapshotSeq).toBe(1);
  });

  it("forgets the snapshot when the host clears the sheet", () => {
    const t = clock();
    const b = new Board("keep-f", t.now);
    const k = new FakeConn();
    const pk = b.join(k, 0, undefined, true)!;
    const secret = "q".repeat(30);
    b.receiveText(pk.id, JSON.stringify({ type: "host", secret }));
    b.receive(pk.id, stroke(1));
    b.receiveText(pk.id, JSON.stringify({ type: "snapshot", seq: 1 }));
    b.receive(pk.id, snap());
    expect(b.snapshotSeq).toBe(1);
    b.receiveText(pk.id, JSON.stringify({ type: "clear" }));
    expect(b.snapshotSeq).toBeNull();
    const n = new FakeConn();
    b.join(n);
    expect(n.json()[0].snapshot).toBeUndefined();
  });

  it("drops a malformed snapshot frame's sender", () => {
    const b = new Board("keep-g");
    const k = new FakeConn();
    const pk = b.join(k, 0, undefined, true)!;
    expect(b.receive(pk.id, new Uint8Array([MSG_SNAPSHOT, 1, 2]))).toBe(false);
  });

  it("takes only a picture of the stated size as a snapshot", () => {
    const frame = (bytes: Uint8Array<ArrayBuffer>) => encodeSnapshot(MSG_SNAPSHOT, { seq: 0, w: 600, h: 400, image: bytes });
    expect(pictureSize(jpegHead(2400, 800))).toEqual({ type: "jpeg", w: 2400, h: 800 });
    expect(decodeSnapshot(frame(jpegHead(2400, 800)))).not.toBeNull();
    // pages from before the JPEG send the three layers as a PNG
    expect(decodeSnapshot(frame(pngHead(600, 1200)))).not.toBeNull();
    // some other file
    expect(decodeSnapshot(frame(new TextEncoder().encode("<html><script>alert(1)</script></html>  ")))).toBeNull();
    // pictures that would unpack to something huge, or of another size
    expect(decodeSnapshot(frame(pngHead(60000, 60000)))).toBeNull();
    expect(decodeSnapshot(frame(jpegHead(60000, 60000)))).toBeNull();
    expect(decodeSnapshot(frame(pngHead(600, 400)))).toBeNull();
    expect(decodeSnapshot(frame(jpegHead(600, 1200)))).toBeNull();
    // too short to hold a header, or a JPEG that never states a size
    expect(decodeSnapshot(frame(pngHead(600, 1200).slice(0, 20)))).toBeNull();
    expect(decodeSnapshot(frame(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2, ...new Array(30).fill(0)])))).toBeNull();

    const b = new Board("keep-h");
    const k = new FakeConn();
    const pk = b.join(k, 0, undefined, true)!;
    b.receive(pk.id, stroke(1));
    b.receiveText(pk.id, JSON.stringify({ type: "snapshot", seq: 1 }));
    expect(b.receive(pk.id, frame(pngHead(60000, 60000)))).toBe(false); // sender is dropped
    expect(b.snapshotSeq).toBeNull();
  });
});
