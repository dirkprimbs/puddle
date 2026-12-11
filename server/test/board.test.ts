import { describe, expect, it } from "vitest";
import { decodeCursorStamped, decodeStamped, encodeCursor, encodeStroke, type StrokeChunk } from "../../shared/protocol.ts";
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
    return this.sent.filter((d): d is Uint8Array => typeof d !== "string").map((d) => decodeStamped(d)).filter(Boolean);
  }
}

const stroke = (n = 3, id = 1): Uint8Array => {
  const c: StrokeChunk = {
    strokeId: id,
    start: true,
    end: true,
    tool: 0,
    pigment: 2,
    size: 1,
    points: Array.from({ length: n }, (_, i) => ({ x: 100 + i, y: 100, p: 0.5, t: i * 16 })),
  };
  return encodeStroke(c);
};

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("Board", () => {
  it("welcomes painters with distinct names and tells the others", () => {
    const b = new Board("amber-heron-drift");
    const a = new FakeConn(), c = new FakeConn();
    const pa = b.join(a)!;
    const pc = b.join(c)!;
    expect(pa.name).not.toBe(pc.name);
    expect(c.json()[0]).toMatchObject({ type: "welcome", peers: [pa], you: pc });
    expect(a.json().at(-1)).toMatchObject({ type: "join", peer: pc });
  });

  it("relays strokes to the others with increasing seq, not back to the painter", () => {
    const b = new Board("x-y-z");
    const a = new FakeConn(), c = new FakeConn();
    const pa = b.join(a)!;
    b.join(c);
    expect(b.receive(pa.id, stroke(3, 1))).toBe(true);
    expect(b.receive(pa.id, stroke(3, 2))).toBe(true);
    expect(a.strokes()).toHaveLength(0);
    expect(c.strokes().map((s) => s!.seq)).toEqual([1, 2]);
    expect(c.strokes()[0]!.clientId).toBe(pa.id);
  });

  it("gives late joiners the history, and reconnects only what they missed", () => {
    const b = new Board("x-y-z");
    const a = new FakeConn();
    const pa = b.join(a)!;
    for (let i = 1; i <= 5; i++) b.receive(pa.id, stroke(2, i));
    const late = new FakeConn();
    b.join(late);
    expect(late.strokes().map((s) => s!.seq)).toEqual([1, 2, 3, 4, 5]);
    const back = new FakeConn();
    b.join(back, 3);
    expect(back.strokes().map((s) => s!.seq)).toEqual([4, 5]);
  });

  it("drops a painter who sends garbage", () => {
    const b = new Board("x-y-z");
    const pa = b.join(new FakeConn())!;
    expect(b.receive(pa.id, new Uint8Array([1, 2, 3]))).toBe(false);
    expect(b.receive(pa.id, new Uint8Array([99]))).toBe(false);
  });

  it("throttles painters who send points too fast", () => {
    const t = clock();
    const b = new Board("x-y-z", t.now);
    const a = new FakeConn(), c = new FakeConn();
    const pa = b.join(a)!;
    b.join(c);
    for (let i = 0; i < 10; i++) b.receive(pa.id, stroke(200, i)); // 2000 points at once
    expect(c.strokes().length).toBeLessThan(10);
    t.advance(5000);
    b.receive(pa.id, stroke(200, 99));
    expect(c.strokes().at(-1)!.strokeId).toBe(99);
  });

  it("relays cursors without logging them", () => {
    const b = new Board("x-y-z");
    const a = new FakeConn(), c = new FakeConn();
    const pa = b.join(a)!;
    b.join(c);
    b.receive(pa.id, encodeCursor(10, 20));
    const cur = c.sent.filter((d) => typeof d !== "string").map((d) => decodeCursorStamped(d as Uint8Array));
    expect(cur[0]).toEqual({ clientId: pa.id, x: 10, y: 20 });
    expect(b.historyBytes).toBe(0);
  });

  it("refuses the painter after the limit", () => {
    const b = new Board("x-y-z");
    for (let i = 0; i < LIMITS.clientsPerBoard; i++) expect(b.join(new FakeConn())).not.toBeNull();
    const extra = new FakeConn();
    expect(b.join(extra)).toBeNull();
    expect(extra.closed).toBe(CLOSE.full);
  });

  it("counts empty chunks against the point limit too", () => {
    const t = clock();
    const b = new Board("empty-chunks", t.now);
    const a = new FakeConn(), o = new FakeConn();
    const pa = b.join(a)!;
    b.join(o);
    for (let i = 0; i < LIMITS.pointsBurst + 500; i++) b.receive(pa.id, stroke(0, i));
    expect(o.strokes().length).toBe(LIMITS.pointsBurst);
  });

  it("dries up after the idle time, or when untouched and empty", () => {
    const t = clock();
    const painted = new Board("x-y-z", t.now);
    const pa = painted.join(new FakeConn())!;
    painted.receive(pa.id, stroke());
    const untouched = new Board("a-b-c", t.now);
    const pu = untouched.join(new FakeConn())!;
    untouched.leave(pu.id);
    t.advance(LIMITS.untouchedMs + 1);
    expect(untouched.isExpired()).toBe(true);
    expect(painted.isExpired()).toBe(false);
    t.advance(LIMITS.idleMs);
    expect(painted.isExpired()).toBe(true);
  });

  it("dries up at the maximum age however busy it is", () => {
    const t = clock();
    const b = new Board("x-y-z", t.now);
    const pa = b.join(new FakeConn())!;
    while (t.now() < 1_000_000 + LIMITS.maxAgeMs) {
      b.receive(pa.id, stroke());
      t.advance(LIMITS.idleMs / 2);
    }
    expect(b.isExpired()).toBe(true);
  });
});

