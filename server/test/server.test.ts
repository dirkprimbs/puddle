// Starts the real server on a spare port and talks to it over WebSockets.

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { decodeStamped, encodeStroke } from "../../shared/protocol.ts";

const PORT = 18790 + Math.floor(Math.random() * 1000);
const ORIGIN = "http://localhost:5199";
let proc: ChildProcess;

beforeAll(async () => {
  proc = spawn(process.execPath, ["src/server.ts"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(PORT), PUDDLE_ORIGINS: ORIGIN },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve) => proc.stdout!.on("data", (d) => String(d).includes("board server") && resolve()));
});

afterAll(() => {
  proc.kill("SIGTERM");
});

function open(path: string, origin = ORIGIN): Promise<{ ws: WebSocket; msgs: (string | Uint8Array)[] }> {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}${path}`, { origin });
  const msgs: (string | Uint8Array)[] = [];
  ws.on("message", (d, bin) => msgs.push(bin ? new Uint8Array(d as Buffer) : String(d)));
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve({ ws, msgs }));
    ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once("error", reject);
  });
}

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
};

describe("board server", () => {
  it("answers health checks", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/health`);
    expect(await res.text()).toBe("ok");
  });

  it("refuses other origins and bad board names", async () => {
    await expect(open("/b/amber-heron-drift", "https://evil.example")).rejects.toThrow("403");
    await expect(open("/b/../etc")).rejects.toThrow();
    await expect(open("/b/A")).rejects.toThrow("404");
  });

  it("carries a stroke from one painter to another", async () => {
    const a = await open("/b/test-board-one");
    const b = await open("/b/test-board-one");
    await until(() => a.msgs.length > 0 && b.msgs.length > 0);
    expect(JSON.parse(a.msgs[0] as string).type).toBe("welcome");
    a.ws.send(
      encodeStroke({ strokeId: 5, start: true, end: true, tool: 2, pigment: 7, size: 1, points: [{ x: 50, y: 60, p: 0.7, t: 0 }] }),
    );
    await until(() => b.msgs.some((m) => typeof m !== "string"));
    const got = b.msgs.filter((m): m is Uint8Array => typeof m !== "string").map((m) => decodeStamped(m))[0]!;
    expect(got).toMatchObject({ strokeId: 5, tool: 2, pigment: 7, seq: 1 });

    const late = await open("/b/test-board-one");
    await until(() => late.msgs.length >= 2);
    expect(decodeStamped(late.msgs[1] as Uint8Array)?.strokeId).toBe(5);
    for (const c of [a, b, late]) c.ws.close();
  });

  it("cuts a painter who floods the sheet", async () => {
    const a = await open("/b/test-board-flood");
    const b = await open("/b/test-board-flood");
    const empty = encodeStroke({ strokeId: 1, start: false, end: false, tool: 0, pigment: 0, size: 1, points: [] });
    const closed = once(a.ws, "close");
    for (let i = 0; i < 4000; i++) a.ws.send(empty);
    const [code] = await closed;
    expect(code).toBe(4400);
    // the other painter got no more than the point allowance lets through
    const got = b.msgs.filter((m) => typeof m !== "string").length;
    expect(got).toBeLessThanOrEqual(1000);
    b.ws.close();
  });

  it("closes painters who send text or garbage", async () => {
    const a = await open("/b/test-board-two");
    a.ws.send("hello");
    const [code] = await once(a.ws, "close");
    expect(code).toBe(4400);
  });
});
