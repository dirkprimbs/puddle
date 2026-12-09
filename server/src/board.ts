// One shared sheet: who is connected, the stroke history, and when it dries up.
// Knows nothing about sockets beyond the small `Conn` interface, so it can be
// tested without a network.

import { createHash, timingSafeEqual } from "node:crypto";
import {
  cleanName,
  HOST_SECRET_RE,
  decodeCursor,
  decodeStroke,
  encodeCursorStamped,
  encodeStamped,
  messageType,
  MSG_CURSOR,
  MSG_STROKE,
  type Peer,
  type ServerControl,
} from "../../shared/protocol.ts";
import { randomName } from "../../shared/words.ts";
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
  isHost: boolean;
}

const hashSecret = (secret: string) => createHash("sha256").update(secret).digest();

/** Close codes the browser understands. */
export const CLOSE = {
  full: 4001,
  dried: 4002,
  notFound: 4004,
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
  private log: { seq: number; data: Uint8Array }[] = [];
  private logBytes = 0;
  /** the first painter ever to join may set the host secret */
  private firstClientId: number | null = null;
  /** sha256 of the host secret; only the hash is kept */
  private hostHash: Buffer | null = null;
  /** seq at the last clear */
  private clearSeq = 0;
  private lastClear = -Infinity;

  readonly slug: string;
  private now: () => number;

  constructor(slug: string, now: () => number = Date.now) {
    this.slug = slug;
    this.now = now;
    this.created = now();
    this.lastPresence = this.created;
  }

  get size(): number {
    return this.clients.size;
  }

  get historyBytes(): number {
    return this.logBytes;
  }

  expiresAt(): number {
    const byAge = this.created + LIMITS.maxAgeMs;
    if (this.lastStroke === null) return Math.min(byAge, this.lastPresence + LIMITS.untouchedMs + LIMITS.idleMs);
    return Math.min(byAge, this.lastStroke + LIMITS.idleMs);
  }

  /** Should the sweep remove this board now? */
  isExpired(): boolean {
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
  join(conn: Conn, since = 0, wantedName?: string): Peer | null {
    if (this.clients.size >= LIMITS.clientsPerBoard) {
      conn.send(JSON.stringify({ type: "full" } satisfies ServerControl));
      conn.close(CLOSE.full, "board full");
      return null;
    }
    const taken = new Set([...this.clients.values()].map((c) => c.peer.name));
    const peer: Peer = { id: this.nextClientId++, name: cleanName(wantedName) || randomName(taken) };
    if (this.nextClientId > 65_000) this.nextClientId = 1;
    const client: Client = {
      peer,
      conn,
      points: new TokenBucket(LIMITS.pointsPerSecond, LIMITS.pointsBurst, this.now),
      cursors: new TokenBucket(LIMITS.cursorsPerSecond, LIMITS.cursorsPerSecond, this.now),
      renames: new TokenBucket(LIMITS.renamesPerMinute / 60, LIMITS.renamesPerMinute, this.now),
      hostTries: new TokenBucket(LIMITS.hostTriesPerMinute / 60, LIMITS.hostTriesPerMinute, this.now),
      isHost: false,
    };
    this.firstClientId ??= peer.id;
    const welcome: ServerControl = {
      type: "welcome",
      you: peer,
      peers: [...this.clients.values()].map((c) => c.peer),
      seq: this.seq,
      boardTime: this.now() - this.created,
      expiresAt: this.expiresAt(),
      clearSeq: this.clearSeq,
    };
    conn.send(JSON.stringify(welcome));
    // History the browser doesn't have yet. If `since` is ahead of us (the
    // server restarted), send everything.
    const from = since > this.seq ? 0 : since;
    for (const entry of this.log) if (entry.seq > from) conn.send(entry.data);
    this.broadcast(JSON.stringify({ type: "join", peer } satisfies ServerControl));
    this.clients.set(peer.id, client);
    this.lastPresence = this.now();
    return peer;
  }

  leave(id: number): void {
    if (!this.clients.delete(id)) return;
    this.lastPresence = this.now();
    this.broadcast(JSON.stringify({ type: "leave", id } satisfies ServerControl));
  }

  /** A text frame from painter `id`. Returns false if the painter should be dropped. */
  receiveText(id: number, text: string): boolean {
    const client = this.clients.get(id);
    if (!client) return false;
    let msg: { type?: unknown; name?: unknown; secret?: unknown };
    try {
      msg = JSON.parse(text);
    } catch {
      return false;
    }
    if (typeof msg !== "object" || msg === null) return false;
    switch (msg.type) {
      case "rename":
        return this.rename(client, msg.name);
      case "host":
        return this.claimHost(client, msg.secret);
      case "clear":
        if (client.isHost) this.clear();
        return true;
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
      client.conn.send(JSON.stringify({ type: "host" } satisfies ServerControl));
    }
    return true;
  }

  /** Host only: wipe the sheet for everyone. Late and reconnecting painters catch up via clearSeq. */
  private clear(): void {
    const t = this.now();
    if (t - this.lastClear < LIMITS.clearEveryMs) return;
    this.lastClear = t;
    this.clearSeq = this.seq;
    this.log = [];
    this.logBytes = 0;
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
        if (this.logBytes >= LIMITS.logBytes) return true; // sheet is full: ignore quietly
        if (chunk.points.length && !client.points.take(chunk.points.length)) return true; // too fast: drop
        const t = this.now();
        this.seq++;
        const stamped = encodeStamped(chunk, this.seq, id, t - this.created);
        this.log.push({ seq: this.seq, data: stamped });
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
        if (client.cursors.take(1)) this.broadcast(encodeCursorStamped(id, c.x, c.y), id);
        return true;
      }
      default:
        return false;
    }
  }

  /** Remind everyone when the sheet dries up (it moves later with every stroke). */
  announceExpiry(): void {
    this.broadcast(JSON.stringify({ type: "expires", expiresAt: this.expiresAt() } satisfies ServerControl));
  }

  /** Tell everyone the sheet has dried and disconnect them. */
  dry(): void {
    const msg = JSON.stringify({ type: "dried" } satisfies ServerControl);
    for (const c of this.clients.values()) {
      c.conn.send(msg);
      c.conn.close(CLOSE.dried, "dried");
    }
    this.clients.clear();
    this.log = [];
    this.logBytes = 0;
  }

  private broadcast(data: Uint8Array | string, except?: number): void {
    for (const [id, c] of this.clients) if (id !== except) c.conn.send(data);
  }
}
