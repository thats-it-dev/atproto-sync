/**
 * Real-time remote-change hints from our own PDS's com.atproto.sync.subscribeRepos.
 * We only inspect frame headers and commit op paths: an event means "sync now",
 * and the engine re-reads records over XRPC, so nothing here is trusted and
 * signatures are not verified. No cursor is persisted; the caller does a full
 * sync on every reconnect to cover gaps.
 */
import { decodeFirst } from 'cborg';
import WebSocket, { type RawData } from 'ws';

const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const DEFAULT_PING_INTERVAL_MS = 45_000;
const DEFAULT_PONG_TIMEOUT_MS = 10_000;

export interface Frame {
  header: { op: number; t?: string };
  body: Record<string, unknown>;
}

// CIDs are CBOR tag 42; accept them as opaque values.
const TAGS: ((decode: () => unknown) => unknown)[] = [];
TAGS[42] = (decode) => decode();

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function decodeHeader(bytes: Uint8Array): { header: Frame['header']; rest: Uint8Array } | null {
  try {
    const [header, rest] = decodeFirst(bytes, { tags: TAGS as never });
    if (!isObject(header) || typeof header.op !== 'number') return null;
    return { header: header as Frame['header'], rest };
  } catch {
    return null;
  }
}

export function decodeFrame(bytes: Uint8Array): Frame | null {
  try {
    const [header, rest] = decodeFirst(bytes, { tags: TAGS as never });
    const [body] = decodeFirst(rest, { tags: TAGS as never });
    if (!isObject(header) || typeof header.op !== 'number' || !isObject(body)) return null;
    return { header: header as Frame['header'], body };
  } catch {
    return null;
  }
}

/**
 * Returns the list of `app.notesky.*` op paths for a relevant commit (empty array
 * for `tooBig` / `#sync` where individual op paths aren't listed), or `null` if
 * the frame is not relevant to `did`.
 */
export function relevantOpPaths(frame: Frame, did: string): string[] | null {
  if (frame.header.op !== 1) return null;
  if (frame.header.t === '#sync') {
    return frame.body.did === did ? [] : null;
  }
  if (frame.header.t !== '#commit') return null;
  if (frame.body.repo !== did) return null;
  if (frame.body.tooBig === true) return [];
  if (!Array.isArray(frame.body.ops)) return null;
  const paths: string[] = [];
  for (const op of frame.body.ops) {
    if (isObject(op) && typeof op.path === 'string' && op.path.startsWith('app.notesky.')) {
      paths.push(op.path);
    }
  }
  return paths.length > 0 ? paths : null;
}

export function isRelevantCommit(frame: Frame, did: string): boolean {
  return relevantOpPaths(frame, did) !== null;
}

export function subscribeReposUrl(pdsUrl: string): string {
  const u = new URL('/xrpc/com.atproto.sync.subscribeRepos', pdsUrl);
  u.protocol = u.protocol === 'http:' ? 'ws:' : 'wss:';
  return u.toString();
}

/** Exponential backoff with jitter: a value in [base/2, base], base = min(max, min·2^attempt). */
export function backoffDelay(attempt: number, minMs: number, maxMs: number, random: () => number = Math.random): number {
  const base = Math.min(maxMs, minMs * 2 ** attempt);
  return Math.round(base / 2 + (random() * base) / 2);
}

export type SubscriptionState = 'subscribed' | 'reconnecting';

export interface SubscriptionTarget {
  pdsUrl: string;
  did: string;
}

export interface SubscriptionOptions {
  resolveTarget(): Promise<SubscriptionTarget>;
  onRelevant(opPaths: string[]): void;
  onState(state: SubscriptionState): void;
  log?(message: string): void;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** A connection must stay open this long before the backoff resets (default 30 s). */
  stableMs?: number;
  /** Keepalive WebSocket ping interval (default 45 s). */
  pingIntervalMs?: number;
  /** Wait for pong before terminating a dead socket (default 10 s). */
  pongTimeoutMs?: number;
  /** Jitter source for backoffDelay (tests). */
  random?: () => number;
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function sanitizeLogText(v: unknown): string {
  return String(v ?? '').replace(/[\r\n]+/g, ' ').trim();
}

export class RepoSubscription {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private stopped = true;
  /** Bumped by every start/stop so a connect() in flight from an earlier run gives up. */
  private generation = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: SubscriptionOptions) {}

