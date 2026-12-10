// Puddle board server: HTTP for health checks, WebSockets at /b/<board-name>.
// Boards live in memory; the sweep removes them when they dry up.
//
//   PORT                   listen port (Cloud Run sets it; default 8790)
//   PUDDLE_ORIGINS         comma-separated allowed page origins
//   PUDDLE_*               limits and timers, see limits.ts

import { createServer, type IncomingMessage } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { isSlug, messageType, MSG_SNAPSHOT, SNAPSHOT_MAX_BYTES } from "../../shared/protocol.ts";
import { Board, CLOSE } from "./board.ts";
import { HourlyCounter, LIMITS } from "./limits.ts";

const PORT = Number(process.env.PORT) || 8790;
const ORIGINS = new Set(
  (process.env.PUDDLE_ORIGINS ?? "http://localhost:5199,http://127.0.0.1:5199,https://apps.primbs.ca")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);

export const boards = new Map<string, Board>();
const connectionsPerIp = new Map<string, number>();
const createdPerIp = new HourlyCounter();

/** The caller's address: Cloud Run puts the real one first in X-Forwarded-For. */
function clientIp(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
  return first || req.socket.remoteAddress || "unknown";
}

const http = createServer((req, res) => {
  if (req.url === "/health" || req.url === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("Puddle board server. Boards are at wss://…/b/<name>.");
});

// Frames are small, except the keeper's snapshot picture (checked per message below).
const wss = new WebSocketServer({ noServer: true, maxPayload: SNAPSHOT_MAX_BYTES + 16 });

http.on("upgrade", (req, socket, head) => {
  const reject = (status: number, text: string) => {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  const url = new URL(req.url ?? "/", "http://x");
  const m = url.pathname.match(/^\/b\/([^/]+)$/);
  if (!m || !isSlug(m[1])) return reject(404, "Not Found");
  const origin = req.headers.origin ?? "";
  if (!ORIGINS.has(origin)) return reject(403, "Forbidden");
  const ip = clientIp(req);
  if ((connectionsPerIp.get(ip) ?? 0) >= LIMITS.connectionsPerIp) return reject(429, "Too Many Requests");

  const slug = m[1];
  if (!boards.has(slug)) {
    if (boards.size >= LIMITS.boards || createdPerIp.count(ip) >= LIMITS.boardsPerIpPerHour) {
      return reject(429, "Too Many Requests");
    }
  }
  const since = Math.max(0, Math.trunc(Number(url.searchParams.get("since")) || 0));
  const name = url.searchParams.get("name") ?? undefined;
  const canKeep = url.searchParams.get("keep") === "1";
  wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, slug, ip, since, name, canKeep));
});

function onConnection(ws: WebSocket, slug: string, ip: string, since: number, name: string | undefined, canKeep: boolean): void {
  let board = boards.get(slug);
  if (!board) {
    board = new Board(slug);
    boards.set(slug, board);
    createdPerIp.add(ip);
  }
  connectionsPerIp.set(ip, (connectionsPerIp.get(ip) ?? 0) + 1);

  const conn = {
    send: (data: Uint8Array | string) => {
      if (ws.readyState === ws.OPEN) ws.send(data);
    },
    close: (code: number, reason: string) => ws.close(code, reason),
  };
  const peer = board.join(conn, since, name, canKeep);

  ws.on("message", (data, isBinary) => {
    if (!peer) return;
    const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
    if (buf.byteLength > LIMITS.maxFrameBytes && (!isBinary || messageType(buf) !== MSG_SNAPSHOT)) {
      ws.close(CLOSE.badMessage, "too big");
      return;
    }
    if (!isBinary) {
      if (!board.receiveText(peer.id, buf.toString("utf8"))) ws.close(CLOSE.badMessage, "bad message");
      return;
    }
    if (!board.receive(peer.id, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))) {
      ws.close(CLOSE.badMessage, "bad message");
    }
  });

  ws.on("close", () => {
    if (peer) board.leave(peer.id);
    const n = (connectionsPerIp.get(ip) ?? 1) - 1;
    if (n > 0) connectionsPerIp.set(ip, n);
    else connectionsPerIp.delete(ip);
  });
}

function sweep(): void {
  for (const [slug, board] of boards) {
    if (board.isExpired()) {
      board.dry();
      boards.delete(slug);
    } else if (board.size) {
      board.announceExpiry();
    }
  }
}

setInterval(sweep, LIMITS.sweepEveryMs).unref();

http.listen(PORT, () => {
  console.log(`Puddle board server on :${PORT}, origins: ${[...ORIGINS].join(", ")}`);
});

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    // Cloud Run sends SIGTERM before stopping an instance. Browsers reconnect on their own.
    wss.clients.forEach((ws) => ws.close(1012, "restarting"));
    http.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
