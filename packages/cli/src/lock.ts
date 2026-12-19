/**
 * Cross-process vault lock: <vault>/.atpsync/lock created atomically (temp+link
 * with O_EXCL fallback). The holder refreshes its own inode's mtime via an open
 * FileHandle every heartbeatMs so a broken lock can never accidentally refresh
 * a foreign lock. A lock held on this host is stale when its pid is dead,
 * belongs to another user, was created before a reboot, or had its pid reused.
 * A lock from another host, or one whose holder is unreadable, is stale once
 * its mtime is older than staleMs.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { promises as fs, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { AtpsyncError } from './errors';
import { lockPath } from './paths';
import {
  BOOT_TOLERANCE_MS,
  currentBootTime,
  isSameUserAlive,
  readProcStartTime,
} from './pidfile';

const BREAK_GATE_TTL_MS = 10_000;

export interface VaultLock {
  release(): Promise<void>;
}

export interface LockOptions {
  /** acquireLock only: how long to wait (default 60 s). */
  timeoutMs?: number;
  /** acquireLock only: retry interval (default 250 ms). */
  pollMs?: number;
  heartbeatMs?: number;
  staleMs?: number;
}

interface Holder {
  pid: number;
  host: string;
  startedAt: string;
  bootTime?: number;
  procStartTime?: string;
  token?: string;
}

async function readHolder(file: string): Promise<Holder | null> {
  try {
    const h = JSON.parse(await fs.readFile(file, 'utf8')) as Holder;
    return typeof h.pid === 'number' && typeof h.host === 'string' ? h : null;
  } catch {
    return null;
  }
}

export interface FileId {
  ino: number;
  dev: number;
  /** Inode numbers get reused right after an unlink, so creation time disambiguates. */
  birthtimeMs: number;
}

/** The identity of the lock file if it is stale, else null (also null if it vanished). */
export async function isStale(
  file: string,
  staleMs: number,
): Promise<FileId | null> {
  let st: Stats;
  try {
    st = await fs.stat(file);
  } catch {
    return null; // vanished: the next create attempt decides
  }
  const id = { ino: st.ino, dev: st.dev, birthtimeMs: st.birthtimeMs };
  const age = Date.now() - st.mtimeMs;
  const holder = await readHolder(file);
  if (holder && holder.host === os.hostname()) {
    if (!isSameUserAlive(holder.pid)) return id;
    if (holder.procStartTime !== undefined) {
      const curStart = await readProcStartTime(holder.pid);
      if (curStart !== undefined) {
        return curStart === holder.procStartTime ? null : id;
      }
    }
    if (
      holder.bootTime !== undefined &&
      Math.abs(holder.bootTime - currentBootTime()) > BOOT_TOLERANCE_MS
    ) {
      return id;
    }
    return null;
  }
  if (age > staleMs) return id;
  // Unreadable: possibly mid-write by its creator; only stale once it is a few seconds old.
  if (!holder) return age > 5_000 ? id : null;
  return null;
}

/**
 * Atomically create `file` with full JSON contents via temp+hardlink (with O_EXCL
 * fallback on non-hardlink filesystems) and return an open FileHandle to our own inode.
 */
