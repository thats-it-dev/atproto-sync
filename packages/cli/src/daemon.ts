/**
 * The background sync process. Owns one SyncScheduler fed by the fs watcher,
 * the subscribeRepos stream and a poll timer. Each run takes the vault lock
 * without waiting (a held lock means "try again shortly"), syncs, and records
 * the outcome in <vault>/.atpsync/daemon.json for `atpsync status`.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import { isIgnored } from '@atproto-sync/core/sync/ignore';
import type { SyncCursorState } from '@atproto-sync/core/sync/engine';
import { boundVaultDir, isConfigured, type AtpsyncConfig } from './config';
import { DaemonStateWriter } from './daemon-state';
import { AtpsyncError } from './errors';
import { FsVaultAdapter, withInternalIgnores } from './fs-vault';
import { watchVault } from './fs-watch';
import { tryAcquireLock } from './lock';
import type { Logger } from './logger';
import { removePid, writePidExclusive } from './pidfile';
import { SyncScheduler, type SchedulerOptions, type Trigger } from './scheduler';
import {
  isAuthError,
  isAuthFailure,
  runSync,
  sha256,
  type Connect,
  type Connection,
  type SyncSummary,
} from './session';
import { RepoSubscription, type SubscriptionState } from './subscription';

export interface DaemonDeps {
  loadConfig(): Promise<AtpsyncConfig>;
  connect: Connect;
  clearConnection(): void;
  log: Logger;
  signals?: Pick<NodeJS.EventEmitter, 'once' | 'off'> & { on?: NodeJS.EventEmitter['on'] };
  /** Log + record lastExit + remove pidfile on uncaught errors (CLI only; never in tests). */
  installCrashHandlers?: boolean;
  debounceMs?: SchedulerOptions['debounceMs'];
  /** Safety-net poll while the event stream is connected (default 15 min). */
  subscribedPollMs?: number;
  subscriptionBackoffMs?: { min: number; max: number };
  /** Poll interval while not subscribed (default: config syncIntervalMinutes; tests only). */
  pollMs?: number;
  /** Wall-clock jump (sleep/wake) detector: check interval and allowed lag (default 60 s / 30 s). */
  wakeCheckMs?: number;
  wakeThresholdMs?: number;
  /** Clock for the wake detector (tests). */
  now?: () => number;
  /** Retry after a failed sync: first and maximum delay, doubling in between (default 30 s / 5 min). */
  retryBackoffMs?: { min: number; max: number };
}

/** Identifies the credentials a sign-in was attempted with, without keeping the password. */
const credentialFingerprint = (cfg: AtpsyncConfig): string => sha256(`${cfg.identifier}\0${cfg.appPassword}`);

/** What this daemon is bound to; a change means it must be restarted (setup picked another vault or account). */
function bindingOf(cfg: AtpsyncConfig): string {
  let vaultDir = '';
  try {
    vaultDir = boundVaultDir(cfg);
  } catch {
    // unbound: compares unequal to the startup binding
  }
  return JSON.stringify([cfg.identifier, cfg.vaultRkey, vaultDir, cfg.masterKeyB64]);
}

