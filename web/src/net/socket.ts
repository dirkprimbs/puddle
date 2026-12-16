// The connection to a board: reconnects on its own and picks up where it left off.

import {
  type ClientControl,
  decodeCursorStamped,
  decodeSnapshot,
  decodeStamped,
  messageType,
  MSG_CURSOR_STAMPED,
  MSG_SNAPSHOT_STAMPED,
  MSG_STROKE_STAMPED,
  type Cursor,
  type ServerControl,
  type SnapshotFrame,
  type StampedChunk,
} from "../../../shared/protocol.ts";

export type Status = "connecting" | "open" | "offline" | "closed";

export interface SocketHandlers {
  control(msg: ServerControl): void;
  stroke(chunk: StampedChunk): void;
  cursor(c: Cursor): void;
  snapshot(s: SnapshotFrame): void;
  status(s: Status, detail?: string): void;
}

/** Close codes after which reconnecting makes no sense. */
const FINAL = new Set([4001, 4002, 4003, 4004, 4029]);
const MAX_QUEUE = 2000;

const BROWSER_KEY = "puddle-browser";

/** This browser's own random id: lets the host keep a painter they removed from coming straight back. */
export function browserId(): string {
  let id = "";
  try {
    id = localStorage.getItem(BROWSER_KEY) ?? "";
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      id = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      localStorage.setItem(BROWSER_KEY, id);
    }
  } catch {
    /* no storage: no id */
  }
  return id;
}

export function serverBase(): string {
  const fromEnv = import.meta.env.VITE_PUDDLE_SERVER as string | undefined;
  if (fromEnv) return fromEnv.replace(/\/$/, "");
  return `ws://${location.hostname}:8790`;
}

export class BoardSocket {
  /** highest seq received; sent on reconnect so only missed strokes come back */
  lastSeq = 0;
  /** the name this painter chose, sent with every (re)connect */
  name: string;
  /** this browser can take snapshots of the sheet for late joiners */
  canKeep = false;
  /** a projector view: watches, never paints */
  watch = false;
  private ws: WebSocket | null = null;
  private queue: Uint8Array<ArrayBuffer>[] = [];
  private retry = 500;
  private stopped = false;
  private base: string;
  private slug: string;
  private h: SocketHandlers;

  constructor(base: string, slug: string, name: string, canKeep: boolean, handlers: SocketHandlers, watch = false) {
    this.name = name;
    this.canKeep = canKeep;
    this.watch = watch;
    this.base = base;
    this.slug = slug;
    this.h = handlers;
    this.connect();
    window.addEventListener("online", () => this.ws === null && this.connect());
  }

  private connect(): void {
    if (this.stopped) return;
    this.h.status("connecting");
    const q = new URLSearchParams({ since: String(this.lastSeq) });
    if (this.name) q.set("name", this.name);
    if (this.canKeep) q.set("keep", "1");
    if (this.watch) q.set("watch", "1");
    q.set("who", browserId());
    const ws = new WebSocket(`${this.base}/b/${encodeURIComponent(this.slug)}?${q}`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 500;
      this.h.status("open");
      const pending = this.queue;
      this.queue = [];
      for (const m of pending) ws.send(m);
    };
    ws.onmessage = (e) => {
      if (typeof e.data === "string") {
        try {
          this.h.control(JSON.parse(e.data) as ServerControl);
        } catch {
          /* ignore */
        }
        return;
      }
      const buf = e.data as ArrayBuffer;
      const type = messageType(buf);
      if (type === MSG_STROKE_STAMPED) {
        const c = decodeStamped(buf);
        if (!c) return;
        this.lastSeq = Math.max(this.lastSeq, c.seq);
        this.h.stroke(c);
      } else if (type === MSG_CURSOR_STAMPED) {
        const c = decodeCursorStamped(buf);
        if (c) this.h.cursor(c);
      } else if (type === MSG_SNAPSHOT_STAMPED) {
        const s = decodeSnapshot(buf);
        if (!s) return;
        this.lastSeq = Math.max(this.lastSeq, s.seq);
        this.h.snapshot(s);
      }
    };
    ws.onclose = (e) => {
      this.ws = null;
      if (FINAL.has(e.code)) {
        this.stopped = true;
        this.h.status("closed", e.reason);
        return;
      }
      this.h.status("offline");
      setTimeout(() => this.connect(), this.retry);
      this.retry = Math.min(this.retry * 2, 8000);
    };
  }

  get open(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Strokes are queued while offline and sent on reconnect; cursors are just dropped. */
  send(data: Uint8Array<ArrayBuffer>, keep = true): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
    else if (keep && this.queue.length < MAX_QUEUE) this.queue.push(data);
  }

  /** A snapshot picture, only on the open connection (it belongs to the "snapshot" message just sent). */
  sendSnapshot(data: Uint8Array<ArrayBuffer>): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
  }

  /** A control message; dropped while offline (the name goes along on reconnect anyway). */
  sendControl(msg: ClientControl): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  close(): void {
    this.stopped = true;
    this.ws?.close();
  }
}