  /** Connect (no-op while already started). */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.generation++;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
      else ws.close();
    }
  }

  private clearTimers(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.stableTimer) clearTimeout(this.stableTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.retryTimer = null;
    this.stableTimer = null;
    this.pingTimer = null;
    this.pongTimer = null;
  }

  private clearSocketTimers(): void {
    if (this.stableTimer) clearTimeout(this.stableTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.stableTimer = null;
    this.pingTimer = null;
    this.pongTimer = null;
  }

  private async connect(): Promise<void> {
    const gen = this.generation;
    const current = () => !this.stopped && this.generation === gen;
    if (!current()) return;
    let target: SubscriptionTarget;
    try {
      target = await this.opts.resolveTarget();
    } catch (err) {
      if (!current()) return;
      this.opts.log?.(`event stream: cannot reach PDS (${(err as Error).message})`);
      this.scheduleReconnect();
      return;
    }
    if (!current()) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(subscribeReposUrl(target.pdsUrl), { maxPayload: MAX_PAYLOAD_BYTES });
    } catch (err) {
      this.opts.log?.(`event stream: cannot open ${target.pdsUrl} (${(err as Error).message})`);
      this.scheduleReconnect();
      return;
    }
    const didBytes = Buffer.from(target.did, 'utf8');
    this.ws = ws;

    ws.on('open', () => {
      if (this.ws !== ws) return;
      // Reset the backoff only once the connection proves stable, so a server
      // that accepts and immediately drops us is not hammered at the minimum delay.
      this.stableTimer = setTimeout(() => {
        this.stableTimer = null;
        if (this.ws === ws) this.attempt = 0;
      }, this.opts.stableMs ?? 30_000);
      this.stableTimer.unref();

      const pingMs = this.opts.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
      const pongMs = this.opts.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
      this.pingTimer = setInterval(() => {
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        if (this.pongTimer) clearTimeout(this.pongTimer);
        this.pongTimer = setTimeout(() => {
          this.pongTimer = null;
          if (this.ws === ws) {
            this.opts.log?.('event stream: pong timed out; reconnecting');
            ws.terminate();
          }
        }, pongMs);
        this.pongTimer.unref();
        try {
          ws.ping();
        } catch {
          ws.terminate();
        }
      }, pingMs);
      this.pingTimer.unref();

      this.opts.onState('subscribed');
    });

    ws.on('pong', () => {
      if (this.ws !== ws) return;
      if (this.pongTimer) {
        clearTimeout(this.pongTimer);
        this.pongTimer = null;
      }
    });

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (this.ws !== ws || !isBinary) return;
      const buf = toBuffer(data);
      const parsedHeader = decodeHeader(buf);
      if (!parsedHeader) return;
      const { header, rest } = parsedHeader;
      if (header.op === -1) {
        let body: Record<string, unknown> = {};
        try {
          const [b] = decodeFirst(rest, { tags: TAGS as never });
          if (isObject(b)) body = b;
        } catch {
          // ignore malformed error body
        }
        const errCode = sanitizeLogText(body.error);
        const errMsg = sanitizeLogText(body.message);
        this.opts.log?.(`event stream error: ${errCode}${errMsg ? ` ${errMsg}` : ''}`.trim());
        ws.close();
        return;
      }
      // Fast-path byte scan: skip decoding 1-2 MB CBOR commit bodies for other accounts on shared PDSes.
      if (!buf.includes(didBytes)) return;
      let body: unknown;
      try {
        [body] = decodeFirst(rest, { tags: TAGS as never });
      } catch {
        return;
      }
      if (!isObject(body)) return;
      const paths = relevantOpPaths({ header, body }, target.did);
      if (paths !== null) this.opts.onRelevant(paths);
    });

    ws.on('error', () => {}); // a close event always follows
    ws.on('close', () => {
      if (this.ws !== ws) return; // stopped, or superseded by a newer socket
      this.ws = null;
      this.clearSocketTimers();
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.opts.onState('reconnecting');
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const delay = backoffDelay(
      this.attempt++,
      this.opts.minBackoffMs ?? 1000,
      this.opts.maxBackoffMs ?? 60_000,
      this.opts.random
    );
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
    this.retryTimer.unref();
  }
}