export async function runDaemon(deps: DaemonDeps): Promise<void> {
  const { log } = deps;
  const signals = deps.signals ?? process;
  const cfg0 = await deps.loadConfig();
  if (!isConfigured(cfg0)) {
    throw new AtpsyncError('NOT_CONFIGURED', 'atpsync is not configured. Run `atpsync setup` first.');
  }
  const vaultDir = boundVaultDir(cfg0);
  const binding = bindingOf(cfg0);
  await writePidExclusive(process.pid);

  let stopResolved = false;
  let requestStop: (reason: string) => void = () => {};
  const stopRequested = new Promise<string>((resolve) => {
    requestStop = (reason: string) => {
      if (stopResolved) return;
      stopResolved = true;
      resolve(reason);
    };
  });

  // Register signal handlers immediately after claiming the pidfile so early
  // SIGTERM/SIGINT/SIGHUP during startup are handled cleanly instead of leaving stale state.
  let scheduler: SyncScheduler | null = null;
  let shuttingDown = false;
  const onSignal = (sig: string) => {
    log.info(`received ${sig}, shutting down`);
    requestStop(`stopped at ${new Date().toISOString()}`);
  };
  const onSighup = () => {
    if (shuttingDown) return;
    log.info('received SIGHUP, refreshing connection and syncing');
    deps.clearConnection();
    scheduler?.trigger('startup');
  };
  signals.once('SIGTERM', onSignal);
  signals.once('SIGINT', onSignal);
  if (typeof signals.on === 'function') {
    signals.on('SIGHUP', onSighup);
  } else {
    signals.once('SIGHUP', onSighup);
  }

  let rotate: ReturnType<typeof setInterval> | null = null;
  let wake: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let subscription: RepoSubscription | null = null;
  let unwatch: () => void = () => {};
  let state: DaemonStateWriter | null = null;

  const clearRetry = () => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  };

  const cleanupResources = async () => {
    shuttingDown = true;
    signals.off('SIGTERM', onSignal);
    signals.off('SIGINT', onSignal);
    signals.off('SIGHUP', onSighup);
    if (rotate) clearInterval(rotate);
    if (wake) clearInterval(wake);
    rotate = null;
    wake = null;
    clearRetry();
    subscription?.stop();
    unwatch();
    if (scheduler) await scheduler.stop(); // lets an in-flight sync finish and release the lock
  };

  try {
    state = new DaemonStateWriter(vaultDir, {
      pid: process.pid,
      host: os.hostname(),
      startedAt: new Date().toISOString(),
      connection: cfg0.remote === 'subscribe' ? 'reconnecting' : 'poll',
      lastSyncAt: null,
      lastResult: null,
      lastError: null,
      lastExit: null,
    });
    await state.update({});

    if (deps.installCrashHandlers) {
      const fatal = (err: unknown) => {
        const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
        log.error(`fatal: ${msg}`);
        void state!
          .update({ lastExit: `crashed: ${err instanceof Error ? err.message : String(err)}` })
          .finally(() => removePid(process.pid).finally(() => process.exit(1)));
      };
      process.once('uncaughtException', fatal);
      process.once('unhandledRejection', fatal);
    }

    const slowPollMs = deps.pollMs ?? Math.max(1, cfg0.syncIntervalMinutes) * 60_000;
    const subscribedPollMs = deps.subscribedPollMs ?? 15 * 60_000;

    // --- Sign-in gate: after a rejected sign-in, never log in again with the same
    // credentials (no login storm against the PDS); resume once setup changes them.
    let authFailedFp: string | null = null;
    let subState: SubscriptionState = 'reconnecting';
    let watcherHealthy = true;
    const liveConnection = () => (cfg0.remote === 'subscribe' ? subState : 'poll');
    const effectivePollMs = () =>
      watcherHealthy && cfg0.remote === 'subscribe' && subState === 'subscribed' ? subscribedPollMs : slowPollMs;

    const markAuthFailed = (fp: string, err: unknown) => {
      deps.clearConnection();
      if (authFailedFp === fp) return;
      authFailedFp = fp;
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`sign-in rejected; not retrying until the app password changes (run \`atpsync setup\`): ${msg}`);
      void state!.update({ connection: 'auth-failed', lastResult: 'error', lastError: msg });
    };
    /** True while `cfg` carries the credentials that were rejected. */
    const authBlocked = (cfg: AtpsyncConfig): boolean => {
      if (authFailedFp === null) return false;
      if (credentialFingerprint(cfg) === authFailedFp) return true;
      authFailedFp = null;
      log.info('app password changed; signing in again');
      void state!.update({ connection: liveConnection(), lastError: null });
      return false;
    };
    // Concurrent sign-ins with the same credentials (startup run + event stream) share one login.
    let pendingLogin: { fp: string; p: Promise<Connection> } | null = null;
    const gatedConnect = (cfg: AtpsyncConfig): Promise<Connection> => {
      if (authBlocked(cfg)) {
        return Promise.reject(new AtpsyncError('AUTH', 'sign-in was rejected; waiting for `atpsync setup`'));
      }
      const fp = credentialFingerprint(cfg);
      if (pendingLogin?.fp === fp) return pendingLogin.p;
      const p = deps.connect(cfg).catch((err: unknown) => {
        if (isAuthError(err)) markAuthFailed(fp, err);
        throw err;
      });
      const entry = { fp, p };
      pendingLogin = entry;
      const clear = () => {
        if (pendingLogin === entry) pendingLogin = null;
      };
      p.then(clear, clear);
      return p;
    };

    // --- Retry after a failed sync (offline, PDS error), backing off; reset on success.
    const retryMin = deps.retryBackoffMs?.min ?? 30_000;
    const retryMax = deps.retryBackoffMs?.max ?? 5 * 60_000;
    let retryDelay = retryMin;
    const scheduleRetry = () => {
      if (shuttingDown) return;
      clearRetry();
      log.info(`retrying in ${Math.round(retryDelay / 1000)} s`);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        scheduler?.trigger('poll');
      }, retryDelay);
      retryTimer.unref();
      retryDelay = Math.min(retryDelay * 2, retryMax);
    };

    // Reuse one FsVaultAdapter & cursorState across daemon syncs so note/attachment
    // caches and the repo-rev fast path stay warm across idle polls.
    let currentIgnorePatterns = cfg0.ignorePatterns;
    const vault = new FsVaultAdapter(
      vaultDir,
      () => currentIgnorePatterns,
      path.join(vaultDir, '.atpsync', 'inodes.json')
    );
    const cursorState: SyncCursorState = { lastRev: null, lastEntryCount: -1 };

    // Suppress subscribeRepos echoes of our own recent pushes (TTL 15 s, consumed on match).
    const OWN_REMOTE_ECHO_TTL_MS = 15_000;
    const recentOwnRemoteOps = new Map<string, number>();
    const recordOwnRemoteOps = (paths: string[]) => {
      const expiresAt = Date.now() + OWN_REMOTE_ECHO_TTL_MS;
      for (const p of paths) recentOwnRemoteOps.set(p, expiresAt);
    };
    const isOwnRemoteEcho = (opPaths: string[]): boolean => {
      if (opPaths.length === 0) return false;
      const nowMs = Date.now();
      for (const [k, exp] of recentOwnRemoteOps) {
        if (nowMs > exp) recentOwnRemoteOps.delete(k);
      }
      if (!opPaths.every((p) => recentOwnRemoteOps.has(p))) return false;
      for (const p of opPaths) recentOwnRemoteOps.delete(p);
      return true;
    };

    const run = async (reason: Trigger): Promise<'ok' | 'busy'> => {
      let cfg: AtpsyncConfig;
      try {
        cfg = await deps.loadConfig();
      } catch (err) {
        await recordFailure(reason, err);
        return 'ok';
      }
      if (bindingOf(cfg) !== binding) {
        log.info('config changed (account, vault or folder); stopping. Run `atpsync start` to start again.');
        requestStop('config changed; run `atpsync start`');
        return 'ok';
      }
      if (authBlocked(cfg)) return 'ok'; // logged once by markAuthFailed
      currentIgnorePatterns = cfg.ignorePatterns;
      const lock = await tryAcquireLock(vaultDir);
      if (!lock) {
        log.info(`sync (${reason}) deferred: vault locked by another atpsync process`);
        return 'busy';
      }
      try {
        let s: SyncSummary;
        try {
          const { pds } = await gatedConnect(cfg);
          s = await runSync(cfg, { pds, vaultDir, vault, cursorState });
        } catch (err) {
          if (authFailedFp === null && isAuthFailure(err)) {
            // A 401/ExpiredToken/InvalidToken from a PDS call (not the sign-in itself):
            // drop the cached session and retry once immediately with a fresh login.
            deps.clearConnection();
            const { pds } = await gatedConnect(cfg);
            s = await runSync(cfg, { pds, vaultDir, vault, cursorState });
          } else {
            throw err;
          }
        }
        if (s.pushedPaths.length > 0) recordOwnRemoteOps(s.pushedPaths);
        log.info(`sync (${reason}): ${s.opsExecuted} operation(s)`);
        for (const w of s.warnings) log.warn(w);
        await state!.update({ lastSyncAt: s.lastSyncAt, lastResult: 'ok', lastError: null });
        clearRetry();
        retryDelay = retryMin;
      } catch (err) {
        if (authFailedFp === null) {
          if (isAuthFailure(err)) deps.clearConnection();
          await recordFailure(reason, err);
        }
      } finally {
        await lock.release();
      }
      return 'ok';
    };

    /** A non-auth failure: record it and schedule a retry. */
    async function recordFailure(reason: Trigger, err: unknown): Promise<void> {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`sync (${reason}) failed: ${msg}`);
      await state!.update({ lastResult: 'error', lastError: msg });
      scheduleRetry();
    }

    scheduler = new SyncScheduler(run, {
      debounceMs: { fs: 5_000, ...deps.debounceMs },
      onError: (err) => log.error(`scheduler: ${(err as Error).message}`),
    });

    unwatch = watchVault(
      vaultDir,
      (rel) => vault.isOwnChange(rel) || isIgnored(rel, withInternalIgnores(currentIgnorePatterns)),
      () => scheduler?.trigger('fs'),
      (m) => log.warn(m),
      (healthy) => {
        watcherHealthy = healthy;
        scheduler?.setPollInterval(effectivePollMs());
      }
    );

    let hasSubscribedOnce = false;
    if (cfg0.remote === 'subscribe') {
      subscription = new RepoSubscription({
        resolveTarget: async () => {
          const c = await gatedConnect(await deps.loadConfig());
          return { pdsUrl: c.pdsUrl, did: c.did };
        },
        onRelevant: (opPaths) => {
          if (isOwnRemoteEcho(opPaths)) return;
          scheduler?.trigger('remote');
        },
        onState: (s) => {
          subState = s;
          if (authFailedFp === null) void state!.update({ connection: s });
          scheduler?.setPollInterval(effectivePollMs());
          if (s === 'subscribed') {
            log.info('subscribed to PDS event stream');
            if (hasSubscribedOnce) {
              // Cover anything missed while disconnected (skip redundant double-sync on initial startup).
              scheduler?.trigger('startup');
            } else {
              hasSubscribedOnce = true;
            }
          }
        },
        // While sign-in is blocked every reconnect attempt fails the same way; markAuthFailed logged it once.
        log: (m) => {
          if (authFailedFp === null) log.warn(m);
        },
        minBackoffMs: deps.subscriptionBackoffMs?.min,
        maxBackoffMs: deps.subscriptionBackoffMs?.max,
      });
      subscription.start();
    }

    scheduler.setPollInterval(effectivePollMs());
    if (!stopResolved) scheduler.trigger('startup');
    rotate = setInterval(() => log.rotateIfNeeded?.(), 60 * 60_000);
    rotate.unref();

    // After sleep/suspend, timers fire late and the event-stream socket and
    // access token are usually stale: clear cached connection, reconnect, and sync.
    const now = deps.now ?? Date.now;
    const wakeCheckMs = deps.wakeCheckMs ?? 60_000;
    const wakeThresholdMs = deps.wakeThresholdMs ?? 30_000;
    let lastTick = now();
    wake = setInterval(() => {
      const t = now();
      const lag = t - lastTick - wakeCheckMs;
      lastTick = t;
      if (lag <= wakeThresholdMs) return;
      log.info(`wake detected (clock jumped ${Math.round(lag / 1000)} s); reconnecting and syncing`);
      deps.clearConnection();
      if (subscription) {
        subscription.stop();
        subscription.start();
      }
      scheduler?.trigger('startup');
    }, wakeCheckMs);
    wake.unref();
    log.info(`daemon started (pid ${process.pid}) for ${vaultDir}`);

    const exitReason = await stopRequested;
    await cleanupResources();
    await state.update({ lastExit: exitReason });
    await removePid(process.pid);
    log.info('daemon stopped');
  } catch (err) {
    await cleanupResources().catch(() => {});
    if (state) {
      await state.update({ lastExit: `failed: ${err instanceof Error ? err.message : String(err)}` }).catch(() => {});
    }
    await removePid(process.pid).catch(() => {});
    throw err;
  }
}
