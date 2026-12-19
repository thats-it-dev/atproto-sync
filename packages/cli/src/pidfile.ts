/**
 * The daemon pidfile: one daemon per machine, stale entries cleaned up on read.
 * Contents: JSON { pid, bootTime, procStartTime, cmdline, startedAt }.
 * bootTime (epoch ms) and Linux /proc/<pid>/stat start time (field 22, immune
 * to NTP jumps) tell a pid recorded before a reboot or pid reuse apart from an
 * unrelated process. A legacy plain-number pidfile is honoured while that pid
 * is alive and belongs to this user.
 */
import { randomBytes } from 'node:crypto';
import { promises as fs, type Stats } from 'node:fs';
import * as os from 'node:os';
import { AtpsyncError } from './errors';
import { pidPath, stateDir } from './paths';

/** Two boot-time estimates further apart than this mean a reboot happened. */
export const BOOT_TOLERANCE_MS = 120_000;

export interface PidRecord {
  pid: number;
  /** Absent for a legacy plain-number pidfile. */
  bootTime?: number;
  /** Linux /proc/<pid>/stat field 22 (clock ticks since boot), immune to NTP jumps. */
  procStartTime?: string;
  /** Linux /proc/<pid>/cmdline snapshot for pre-kill identity verification. */
  cmdline?: string;
  startedAt?: string;
}

export function currentBootTime(): number {
  return Math.round(Date.now() - os.uptime() * 1000);
}

/**
 * On Linux, read field 22 (process starttime in clock ticks since boot) from
 * /proc/<pid>/stat. Immune to wall-clock / NTP jumps. Undefined elsewhere or if unreadable.
 */
export async function readProcStartTime(pid: number): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined;
  try {
    const raw = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    // Field 2 is (comm), which may contain spaces or ')'; anchor on the last ')'.
    const end = raw.lastIndexOf(')');
    if (end === -1) return undefined;
    const fields = raw.slice(end + 2).trim().split(/\s+/);
    // fields[0] is field 3 (state), so field 22 (starttime) is index 19.
    const startTime = fields[19];
    return startTime && /^\d+$/.test(startTime) ? startTime : undefined;
  } catch {
    return undefined;
  }
}