describe("painter names", () => {
  const rename = (name: unknown) => JSON.stringify({ type: "rename", name });

  it("keeps a chosen name on join, even if someone here has it too", () => {
    const b = new Board("x-y-z");
    expect(b.join(new FakeConn(), 0, "Jörg")!.name).toBe("Jörg");
    expect(b.join(new FakeConn(), 0, "Jörg")!.name).toBe("Jörg");
    expect(b.join(new FakeConn(), 0, "   ")!.name).toMatch(/^[A-Za-z0-9]{1,15}$/);
  });

  it("renames on request and tells everyone", () => {
    const b = new Board("x-y-z");
    const a = new FakeConn(), c = new FakeConn();
    const pa = b.join(a)!;
    b.join(c);
    expect(b.receiveText(pa.id, rename("Anna Maria"))).toBe(true);
    expect(c.json().at(-1)).toEqual({ type: "rename", id: pa.id, name: "Anna Maria" });
    expect(a.json().at(-1)).toEqual({ type: "rename", id: pa.id, name: "Anna Maria" });
  });

  it("keeps letters of any language, digits, spaces and hyphens, at most 15", () => {
    const b = new Board("x-y-z");
    const a = new FakeConn();
    const pa = b.join(a)!;
    b.receiveText(pa.id, rename("  Zoë   O'Brien-2! 🎨​\u0007 Łukasz"));
    expect(a.json().at(-1).name).toBe("Zoë OBrien-2 Łu");
    b.receiveText(pa.id, rename("𝓐nna"));
    expect(a.json().at(-1).name).toBe("Anna");
  });

  it("allows single hyphens between words", () => {
    const b = new Board("x-y-z");
    const a = new FakeConn();
    const pa = b.join(a)!;
    b.receiveText(pa.id, rename("Anna-Lena"));
    expect(a.json().at(-1).name).toBe("Anna-Lena");
    b.receiveText(pa.id, rename("--Hans -- Peter–Paul-"));
    expect(a.json().at(-1).name).toBe("Hans-Peter-Paul");
  });

  it("ignores a name with nothing usable in it", () => {
    const b = new Board("x-y-z");
    const a = new FakeConn();
    const pa = b.join(a, 0, "Moss")!;
    b.receiveText(pa.id, rename("🎨🎨 !!"));
    expect(a.json().at(-1)).toEqual({ type: "rename", id: pa.id, name: "Moss" });
    expect(b.join(new FakeConn(), 0, "🦊")!.name).toMatch(/^[A-Za-z0-9]{1,15}$/);
  });

  it("drops painters who send other text", () => {
    const b = new Board("x-y-z");
    const pa = b.join(new FakeConn())!;
    expect(b.receiveText(pa.id, "hello")).toBe(false);
    expect(b.receiveText(pa.id, JSON.stringify({ type: "dried" }))).toBe(false);
  });

  it("ignores rename floods", () => {
    const b = new Board("x-y-z");
    const a = new FakeConn();
    const pa = b.join(a)!;
    for (let i = 0; i < 30; i++) b.receiveText(pa.id, rename(`Name ${i}`));
    expect(a.json().filter((m) => m.type === "rename").length).toBeLessThanOrEqual(LIMITS.renamesPerMinute);
  });
});

