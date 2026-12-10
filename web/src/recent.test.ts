import { beforeEach, describe, expect, it } from "vitest";
import { forgetSheet, recentSheets, rememberSheet } from "./recent";

class MemoryStorage {
  data = new Map<string, string>();
  limit = Infinity;
  getItem(k: string) {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    if (v.length > this.limit) throw new Error("QuotaExceededError");
    this.data.set(k, v);
  }
}
let store: MemoryStorage;
beforeEach(() => {
  store = new MemoryStorage();
  (globalThis as { localStorage?: unknown }).localStorage = store;
});
const thumb = (n: number) => "data:image/jpeg;base64," + "A".repeat(n);

describe("sheets this browser was on", () => {
  it("lists them newest first and keeps what it learned", () => {
    rememberSheet("quiet-owl-bloom", { expiresAt: 5000, thumb: thumb(10) }, 1000);
    rememberSheet("thursday-meetup", { expiresAt: 9000 }, 2000);
    rememberSheet("quiet-owl-bloom", {}, 3000);
    const list = recentSheets(3500);
    expect(list.map((s) => s.slug)).toEqual(["quiet-owl-bloom", "thursday-meetup"]);
    expect(list[0]).toEqual({ slug: "quiet-owl-bloom", at: 3000, expiresAt: 5000, thumb: thumb(10) });
  });

  it("drops sheets that dried up, and forgets on request", () => {
    rememberSheet("quiet-owl-bloom", { expiresAt: 5000 }, 1000);
    rememberSheet("thursday-meetup", { expiresAt: 9000 }, 2000);
    expect(recentSheets(6000).map((s) => s.slug)).toEqual(["thursday-meetup"]);
    forgetSheet("thursday-meetup");
    expect(recentSheets(6000)).toEqual([]);
  });

  it("keeps at most twelve", () => {
    for (let i = 0; i < 20; i++) rememberSheet(`sheet-${String.fromCharCode(97 + i)}`, { expiresAt: 1e12 }, 1000 + i);
    const list = recentSheets(2000);
    expect(list).toHaveLength(12);
    expect(list[0].slug).toBe("sheet-t");
  });

  it("ignores anything in storage that isn't a sheet it wrote", () => {
    store.setItem("puddle-recent", JSON.stringify([{ slug: "<img src=x>", at: 1, expiresAt: 1e12 }, { slug: "fine-name", at: 1, expiresAt: 1e12, thumb: "javascript:alert(1)" }, 42]));
    expect(recentSheets(10)).toEqual([{ slug: "fine-name", at: 1, expiresAt: 1e12 }]);
    store.setItem("puddle-recent", "not json");
    expect(recentSheets(10)).toEqual([]);
  });

  it("drops the oldest pictures when storage is full", () => {
    rememberSheet("first-sheet", { expiresAt: 1e12, thumb: thumb(600) }, 1);
    store.limit = 1000;
    rememberSheet("second-sheet", { expiresAt: 1e12, thumb: thumb(600) }, 2);
    const list = recentSheets(10);
    expect(list.map((s) => [s.slug, !!s.thumb])).toEqual([
      ["second-sheet", true],
      ["first-sheet", false],
    ]);
  });
});
