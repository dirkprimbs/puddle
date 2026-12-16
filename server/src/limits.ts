// Every limit the server enforces, in one place. Timers can be shortened through
// the environment for testing expiry.

const env = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export const LIMITS = {
  /** painters on one board */
  clientsPerBoard: env("PUDDLE_CLIENTS_PER_BOARD", 50),
  /** projector views on one board, on top of the painters */
  watchersPerBoard: env("PUDDLE_WATCHERS_PER_BOARD", 4),
  /** browsers the host may remove from one board */
  removedPerBoard: 500,
  /** a pause ends once no host has been connected for this long */
  pauseWithoutHostMs: env("PUDDLE_PAUSE_WITHOUT_HOST_MS", 2 * 60 * 1000),
  /** open connections from one IP address (a meetup may share one Wi-Fi) */
  connectionsPerIp: env("PUDDLE_CONNECTIONS_PER_IP", 60),
  /** boards in memory at once */
  boards: env("PUDDLE_MAX_BOARDS", 300),
  /** new boards one IP may create per hour */
  boardsPerIpPerHour: env("PUDDLE_BOARDS_PER_IP_HOUR", 30),
  /** biggest WebSocket frame accepted */
  maxFrameBytes: 4096,
  /** stroke points per second per painter (sustained), and the burst allowance */
  pointsPerSecond: 400,
  pointsBurst: 800,
  /** frames of any kind per second per connection (a browser sends about 40), and the burst allowance */
  framesPerSecond: 200,
  framesBurst: 2500,
  /** a connection that holds this much unsent data and takes none of it for `stallChecks` checks is cut */
  stallBytes: env("PUDDLE_STALL_BYTES", 256 * 1024),
  stallChecks: 3,
  stallCheckEveryMs: env("PUDDLE_STALL_CHECK_MS", 5000),
  /** no newcomers while this much unsent data waits across all connections */
  bufferedTotalBytes: env("PUDDLE_BUFFERED_TOTAL_BYTES", 128 * 1024 * 1024),
  /** cursor updates per second per painter */
  cursorsPerSecond: 20,
  /** name changes per minute per painter */
  renamesPerMinute: 6,
  /** host-secret attempts per minute per painter (no guessing) */
  hostTriesPerMinute: 5,
  /** least time between two snapshot uploads from the keeper */
  snapshotEverySeconds: 10,
  /** snapshot pictures kept in memory across all boards */
  snapshotTotalBytes: env("PUDDLE_SNAPSHOT_TOTAL_BYTES", 160 * 1024 * 1024),
  /** least time between two of the same host action (dry, prompt) */
  hostActionEveryMs: 2500,
  /** a prompt is shown to newcomers for this long after the host gave it */
  promptShownMs: 10 * 60 * 1000,
  /** paper or colour picks per second by the host */
  looksPerSecond: 4,
  /** waves per second per painter */
  wavesPerSecond: 2,
  /** least time between two clears */
  clearEveryMs: 3000,
  /** stroke history kept per board before it stops accepting strokes */
  logBytes: env("PUDDLE_LOG_BYTES", 16 * 1024 * 1024),
  /** a board dries up after this long without a stroke… */
  idleMs: env("PUDDLE_IDLE_MS", 2 * 60 * 60 * 1000),
  /** …or this long after it was created, whichever comes first */
  maxAgeMs: env("PUDDLE_MAX_AGE_MS", 24 * 60 * 60 * 1000),
  /** a board nobody has painted on is dropped once empty for this long */
  untouchedMs: env("PUDDLE_UNTOUCHED_MS", 10 * 60 * 1000),
  sweepEveryMs: env("PUDDLE_SWEEP_MS", 60 * 1000),
};

/** Classic token bucket: `take(n)` succeeds while tokens last, refilling at `rate` per second. */
export class TokenBucket {
  private tokens: number;
  private last: number;
  private rate: number;
  private capacity: number;
  private now: () => number;

  constructor(rate: number, capacity: number, now: () => number = Date.now) {
    this.rate = rate;
    this.capacity = capacity;
    this.now = now;
    this.tokens = capacity;
    this.last = now();
  }

  take(n: number): boolean {
    const t = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((t - this.last) / 1000) * this.rate);
    this.last = t;
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }
}

/** Counts events per key in a sliding hour, for board-creation limits. */
export class HourlyCounter {
  private hits = new Map<string, number[]>();
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  count(key: string): number {
    const cutoff = this.now() - 3_600_000;
    const list = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list.length;
  }

  add(key: string): void {
    this.count(key);
    const list = this.hits.get(key) ?? [];
    list.push(this.now());
    this.hits.set(key, list);
  }
}

/**
 * The caller's address. Cloud Run appends the address it saw to whatever
 * X-Forwarded-For the caller sent, so only the last entry can be trusted;
 * the ones before it are the caller's own claim.
 */
export function clientIp(forwarded: string | string[] | undefined, remote: string | undefined): string {
  const all = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? "")).split(",");
  return all[all.length - 1].trim() || remote || "unknown";
}

/**
 * Spots connections that stopped taking data: `stalled(key, buffered)` is asked
 * at every check and says true once the unsent data has stayed above the limit,
 * without shrinking, for `checks` checks in a row.
 */
export class StallWatch<K extends object> {
  private seen = new WeakMap<K, { buffered: number; strikes: number }>();
  private limit: number;
  private checks: number;

  constructor(limit: number, checks: number) {
    this.limit = limit;
    this.checks = checks;
  }

  stalled(key: K, buffered: number): boolean {
    const was = this.seen.get(key);
    const strikes = buffered > this.limit && was && buffered >= was.buffered ? was.strikes + 1 : 0;
    this.seen.set(key, { buffered, strikes });
    return strikes >= this.checks;
  }
}
