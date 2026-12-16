// One shared sheet: who is connected, the stroke history, and when it dries up.
// Knows nothing about sockets beyond the small `Conn` interface, so it can be
// tested without a network.

import { createHash, timingSafeEqual } from "node:crypto";
import {
  BROWSER_ID_RE,
  cleanName,
  HOST_SECRET_RE,
  decodeCursor,
  decodeSnapshot,
  decodeStroke,
  encodeCursorStamped,
  encodeSnapshot,
  encodeStamped,
  messageType,
  MSG_CURSOR,
  MSG_SNAPSHOT,
  MSG_SNAPSHOT_STAMPED,
  MSG_STROKE,
  SNAPSHOT_MAX_BYTES,
  type Peer,
  type ServerControl,
  SHEET_H,
  SHEET_W,
} from "../../shared/protocol.ts";
import { randomName } from "../../shared/words.ts";
import { randomPrompt } from "../../shared/prompts.ts";
import { PALETTES, PAPERS, paletteIndexFor, paperIndexFor } from "../../shared/sheet.ts";
import { LIMITS, TokenBucket } from "./limits.ts";

export interface Conn {
  send(data: Uint8Array | string): void;
  close(code: number, reason: string): void;
}

interface Client {
  peer: Peer;
  conn: Conn;
  points: TokenBucket;
  cursors: TokenBucket;
  renames: TokenBucket;
  hostTries: TokenBucket;
  snapshots: TokenBucket;
  waves: TokenBucket;
  looks: TokenBucket;
  isHost: boolean;
  /** this browser can take snapshots of the sheet */
  canKeep: boolean;
  /** join order, for picking the longest-connected painter */
  order: number;
  /** what the keeper's announced snapshot covers, until its picture arrives */
  mark: { seq: number; upTo: number } | null;
  /** a projector view: sees everything, paints nothing, isn't listed among the painters */
  watcher: boolean;
  /** the browser's own id, if it sent one (how a removed painter stays out) */
  browserId: string | null;
  /** strokes this painter has begun and not yet ended (they may finish during a pause) */
  openStrokes: Set<number>;
}

export interface JoinOptions {
  /** join as a watcher (the projector view) */
  watch?: boolean;
  /** the browser's own random id */
  browserId?: string;
}

/**
 * The sheet as a picture, taken by one painter's browser (the keeper). It holds
 * every stroke chunk up to `seq`, and the keeper's own chunks up to `upTo`.
 */
interface StoredSnapshot {
  seq: number;
  keeperId: number;
  upTo: number;
  /** ready to send: a MSG_SNAPSHOT_STAMPED frame */
  frame: Uint8Array;
}

/** Snapshot memory across all boards, so many busy boards can't exhaust the server. */
let snapshotBytesTotal = 0;

const hashSecret = (secret: string) => createHash("sha256").update(secret).digest();

/** Close codes the browser understands. */
export const CLOSE = {
  full: 4001,
  dried: 4002,
  notFound: 4004,
  removed: 4003,
  tooMany: 4029,
  badMessage: 4400,
} as const;

export class Board {
  readonly created: number;
  lastStroke: number | null = null;
  /** last time anyone was connected */
  lastPresence: number;
  private clients = new Map<number, Client>();
  private nextClientId = 1;
  private seq = 0;
  /** stamped stroke chunks, in order */
  private log: { seq: number; data: Uint8Array; clientId: number }[] = [];
  private snapshot: StoredSnapshot | null = null;
  /** the painter whose browser keeps the snapshot up to date */
  private keeperId: number | null = null;
  private joinOrder = 0;
  private logBytes = 0;
  /** the first painter ever to join may set the host secret */
  private firstClientId: number | null = null;
  /** sha256 of the host secret; only the hash is kept */
  private hostHash: Buffer | null = null;
  /** seq at the last clear */
  private clearSeq = 0;
  private lastClear = -Infinity;
  /** last time of each host action (dry, prompt) */
  private lastHostAction = new Map<string, number>();
  private prompt: { text: string; at: number } | null = null;
  /** the sheet's paper and colours: from its name, until the host picks others */
  private paper: number;
  private palette: number;
  /** the host paused painting for everyone else */
  private paused = false;
  /** when the last host connection went away, while paused */
  private hostGoneAt: number | null = null;
  /** the host finished the sheet: it is dry, and the sweep drops it */
  private finished = false;
  /** browsers the host removed; they can't come back to this sheet */
  private removed = new Set<string>();

  readonly slug: string;
  private now: () => number;