describe("host", () => {
  const SECRET = "s3cret-host-key_0123456789abcdef";
  const OTHER = "someone-else-guessing_0123456789";
  const host = (secret: string) => JSON.stringify({ type: "host", secret });
  const clear = JSON.stringify({ type: "clear" });

  it("is whoever opened the sheet first, and anyone with the same secret later", () => {
    const b = new Board("x-y-z");
    const first = new FakeConn(), second = new FakeConn(), projector = new FakeConn();
    const p1 = b.join(first)!;
    const p2 = b.join(second)!;
    b.receiveText(p2.id, host(OTHER)); // not first: can't set the secret
    b.receiveText(p1.id, host(SECRET));
    expect(first.json().some((m) => m.type === "host")).toBe(true);
    expect(second.json().some((m) => m.type === "host")).toBe(false);
    b.receiveText(p2.id, host(OTHER)); // wrong secret
    expect(second.json().some((m) => m.type === "host")).toBe(false);
    const p3 = b.join(projector)!;
    b.receiveText(p3.id, host(SECRET));
    expect(projector.json().some((m) => m.type === "host")).toBe(true);
  });

  it("stays host after the first painter leaves and comes back", () => {
    const b = new Board("x-y-z");
    const p1 = b.join(new FakeConn())!;
    b.receiveText(p1.id, host(SECRET));
    b.leave(p1.id);
    const other = b.join(new FakeConn())!;
    const back = new FakeConn();
    const again = b.join(back)!;
    b.receiveText(other.id, host(OTHER));
    b.receiveText(again.id, host(SECRET));
    expect(back.json().some((m) => m.type === "host")).toBe(true);
  });

  it("drops painters who send a malformed secret", () => {
    const b = new Board("x-y-z");
    const p = b.join(new FakeConn())!;
    expect(b.receiveText(p.id, host("short"))).toBe(false);
  });

  it("can clear the sheet; nobody else can", () => {
    const t = clock();
    const b = new Board("x-y-z", t.now);
    const hostConn = new FakeConn(), guest = new FakeConn();
    const ph = b.join(hostConn)!;
    const pg = b.join(guest)!;
    b.receiveText(ph.id, host(SECRET));
    b.receive(pg.id, stroke(2, 1));
    b.receive(pg.id, stroke(2, 2));

    b.receiveText(pg.id, clear); // a guest: ignored
    expect(guest.json().some((m) => m.type === "clear")).toBe(false);
    expect(b.historyBytes).toBeGreaterThan(0);

    b.receiveText(ph.id, clear);
    expect(guest.json().at(-1)).toEqual({ type: "clear", clearSeq: 2 });
    expect(hostConn.json().at(-1)).toEqual({ type: "clear", clearSeq: 2 });
    expect(b.historyBytes).toBe(0);

    // A late joiner gets no old strokes and learns of the clear.
    const late = new FakeConn();
    b.join(late);
    expect(late.strokes()).toHaveLength(0);
    expect(late.json()[0]).toMatchObject({ type: "welcome", clearSeq: 2 });
  });

  it("can't clear twice within a few seconds", () => {
    const t = clock();
    const b = new Board("x-y-z", t.now);
    const c = new FakeConn();
    const ph = b.join(c)!;
    b.receiveText(ph.id, host(SECRET));
    b.receiveText(ph.id, clear);
    b.receiveText(ph.id, clear);
    expect(c.json().filter((m) => m.type === "clear")).toHaveLength(1);
    t.advance(LIMITS.clearEveryMs);
    b.receiveText(ph.id, clear);
    expect(c.json().filter((m) => m.type === "clear")).toHaveLength(2);
  });
});