async function createLockFileAtomic(file: string, body: string): Promise<FileHandle | null> {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  await fs.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  let fh: FileHandle | null = null;
  try {
    fh = await fs.open(tmp, 'r');
    try {
      await fs.link(tmp, file);
      return fh;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      await fh.close().catch(() => {});
      fh = null;
      if (code === 'EEXIST') return null;
      // Filesystems without hard links (e.g. exFAT, some FUSE mounts): fall back to O_EXCL write.
      try {
        await fs.writeFile(file, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      } catch (err2) {
        if ((err2 as NodeJS.ErrnoException).code === 'EEXIST') return null;
        throw err2;
      }
      return await fs.open(file, 'r');
    }
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    throw err;
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

async function tryCreate(
  file: string,
  heartbeatMs: number,
): Promise<VaultLock | null> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const procStartTime = await readProcStartTime(process.pid);
  const me: Holder = {
    pid: process.pid,
    host: os.hostname(),
    startedAt: new Date().toISOString(),
    bootTime: currentBootTime(),
    ...(procStartTime !== undefined ? { procStartTime } : {}),
    token: randomUUID(),
  };
  const fh = await createLockFileAtomic(file, JSON.stringify(me));
  if (!fh) return null;

  let released = false;
  const heartbeat = setInterval(() => {
    if (released) return;
    const now = new Date();
    // Refresh via open fd (futimes): never refreshes a foreign lock if ours was broken.
    void fh.utimes(now, now).catch(() => {});
  }, heartbeatMs);
  heartbeat.unref();

  return {
    async release() {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      try {
        const cur = await readHolder(file);
        if (
          cur &&
          cur.token === me.token &&
          cur.pid === me.pid &&
          cur.host === me.host &&
          cur.startedAt === me.startedAt
        ) {
          await fs.rm(file, { force: true });
        }
      } finally {
        await fh.close().catch(() => {});
      }
    },
  };
}

export async function tryAcquireLock(
  vaultDir: string,
  opts: LockOptions = {},
): Promise<VaultLock | null> {
  const file = lockPath(vaultDir);
  const heartbeatMs = opts.heartbeatMs ?? 30_000;
  const lock = await tryCreate(file, heartbeatMs);
  if (lock) return lock;
  const judged = await isStale(file, opts.staleMs ?? 2 * 60_000);
  if (judged) {
    if (!(await breakStale(file, judged))) return null;
    return tryCreate(file, heartbeatMs);
  }
  return null;
}

/** Acquire a short-lived O_EXCL gate file to serialize stale-lock breaking. */
async function acquireBreakGate(gate: string): Promise<boolean> {
  const payload = JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fs.writeFile(gate, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        const st = await fs.stat(gate);
        if (Date.now() - st.mtimeMs > BREAK_GATE_TTL_MS) {
          await fs.rm(gate, { force: true });
          continue;
        }
      } catch {
        continue; // vanished between EEXIST and stat
      }
      return false;
    }
  }
  return false;
}

/**
 * Break the lock file identified by `judged` (inode + birthtime) without racing
 * other breakers or a third contender: serialize breaking behind a short-lived
 * `lock.break` O_EXCL gate, verify the current lock still matches `judged` before
 * moving it, rename aside, re-verify inode, and unlink. Returns true if the path
 * is free to create.
 */
export async function breakStale(
  file: string,
  judged: FileId,
): Promise<boolean> {
  const gate = `${file}.break`;
  if (!(await acquireBreakGate(gate))) return false;
  try {
    let cur: Stats;
    try {
      cur = await fs.stat(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw err;
    }
    if (
      cur.ino !== judged.ino ||
      cur.dev !== judged.dev ||
      cur.birthtimeMs !== judged.birthtimeMs
    ) {
      return false; // lock was already replaced; never move a live lock aside
    }

    const aside = `${file}.stale-${process.pid}-${randomBytes(6).toString('hex')}`;
    try {
      await fs.rename(file, aside);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw err;
    }
    const moved = await fs.stat(aside);
    if (
      moved.ino !== judged.ino ||
      moved.dev !== judged.dev ||
      moved.birthtimeMs !== judged.birthtimeMs
    ) {
      await restore(aside, file);
      return false;
    }
    await fs.rm(aside, { force: true });
    return true;
  } finally {
    await fs.rm(gate, { force: true });
  }
}

/**
 * Put a lock we moved by mistake back at `file` without clobbering a newer one.
 * Hard link first (EEXIST if the path was re-taken). Filesystems without hard
 * links (exFAT, some FUSE mounts) get a rename, but only while the path is free.
 */
async function restore(aside: string, file: string): Promise<void> {
  try {
    await fs.link(aside, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      const free = await fs.stat(file).then(
        () => false,
        (e: NodeJS.ErrnoException) => e.code === 'ENOENT',
      );
      if (free) {
        try {
          await fs.rename(aside, file);
          return;
        } catch {
          // fall through: drop the moved copy
        }
      }
    }
  }
  await fs.rm(aside, { force: true });
}

export async function acquireLock(
  vaultDir: string,
  opts: LockOptions = {},
): Promise<VaultLock> {
  const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
  for (;;) {
    const lock = await tryAcquireLock(vaultDir, opts);
    if (lock) return lock;
    if (Date.now() >= deadline) {
      throw new AtpsyncError(
        'LOCK_TIMEOUT',
        'Timed out waiting for another atpsync process to finish syncing this vault.',
      );
    }
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 250));
  }
}
