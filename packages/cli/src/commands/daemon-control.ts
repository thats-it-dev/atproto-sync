import { spawn } from 'node:child_process';
import { closeSync, openSync, promises as fs } from 'node:fs';
import { boundVaultDir } from '../config';
import { readDaemonState } from '../daemon-state';
import { AtpsyncError } from '../errors';
import { logPath, stateDir } from '../paths';
import { isAlive, readLivePid, readLivePidRecord, removePid, verifyDaemonCmdline } from '../pidfile';
import { requireConfig, type CommandDeps } from './context';
import { tailLog } from './logs';

/** Setup/credential env vars that must never leak into the long-lived daemon's environment. */
const STRIPPED_DAEMON_ENV = [
  'ATPSYNC_PASSPHRASE',
  'ATPSYNC_APP_PASSWORD',
  'ATPSYNC_HANDLE',
  'ATPSYNC_VAULT_RKEY',
  'ATPSYNC_VAULT_NAME',
] as const;

export interface StartDeps {
  /** Node binary used to spawn the daemon. */
  execPath: string;
  /** Path to the CLI entry (the built bundle) the daemon is spawned from. */
  cliPath: string;
  /** How long `start` waits for the daemon to come up (default 3000 ms). */
  waitMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sanitizedDaemonEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of STRIPPED_DAEMON_ENV) delete env[key];
  return env;
}

/** Spawn `atpsync daemon` detached and wait until it has claimed the pidfile and written daemon.json. */
export async function startCommand(
  deps: CommandDeps,
  ctl: StartDeps
): Promise<{ ok: true; pid: number; logPath: string }> {
  const cfg = await requireConfig(deps);
  const vaultDir = boundVaultDir(cfg);
  const live = await readLivePid();
  if (live !== null) throw new AtpsyncError('ALREADY_RUNNING', `atpsync daemon is already running (pid ${live}).`);

  await fs.mkdir(stateDir(), { recursive: true, mode: 0o700 });
  const fd = openSync(logPath(), 'a', 0o600);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(ctl.execPath, [ctl.cliPath, 'daemon'], {
      detached: true,
      stdio: ['ignore', 'ignore', fd],
      env: sanitizedDaemonEnv(),
    });
  } finally {
    closeSync(fd);
  }
  let exitCode: number | null = null;
  child.once('exit', (code) => {
    exitCode = code ?? 1;
  });
  child.unref();

  const deadline = Date.now() + (ctl.waitMs ?? 3000);
  while (Date.now() < deadline && exitCode === null) {
    if ((await readLivePid()) === child.pid && (await readDaemonState(vaultDir))?.pid === child.pid) {
      return { ok: true, pid: child.pid!, logPath: logPath() };
    }
    await sleep(100);
  }
  const timedOut = exitCode === null;
  // If startup timed out, terminate the spawned child so it is not left orphaned.
  if (timedOut && child.pid) {
    try {
      process.kill(child.pid, 'SIGTERM');
      const killDeadline = Date.now() + 1000;
      while (Date.now() < killDeadline && isAlive(child.pid)) await sleep(50);
      if (isAlive(child.pid)) process.kill(child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
    await removePid(child.pid).catch(() => {});
  }
  const why = timedOut ? ' (timed out)' : ` (exited with code ${exitCode})`;
  throw new AtpsyncError('ERROR', `The daemon failed to start${why}. Last log lines:\n${await tailLog(20)}`);
}

/** process.kill that reports "already gone" (ESRCH) as false and refuses other users' processes. */
function signal(pid: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(pid, sig);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') throw new AtpsyncError('ERROR', `pid ${pid} belongs to another user; not stopping it`);
    throw err;
  }
}

/** SIGTERM the daemon, wait up to graceMs (default 10 s), then SIGKILL. */
export async function stopCommand(
  opts: { graceMs?: number } = {}
): Promise<{ ok: true; wasRunning: boolean; pid: number | null; forced: boolean }> {
  const rec = await readLivePidRecord();
  if (rec === null) return { ok: true, wasRunning: false, pid: null, forced: false };
  const { pid } = rec;
  if (!(await verifyDaemonCmdline(pid, rec))) {
    await removePid(pid);
    return { ok: true, wasRunning: false, pid: null, forced: false };
  }
  if (!signal(pid, 'SIGTERM')) {
    // Exited between the pidfile check and the signal.
    await removePid(pid);
    return { ok: true, wasRunning: false, pid: null, forced: false };
  }
  const deadline = Date.now() + (opts.graceMs ?? 10_000);
  while (Date.now() < deadline && isAlive(pid)) await sleep(100);
  let forced = false;
  if (isAlive(pid) && signal(pid, 'SIGKILL')) {
    forced = true;
    for (let i = 0; i < 10 && isAlive(pid); i++) await sleep(100);
  }
  await removePid(pid);
  return { ok: true, wasRunning: true, pid, forced };
}
