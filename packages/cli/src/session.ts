/**
 * Session wiring: build the PDS client and the SyncEngine from a config, and
 * run one sync pass. No Obsidian, no UI. Reuses the plugin's pure core.
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { RealPdsClient, login } from '@atproto-sync/core/atproto/pds-client';
import type { PdsClient } from '@atproto-sync/core/sync/pds';
import {
  getPublicSlug,
  isPublicNote,
  removePublicFlag,
  setPublicFlag,
  validateSlug,
} from '@atproto-sync/core/publish/frontmatter';
import { fromB64 } from '@atproto-sync/core/crypto/box';
import {
  NOTE_COLLECTION,
  ATTACHMENT_COLLECTION,
  VAULT_COLLECTION,
} from '@atproto-sync/core/lexicon/build';
import type { VaultRecord } from '@atproto-sync/core/lexicon/types';
import { SyncEngine, type SyncCursorState, type VaultAdapter } from '@atproto-sync/core/sync/engine';
import { isIgnored } from '@atproto-sync/core/sync/ignore';
import { validateVaultPath } from '@atproto-sync/core/sync/path-safety';
import { assertSafeRealPath, FsVaultAdapter, isMarkdownPath, withInternalIgnores } from './fs-vault';
import { FsIndexStore } from './fs-store';
import { resolvePdsUrl } from './resolve-pds';
import { AtpsyncError } from './errors';
import { boundVaultDir, isConfigured, loadConfig, saveConfig, type AtpsyncConfig } from './config';

export interface Connection {
  pds: PdsClient;
  did: string;
  pdsUrl: string;
}
export type Connect = (cfg: AtpsyncConfig) => Promise<Connection>;

export interface ConnectDeps {
  login?: typeof login;
  resolvePdsUrl?: typeof resolvePdsUrl;
}

let connCache: { key: string; conn: Connection } | null = null;
const vaultAdapterCache = new Map<string, { adapter: FsVaultAdapter; ignorePatterns: string[] }>();

function getOrCreateVaultAdapter(vaultDir: string, ignorePatterns: string[]): FsVaultAdapter {
  const key = path.resolve(vaultDir);
  let entry = vaultAdapterCache.get(key);
  if (entry) {
    entry.ignorePatterns = ignorePatterns;
    return entry.adapter;
  }
  const ref = { ignorePatterns };
  const adapter = new FsVaultAdapter(
    vaultDir,
    () => ref.ignorePatterns,
    path.join(vaultDir, '.atpsync', 'inodes.json')
  );
  entry = {
    adapter,
    get ignorePatterns() {
      return ref.ignorePatterns;
    },
    set ignorePatterns(v: string[]) {
      ref.ignorePatterns = v;
    },
  };
  vaultAdapterCache.set(key, entry);
  return adapter;
}

/** Drop the cached session (after logout, setup, or an auth failure). */
export function clearConnectionCache(): void {
  connCache = null;
}

/** Best-effort server-side session revocation for the cached connection, then clear cache. */
export async function revokeCachedSession(): Promise<void> {
  const cached = connCache?.conn.pds;
  connCache = null;
  if (cached && typeof (cached as Partial<RealPdsClient>).deleteSession === 'function') {
    await (cached as RealPdsClient).deleteSession().catch(() => {});
  }
}

export function isAuthFailure(err: unknown): boolean {
  const e = err as { status?: unknown; error?: unknown } | null;
  return (
    Number(e?.status) === 401 ||
    e?.error === 'AuthenticationRequired' ||
    e?.error === 'ExpiredToken' ||
    e?.error === 'InvalidToken'
  );
}

/** A raw PDS auth failure, or a sign-in already mapped to AtpsyncError('AUTH'). */
export function isAuthError(err: unknown): boolean {
  return isAuthFailure(err) || (err instanceof AtpsyncError && err.code === 'AUTH');
}

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/**
 * Run `fn`; if a PDS call fails with an auth failure (401 / expired token),
 * drop the cached session and try once more with a fresh login. A long-lived
 * process such as the MCP server may hold a dead session. A fresh login that
 * fails (AtpsyncError 'AUTH') is definitive and not retried; a rotated app
 * password changes the cache key, so it never reuses the old session.
 */
export async function withAuthRetry<T>(fn: (attempt: number) => Promise<T>): Promise<T> {
  try {
    return await fn(0);
  } catch (err) {
    if (!isAuthFailure(err)) throw err;
    clearConnectionCache();
    return fn(1);
  }
}