/** On Linux, read /proc/<pid>/cmdline as a space-joined string, or undefined if unavailable. */
export async function readProcCmdline(pid: number): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined;
  try {
    const buf = await fs.readFile(`/proc/${pid}/cmdline`);
    if (buf.length === 0) return undefined;
    const text = buf.toString('utf8').replace(/\0+/g, ' ').trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

/**
 * True iff `pid` exists and belongs to the current user (can be signalled by us).
 * EPERM means the pid belongs to another user, so it is NOT our process.
 */
export function isSameUserAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Alias for same-user process liveness check (EPERM is treated as not our process). */
export function isAlive(pid: number): boolean {
  return isSameUserAlive(pid);
}

/** Verify /proc/<pid>/cmdline (when present on Linux) before signalling a pid. */
export async function verifyDaemonCmdline(pid: number, rec?: PidRecord | null): Promise<boolean> {
  const cur = await readProcCmdline(pid);
  if (cur === undefined) return true; // non-Linux or unavailable
  if (rec?.cmdline) return cur === rec.cmdline;
  return /(atpsync|daemon|node)/i.test(cur);
}

/** Parse pidfile contents; null when unparseable. */
export function parsePidRecord(raw: string): PidRecord | null {
  const text = raw.trim();
  if (/^\d+$/.test(text)) {
    const pid = Number(text);
    return pid > 0 ? { pid } : null;
  }
  try {
    const r = JSON.parse(text) as PidRecord;
    if (typeof r?.pid !== 'number' || !Number.isInteger(r.pid) || r.pid <= 0) return null;
    return {
      pid: r.pid,
      bootTime: typeof r.bootTime === 'number' ? r.bootTime : undefined,
      procStartTime: typeof r.procStartTime === 'string' ? r.procStartTime : undefined,
      cmdline: typeof r.cmdline === 'string' ? r.cmdline : undefined,
      startedAt: typeof r.startedAt === 'string' ? r.startedAt : undefined,
    };
  } catch {
    return null;
  }
}

async function readRaw(): Promise<string | null> {
  try {
    return await fs.readFile(pidPath(), 'utf8');
  } catch {
    return null;
  }
}

async function isLive(rec: PidRecord | null): Promise<boolean> {
  if (!rec || !isSameUserAlive(rec.pid)) return false;
  if (rec.procStartTime !== undefined) {
    const curStart = await readProcStartTime(rec.pid);
    if (curStart !== undefined) {
      // On Linux, /proc/<pid>/stat starttime (clock ticks since boot) is monotonic and immune to NTP jumps.
      return curStart === rec.procStartTime;
    }
  }
  if (rec.bootTime !== undefined && Math.abs(rec.bootTime - currentBootTime()) > BOOT_TOLERANCE_MS) {
    return false;
  }
  return true;
}

async function restorePidAside(aside: string, file: string): Promise<void> {
  try {
    await fs.link(aside, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      const free = await fs.stat(file).then(
        () => false,
        (e: NodeJS.ErrnoException) => e.code === 'ENOENT'
      );
      if (free) {
        try {
          await fs.rename(aside, file);
          return;
        } catch {
          // drop aside copy
        }
      }
    }
  }
  await fs.rm(aside, { force: true });
}

/**
 * Safely remove a stale pidfile without racing a new daemon claiming it:
 * rename aside (atomic), verify the moved file's inode + contents match what we
 * judged stale, and unlink only if they match (otherwise restore).
 */
async function removeStalePidfile(file: string, judged: Stats, expectedRaw: string): Promise<void> {
  const aside = `${file}.stale-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    await fs.rename(file, aside);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  try {
    const moved = await fs.stat(aside);
    const movedRaw = await fs.readFile(aside, 'utf8');
    if (
      moved.ino !== judged.ino ||
      moved.dev !== judged.dev ||
      moved.birthtimeMs !== judged.birthtimeMs ||
      movedRaw !== expectedRaw
    ) {
      await restorePidAside(aside, file);
      return;
    }
  } catch {
    await restorePidAside(aside, file);
    return;
  }
  await fs.rm(aside, { force: true });
}

/** Read the live daemon's PidRecord, cleaning up stale pidfiles safely. */
export async function readLivePidRecord(): Promise<PidRecord | null> {
  const file = pidPath();
  let st: Stats;
  let raw: string;
  try {
    st = await fs.stat(file);
    raw = await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
  const rec = parsePidRecord(raw);
  if (await isLive(rec)) return rec;
  await removeStalePidfile(file, st, raw);
  return null;
}

/**
 * The running daemon's pid, or null. A stale pidfile (dead pid, recorded
 * before a reboot, reused pid, or unparseable) is removed safely via rename +
 * inode verification so a daemon that just claimed it is left alone.
 */
export async function readLivePid(): Promise<number | null> {
  return (await readLivePidRecord())?.pid ?? null;
}

/** Claim the pidfile for `pid`; throws ALREADY_RUNNING if a live daemon holds it. */
export async function writePidExclusive(pid: number): Promise<void> {
  await fs.mkdir(stateDir(), { recursive: true, mode: 0o700 });
  const [procStartTime, cmdline] = await Promise.all([readProcStartTime(pid), readProcCmdline(pid)]);
  const record: PidRecord = {
    pid,
    bootTime: currentBootTime(),
    ...(procStartTime !== undefined ? { procStartTime } : {}),
    ...(cmdline !== undefined ? { cmdline } : {}),
    startedAt: new Date().toISOString(),
  };
  const body = JSON.stringify(record);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await createExclusive(body);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const live = await readLivePid(); // removes a stale file
      if (live !== null) {
        throw new AtpsyncError('ALREADY_RUNNING', `atpsync daemon is already running (pid ${live}).`);
      }
    }
  }
  throw new AtpsyncError('ERROR', `Could not write ${pidPath()}.`);
}

/**
 * Create the pidfile with its full contents in one step: write a temp file and
 * hard-link it into place (EEXIST if taken), so readers never see it empty.
 * Falls back to an O_EXCL write where hard links are unsupported.
 */
async function createExclusive(body: string): Promise<void> {
  const file = pidPath();
  const tmp = `${file}.${process.pid}-${randomBytes(6).toString('hex')}`;
  await fs.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    await fs.link(tmp, file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw err;
    await fs.writeFile(file, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

/** Remove the pidfile; with `expected`, only if it still names that pid. */
export async function removePid(expected?: number): Promise<void> {
  if (expected !== undefined) {
    const raw = await readRaw();
    if (raw === null || parsePidRecord(raw)?.pid !== expected) return;
  }
  await fs.rm(pidPath(), { force: true });
}