  constructor(slug: string, now: () => number = Date.now) {
    this.slug = slug;
    this.now = now;
    this.paper = paperIndexFor(slug);
    this.palette = paletteIndexFor(slug);
    this.created = now();
    this.lastPresence = this.created;
  }

  get size(): number {
    return this.clients.size;
  }

  /** painters, not counting projector views */
  get painters(): number {
    let n = 0;
    for (const c of this.clients.values()) if (!c.watcher) n++;
    return n;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  get historyBytes(): number {
    return this.logBytes;
  }

  /** seq of the stored snapshot, if any (for tests and logs) */
  get snapshotSeq(): number | null {
    return this.snapshot?.seq ?? null;
  }

  get keeper(): number | null {
    return this.keeperId;
  }

  expiresAt(): number {
    const byAge = this.created + LIMITS.maxAgeMs;
    if (this.lastStroke === null) return Math.min(byAge, this.lastPresence + LIMITS.untouchedMs + LIMITS.idleMs);
    return Math.min(byAge, this.lastStroke + LIMITS.idleMs);
  }

  /** Should the sweep remove this board now? */
  isExpired(): boolean {
    if (this.finished) return true;
    const t = this.now();
    if (t >= this.created + LIMITS.maxAgeMs) return true;
    if (this.lastStroke !== null) return t >= this.lastStroke + LIMITS.idleMs;
    // Never painted on: gone once nobody has been here for a while.
    return this.clients.size === 0 && t >= this.lastPresence + LIMITS.untouchedMs;
  }

  /**
   * Add a painter. `since` is the last seq a reconnecting browser already has;
   * `wantedName` is the name the painter chose earlier, if any.
   */
  join(conn: Conn, since = 0, wantedName?: string, canKeep = false, opts: JoinOptions = {}): Peer | null {
    if (this.finished) {
      conn.send(JSON.stringify({ type: "dried" } satisfies ServerControl));
      conn.close(CLOSE.dried, "dried");
      return null;
    }
    const watcher = !!opts.watch;
    const browserId = opts.browserId && BROWSER_ID_RE.test(opts.browserId) ? opts.browserId : null;
    if (browserId && this.removed.has(browserId)) {
      conn.send(JSON.stringify({ type: "removed" } satisfies ServerControl));
      conn.close(CLOSE.removed, "removed");
      return null;
    }
    const watchers = this.clients.size - this.painters;
    if (watcher ? watchers >= LIMITS.watchersPerBoard : this.painters >= LIMITS.clientsPerBoard) {
      conn.send(JSON.stringify({ type: "full" } satisfies ServerControl));
      conn.close(CLOSE.full, "board full");
      return null;
    }
    const taken = new Set([...this.clients.values()].map((c) => c.peer.name));
    const peer: Peer = { id: this.nextClientId++, name: watcher ? "projector" : cleanName(wantedName) || randomName(taken) };
    if (this.nextClientId > 65_000) this.nextClientId = 1;
    const client: Client = {
      peer,
      conn,
      points: new TokenBucket(LIMITS.pointsPerSecond, LIMITS.pointsBurst, this.now),
      cursors: new TokenBucket(LIMITS.cursorsPerSecond, LIMITS.cursorsPerSecond, this.now),
      renames: new TokenBucket(LIMITS.renamesPerMinute / 60, LIMITS.renamesPerMinute, this.now),
      hostTries: new TokenBucket(LIMITS.hostTriesPerMinute / 60, LIMITS.hostTriesPerMinute, this.now),
      snapshots: new TokenBucket(1 / LIMITS.snapshotEverySeconds, 2, this.now),
      waves: new TokenBucket(LIMITS.wavesPerSecond, LIMITS.wavesPerSecond * 2, this.now),
      looks: new TokenBucket(LIMITS.looksPerSecond, LIMITS.looksPerSecond * 2, this.now),
      isHost: false,
      canKeep,
      order: this.joinOrder++,
      mark: null,
      watcher,
      browserId,
      openStrokes: new Set(),
    };
    // A projector opened first doesn't become the host: the first painter does.
    if (!watcher) this.firstClientId ??= peer.id;
    // If `since` is ahead of us (the server restarted), the browser needs everything.
    const from = since > this.seq ? 0 : since;
    // A newcomer (or a browser that missed more than we still keep) gets the
    // snapshot and only what came after it, instead of every stroke ever.
    const oldest = this.log.length ? this.log[0].seq : this.seq + 1;
    const snap = this.snapshot && (from === 0 || from < oldest - 1) ? this.snapshot : null;
    const welcome: ServerControl = {
      type: "welcome",
      you: peer,
      peers: [...this.clients.values()].filter((c) => !c.watcher).map((c) => c.peer),
      seq: this.seq,
      boardTime: this.now() - this.created,
      expiresAt: this.expiresAt(),
      clearSeq: this.clearSeq,
      ...(snap ? { snapshot: snap.seq } : {}),
      ...(this.prompt && this.now() - this.prompt.at < LIMITS.promptShownMs ? { prompt: this.prompt.text } : {}),
      paper: this.paper,
      palette: this.palette,
      ...(this.paused ? { paused: true } : {}),
      ...(watcher ? { watcher: true } : {}),
    };
    conn.send(JSON.stringify(welcome));
    if (snap) {
      conn.send(snap.frame);
      for (const e of this.log) {
        if (e.seq <= snap.seq) continue;
        if (e.clientId === snap.keeperId && e.seq <= snap.upTo) continue; // already in the picture
        conn.send(e.data);
      }
    } else {
      for (const e of this.log) if (e.seq > from) conn.send(e.data);
    }
    if (!watcher) this.broadcast(JSON.stringify({ type: "join", peer } satisfies ServerControl));
    this.clients.set(peer.id, client);
    this.lastPresence = this.now();
    this.electKeeper();
    return peer;
  }

  /**
   * Who keeps the snapshot: the host's browser if it can, then a projector view
   * (always visible, never busy painting), otherwise whoever has been here longest.
   */
  private electKeeper(): void {
    const rank = (c: Client) => (c.isHost ? 2 : c.watcher ? 1 : 0);
    let best: Client | null = null;
    for (const c of this.clients.values()) {
      if (!c.canKeep) continue;
      if (!best || rank(c) > rank(best) || (rank(c) === rank(best) && c.order < best.order)) best = c;
    }
    const id = best ? best.peer.id : null;
    if (id === this.keeperId) return;
    const old = this.keeperId !== null ? this.clients.get(this.keeperId) : undefined;
    if (old) {
      old.mark = null;
      old.conn.send(JSON.stringify({ type: "keeper", on: false } satisfies ServerControl));
    }
    this.keeperId = id;
    if (best) best.conn.send(JSON.stringify({ type: "keeper", on: true } satisfies ServerControl));
  }

  leave(id: number): void {
    const client = this.clients.get(id);
    if (!client) return;
    this.clients.delete(id);
    this.lastPresence = this.now();
    if (!client.watcher) this.broadcast(JSON.stringify({ type: "leave", id } satisfies ServerControl));
    if (client.isHost && this.paused && ![...this.clients.values()].some((c) => c.isHost)) this.hostGoneAt = this.now();
    if (id === this.keeperId) {
      this.keeperId = null;
      this.electKeeper();
    }
  }

  /** A text frame from painter `id`. Returns false if the painter should be dropped. */
  receiveText(id: number, text: string): boolean {
    const client = this.clients.get(id);
    if (!client) return false;
    let msg: { type?: unknown; name?: unknown; secret?: unknown; seq?: unknown; x?: unknown; y?: unknown; paper?: unknown; palette?: unknown; on?: unknown; id?: unknown };
    try {
      msg = JSON.parse(text);
    } catch {
      return false;
    }
    if (typeof msg !== "object" || msg === null) return false;
    // A projector view only helps with snapshots; anything else it says is ignored.
    if (client.watcher && msg.type !== "snapshot") return true;
    switch (msg.type) {
      case "rename":
        return this.rename(client, msg.name);
      case "host":
        return this.claimHost(client, msg.secret);
      case "clear":
        if (client.isHost) this.clear();
        return true;
      case "dry":
      case "prompt":
        if (client.isHost) this.hostAction(msg.type);
        return true;
      case "look": {
        const ok = (v: unknown, n: number) => v === undefined || (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < n);
        if (!ok(msg.paper, PAPERS.length) || !ok(msg.palette, PALETTES.length)) return false;
        if (!client.isHost || !client.looks.take(1)) return true;
        this.paper = (msg.paper as number | undefined) ?? this.paper;
        this.palette = (msg.palette as number | undefined) ?? this.palette;
        this.broadcast(JSON.stringify({ type: "look", paper: this.paper, palette: this.palette } satisfies ServerControl));
        return true;
      }
      case "finish":
        if (client.isHost) this.dry(true);
        return true;
      case "pause": {
        if (typeof msg.on !== "boolean") return false;
        if (!client.isHost || !client.looks.take(1)) return true;
        this.setPaused(msg.on);
        return true;
      }
      case "remove": {
        const target = typeof msg.id === "number" ? this.clients.get(msg.id) : undefined;
        if (typeof msg.id !== "number") return false;
        if (!client.isHost || !target || target.isHost || !client.looks.take(1)) return true;
        if (target.browserId && this.removed.size < LIMITS.removedPerBoard) this.removed.add(target.browserId);
        target.conn.send(JSON.stringify({ type: "removed" } satisfies ServerControl));
        target.conn.close(CLOSE.removed, "removed");
        this.leave(target.peer.id);
        return true;
      }
      case "wave": {
        const { x, y } = msg;
        if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return false;
        if (x < 0 || y < 0 || x > SHEET_W || y > SHEET_H || !client.waves.take(1)) return true;
        const out = JSON.stringify({ type: "wave", id: client.peer.id, x: Math.round(x), y: Math.round(y) } satisfies ServerControl);
        this.broadcast(out, client.peer.id);
        return true;
      }
      case "snapshot": {
        // Ignored unless it comes from the keeper and makes sense; never a reason to drop anyone.
        const seq = msg.seq;
        if (client.peer.id !== this.keeperId || typeof seq !== "number" || !Number.isInteger(seq)) return true;
        if (seq < this.clearSeq || seq > this.seq) return true;
        client.mark = { seq, upTo: this.seq };
        return true;
      }
      default:
        return false;
    }
  }

  private rename(client: Client, wanted: unknown): boolean {
    const id = client.peer.id;
    if (!client.renames.take(1)) return true; // too many renames: ignore
    // Several painters may share a name; their cursor colours tell them apart.
    const name = cleanName(wanted);
    // Nothing usable: tell the painter their current name so their chip stays honest.
    if (!name || name === client.peer.name) {
      client.conn.send(JSON.stringify({ type: "rename", id, name: client.peer.name } satisfies ServerControl));
      return true;
    }
    client.peer.name = name;
    const out = JSON.stringify({ type: "rename", id, name } satisfies ServerControl);
    for (const c of this.clients.values()) c.conn.send(out);
    return true;
  }

  /**
   * The first painter on a sheet sets its host secret; anyone presenting the
   * same secret later (a reload, the projector laptop) is host too.
   */
  private claimHost(client: Client, secret: unknown): boolean {
    if (typeof secret !== "string" || !HOST_SECRET_RE.test(secret)) return false;
    if (client.isHost || !client.hostTries.take(1)) return true;
    const hash = hashSecret(secret);
    if (this.hostHash === null && client.peer.id === this.firstClientId) this.hostHash = hash;
    if (this.hostHash && timingSafeEqual(this.hostHash, hash)) {
      client.isHost = true;
      this.hostGoneAt = null;
      client.conn.send(JSON.stringify({ type: "host" } satisfies ServerControl));
      this.electKeeper();
    }
    return true;
  }

  private setPaused(on: boolean): void {
    if (on === this.paused) return;
    this.paused = on;
    this.hostGoneAt = null;
    this.broadcast(JSON.stringify({ type: "pause", on } satisfies ServerControl));
  }

  /** Host only: the hair dryer or a prompt, for everyone (not too often). */
  private hostAction(kind: "dry" | "prompt"): void {
    const t = this.now();
    if (t - (this.lastHostAction.get(kind) ?? -Infinity) < LIMITS.hostActionEveryMs) return;
    this.lastHostAction.set(kind, t);
    if (kind === "prompt") {
      const text = randomPrompt(this.prompt?.text);
      this.prompt = { text, at: t };
      this.broadcast(JSON.stringify({ type: "prompt", text } satisfies ServerControl));
    } else {
      this.broadcast(JSON.stringify({ type: kind } satisfies ServerControl));
    }
  }

  /** Host only: wipe the sheet for everyone. Late and reconnecting painters catch up via clearSeq. */
  private clear(): void {
    const t = this.now();
    if (t - this.lastClear < LIMITS.clearEveryMs) return;
    this.lastClear = t;
    this.clearSeq = this.seq;
    this.log = [];
    this.logBytes = 0;
    this.dropSnapshot();
    for (const c of this.clients.values()) c.mark = null;
    this.broadcast(JSON.stringify({ type: "clear", clearSeq: this.clearSeq } satisfies ServerControl));
  }

  /** A binary frame from painter `id`. Returns false if the painter should be dropped. */
  receive(id: number, data: Uint8Array): boolean {
    const client = this.clients.get(id);
    if (!client) return false;
    switch (messageType(data)) {
      case MSG_STROKE: {
        const chunk = decodeStroke(data);
        if (!chunk) return false;
        if (client.watcher) return true;
        // Paused: only the host paints; strokes begun before the pause may finish.
        if (this.paused && !client.isHost && (chunk.start || !client.openStrokes.has(chunk.strokeId))) return true;
        if (this.logBytes >= LIMITS.logBytes) return true; // sheet is full: ignore quietly
        // Too fast: drop. An empty chunk (a stroke's end) counts as one point, so it isn't free.
        if (!client.points.take(Math.max(1, chunk.points.length))) return true;
        if (chunk.start && client.openStrokes.size < 16) client.openStrokes.add(chunk.strokeId);
        if (chunk.end) client.openStrokes.delete(chunk.strokeId);
        const t = this.now();
        this.seq++;
        const stamped = encodeStamped(chunk, this.seq, id, t - this.created);
        this.log.push({ seq: this.seq, data: stamped, clientId: id });
        this.logBytes += stamped.byteLength;
        const wasIdle = this.lastStroke === null;
        this.lastStroke = t;
        this.broadcast(stamped, id);
        if (wasIdle) this.broadcast(JSON.stringify({ type: "expires", expiresAt: this.expiresAt() } satisfies ServerControl));
        return true;
      }
      case MSG_CURSOR: {
        const c = decodeCursor(data);
        if (!c) return false;
        if (client.watcher) return true;
        if (client.cursors.take(1)) this.broadcast(encodeCursorStamped(id, c.x, c.y), id);
        return true;
      }
      case MSG_SNAPSHOT:
        return this.storeSnapshot(client, data);
      default:
        return false;
    }
  }

  /** The keeper's picture of the sheet. Returns false only for a malformed frame. */
  private storeSnapshot(client: Client, data: Uint8Array): boolean {
    if (data.byteLength > SNAPSHOT_MAX_BYTES + 16) return false;
    const frame = decodeSnapshot(data);
    if (!frame) return false;
    const mark = client.mark;
    client.mark = null;
    // Not (or no longer) the keeper, nothing announced, or too often: ignore.
    if (client.peer.id !== this.keeperId || !mark || !client.snapshots.take(1)) return true;
    if (mark.seq < this.clearSeq) return true;
    const out = encodeSnapshot(MSG_SNAPSHOT_STAMPED, { ...frame, seq: mark.seq });
    const freed = this.snapshot?.frame.byteLength ?? 0;
    if (snapshotBytesTotal - freed + out.byteLength > LIMITS.snapshotTotalBytes) return true;
    this.dropSnapshot();
    this.snapshot = { seq: mark.seq, keeperId: client.peer.id, upTo: mark.upTo, frame: out };
    snapshotBytesTotal += out.byteLength;
    // History the snapshot covers is only needed by browsers that were here
    // all along; once the log gets big, let it go.
    if (this.logBytes > LIMITS.logBytes / 2) {
      const keep = this.log.filter((e) => e.seq > mark.seq);
      this.logBytes = keep.reduce((n, e) => n + e.data.byteLength, 0);
      this.log = keep;
    }
    return true;
  }

  private dropSnapshot(): void {
    if (!this.snapshot) return;
    snapshotBytesTotal -= this.snapshot.frame.byteLength;
    this.snapshot = null;
  }

  /** A pause ends once the host has been gone this long (closed the laptop, lost the connection). */
  endOrphanedPause(): void {
    if (this.paused && this.hostGoneAt !== null && this.now() - this.hostGoneAt >= LIMITS.pauseWithoutHostMs) this.setPaused(false);
  }

  /** Remind everyone when the sheet dries up (it moves later with every stroke). */
  announceExpiry(): void {
    this.broadcast(JSON.stringify({ type: "expires", expiresAt: this.expiresAt() } satisfies ServerControl));
  }

  /** Tell everyone the sheet has dried and disconnect them. */
  dry(byHost = false): void {
    this.finished = true;
    const msg = JSON.stringify((byHost ? { type: "dried", byHost } : { type: "dried" }) satisfies ServerControl);
    for (const c of this.clients.values()) {
      c.conn.send(msg);
      c.conn.close(CLOSE.dried, "dried");
    }
    this.clients.clear();
    this.log = [];
    this.logBytes = 0;
    this.dropSnapshot();
  }

  private broadcast(data: Uint8Array | string, except?: number): void {
    for (const [id, c] of this.clients) if (id !== except) c.conn.send(data);
  }
}