/** App-password login (cached per identifier + PDS override + app password). */
export async function connect(cfg: AtpsyncConfig, deps: ConnectDeps = {}): Promise<Connection> {
  const key = `${cfg.identifier}|${cfg.pdsUrlOverride || ''}|${sha256(cfg.appPassword)}`;
  if (connCache && connCache.key === key) return connCache.conn;
  const pdsUrl = cfg.pdsUrlOverride || (await (deps.resolvePdsUrl ?? resolvePdsUrl)(cfg.identifier)).pdsUrl;
  let client: RealPdsClient;
  try {
    client = await (deps.login ?? login)({ identifier: cfg.identifier, password: cfg.appPassword, pdsUrl });
  } catch (err) {
    if (isAuthFailure(err)) {
      throw new AtpsyncError(
        'AUTH',
        `Sign-in failed for ${cfg.identifier} (${(err as Error).message}). Check the app password or run \`atpsync setup\`.`
      );
    }
    throw err;
  }
  const conn: Connection = { pds: client, did: client.did, pdsUrl };
  connCache = { key, conn };
  return conn;
}

export interface SyncSummary {
  ok: boolean;
  /** Total number of reconcile operations executed across all passes. */
  opsExecuted: number;
  warnings: string[];
  /** Attachment paths skipped because they exceed the PDS blob limit. */
  skippedPaths: string[];
  /** Repo paths (`collection/rkey`) written to the PDS in this sync (for commit-echo suppression). */
  pushedPaths: string[];
  lastSyncAt: string;
  vaultDir: string;
}

export interface SyncHooks {
  onProgress?: (done: number, total: number) => void;
  onWarning?: (message: string) => void;
  /** Override the vault directory (config/env default) for this sync. */
  vaultDir?: string;
  /** Use this client instead of logging in (tests). */
  pds?: PdsClient;
  /** Reuse a VaultAdapter instance across syncs (preserves attachment hashCache). */
  vault?: VaultAdapter;
  /** Optional persistent-in-process repo rev cache (skips idle listRecords). */
  cursorState?: SyncCursorState;
}

/** Run one full sync (notes + attachments, including the CAS-retry pass). */
export async function runSync(
  cfg: AtpsyncConfig,
  hooks: SyncHooks = {}
): Promise<SyncSummary> {
  if (!isConfigured(cfg)) {
    throw new AtpsyncError('NOT_CONFIGURED', 'Not configured yet. Run `atpsync setup` first (handle, app password, passphrase).');
  }
  const vaultDir = boundVaultDir(cfg, hooks.vaultDir);
  const pds = hooks.pds ?? (await connect(cfg)).pds;
  const masterKey = await fromB64(cfg.masterKeyB64);

  const warnings: string[] = [];
  let ops = 0;
  const vault = hooks.vault ?? getOrCreateVaultAdapter(vaultDir, cfg.ignorePatterns);
  const engine = new SyncEngine({
    pds,
    vault,
    index: new FsIndexStore(path.join(vaultDir, '.atpsync', 'index.json')),
    masterKey,
    vaultRkey: cfg.vaultRkey,
    cursorState: hooks.cursorState,
    onProgress: (done, total) => {
      ops++;
      hooks.onProgress?.(done, total);
    },
    onWarning: (m) => {
      warnings.push(m);
      hooks.onWarning?.(m);
    },
  });

  await engine.sync();
  const lastSyncAt = new Date().toISOString();
  // Persist against a fresh read so we don't clobber concurrent config edits
  // and never write onto / resurrect credentials after `atpsync logout`.
  const latest = await loadConfig();
  if (latest.appPassword && latest.masterKeyB64) {
    await saveConfig({ ...latest, lastSyncAt });
  }
  return {
    ok: true,
    opsExecuted: ops,
    warnings,
    skippedPaths: [...engine.lastSkippedPaths],
    pushedPaths: [...engine.lastPushedPaths],
    lastSyncAt,
    vaultDir,
  };
}

export interface ToggleResult {
  changed: boolean;
  message: string;
  summary: SyncSummary | null;
}

export interface FlipResult {
  changed: boolean;
  message: string;
  /** Original file contents before flipping (set when changed === true, for rollback on failed sync). */
  previousContent?: string;
  /** Resolved real path of the note (set when changed === true, for rollback on failed sync). */
  absPath?: string;
}

