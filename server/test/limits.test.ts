import { describe, expect, it } from "vitest";
import { clientIp, StallWatch } from "../src/limits.ts";

describe("the caller's address", () => {
  it("is the last forwarded entry, the one Cloud Run added", () => {
    expect(clientIp("203.0.113.7", "10.0.0.1")).toBe("203.0.113.7");
    // what the caller claims comes first and is not believed
    expect(clientIp("1.2.3.4, 203.0.113.7", "10.0.0.1")).toBe("203.0.113.7");
    expect(clientIp(["1.2.3.4", "5.6.7.8, 203.0.113.7"], "10.0.0.1")).toBe("203.0.113.7");
  });

  it("falls back to the socket's address", () => {
    expect(clientIp(undefined, "127.0.0.1")).toBe("127.0.0.1");
    expect(clientIp("", undefined)).toBe("unknown");
  });
});

describe("StallWatch", () => {
  it("flags a connection whose unsent data stays put for three checks", () => {
    const w = new StallWatch<object>(1000, 3);
    const k = {};
    expect(w.stalled(k, 5000)).toBe(false); // first sight
    expect(w.stalled(k, 5000)).toBe(false);
    expect(w.stalled(k, 6000)).toBe(false);
    expect(w.stalled(k, 6000)).toBe(true);
  });

  it("leaves slow but moving connections and small backlogs alone", () => {
    const w = new StallWatch<object>(1000, 3);
    const slow = {}, small = {};
    for (let n = 9000; n > 2000; n -= 1000) expect(w.stalled(slow, n)).toBe(false);
    for (let i = 0; i < 10; i++) expect(w.stalled(small, 800)).toBe(false);
  });
});