/** Flip a note's public flag in its frontmatter (no sync). */
export async function flipPublicFlag(
  cfg: AtpsyncConfig,
  relPath: string,
  makePublic: boolean,
  slug?: string,
  vaultDirOverride?: string
): Promise<FlipResult> {
  const vaultDir = boundVaultDir(cfg, vaultDirOverride);
  const normalized = validateVaultPath(relPath);
  if (isIgnored(normalized, withInternalIgnores(cfg.ignorePatterns))) {
    throw new Error(`Unsafe vault path (ignored): ${relPath}`);
  }
  if (!isMarkdownPath(normalized)) {
    throw new Error(`"${relPath}" is not a markdown note; only .md files can be published.`);
  }
  if (makePublic && slug !== undefined && slug !== '') {
    validateSlug(slug);
  }
  const abs = await assertSafeRealPath(vaultDir, normalized);
  let content: string;
  try {
    content = await fs.readFile(abs, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`No vault file at "${relPath}" (vault: ${vaultDir}).`);
    }
    throw err;
  }
  const publicNow = isPublicNote(content);
  const currentSlug = getPublicSlug(content);
  const slugChanging = makePublic && publicNow && Boolean(slug) && slug !== currentSlug;
  if (makePublic === publicNow && !slugChanging) {
    return { changed: false, message: `No change: "${relPath}" is already ${publicNow ? 'public' : 'private'}.` };
  }
  const next = makePublic ? setPublicFlag(content, slug) : removePublicFlag(content);
  await fs.writeFile(abs, next, 'utf8');
  const message = makePublic
    ? `"${relPath}" is now public${slug ? ` at /${slug}` : ''} (plaintext record, embedded attachments cascade to public).`
    : `"${relPath}" is now private again (record re-encrypted, key rotated).`;
  return { changed: true, message, previousContent: content, absPath: abs };
}

/** Flip a note's public flag in its frontmatter, then sync (rolling back on failed sync). */
export async function togglePublic(
  cfg: AtpsyncConfig,
  relPath: string,
  makePublic: boolean,
  slug?: string,
  hooks: SyncHooks = {}
): Promise<ToggleResult> {
  const flip = await flipPublicFlag(cfg, relPath, makePublic, slug, hooks.vaultDir);
  if (!flip.changed) return { changed: flip.changed, message: flip.message, summary: null };
  try {
    return { changed: flip.changed, message: flip.message, summary: await runSync(cfg, hooks) };
  } catch (err) {
    if (flip.previousContent !== undefined && flip.absPath) {
      await fs.writeFile(flip.absPath, flip.previousContent, 'utf8').catch(() => {});
    }
    throw err;
  }
}

export interface VaultStatus {
  identifier: string;
  vaultRkey: string;
  vaultDir: string;
  vaultName: string | null;
  pdsUrl: string | null;
  localNotes: number;
  /** null when the PDS could not be reached (see remoteError). */
  remote: { notes: number; attachments: number } | null;
  remoteError: string | null;
  lastSyncAt: string | null;
}

/** Snapshot of the account/vault state. Local counts always; remote counts when reachable. */
export async function getVaultStatus(cfg: AtpsyncConfig, connectFn: Connect = connect): Promise<VaultStatus> {
  const vaultDir = boundVaultDir(cfg);
  const localNotes = await new FsVaultAdapter(vaultDir, () => cfg.ignorePatterns).countMarkdown();
  const status: VaultStatus = {
    identifier: cfg.identifier,
    vaultRkey: cfg.vaultRkey,
    vaultDir,
    vaultName: null,
    pdsUrl: cfg.pdsUrlOverride || null,
    localNotes,
    remote: null,
    remoteError: null,
    lastSyncAt: cfg.lastSyncAt ?? null,
  };
  try {
    const { pdsUrl, notes, atts, vaultRec } = await withAuthRetry(async () => {
      const c = await connectFn(cfg);
      const [notes, atts, vaultRec] = await Promise.all([
        c.pds.listRecords(NOTE_COLLECTION),
        c.pds.listRecords(ATTACHMENT_COLLECTION),
        c.pds.getRecord(VAULT_COLLECTION, cfg.vaultRkey),
      ]);
      return { pdsUrl: c.pdsUrl, notes, atts, vaultRec };
    });
    const mine = (r: { value: unknown }) => (r.value as { vault?: string }).vault === cfg.vaultRkey;
    status.pdsUrl = pdsUrl;
    status.remote = { notes: notes.filter(mine).length, attachments: atts.filter(mine).length };
    if (vaultRec) status.vaultName = (vaultRec.value as VaultRecord).name ?? null;
  } catch (err) {
    status.remoteError = (err as Error).message;
  }
  return status;
}
