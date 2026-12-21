/**
 * VaultAdapter backed by a plain directory on disk, so the sync engine can run
 * without Obsidian. Paths are NFC-normalized relative POSIX-style paths, the
 * same contract ObsidianVaultAdapter honours.
 */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { sha256Hex } from '@atproto-sync/core/lexicon/build';
import { isIgnored } from '@atproto-sync/core/sync/ignore';
import { validateVaultPath } from '@atproto-sync/core/sync/path-safety';
import { CONFLICTS_FOLDER, type VaultAdapter } from '@atproto-sync/core/sync/engine';
import type { LocalFile, RenameHint } from '@atproto-sync/core/sync/reconcile';

const MARKDOWN_RE = /\.md$/i;
const DEFAULT_OWN_CHANGE_TTL_MS = 3000;
const DISPOSABLE_OS_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

/** atpsync's own per-vault files (index, lock, daemon state): never synced, whatever the user's ignore list says. */
export const INTERNAL_IGNORES = ['.atpsync/'];

/** The user's ignore patterns plus atpsync's internal directory. */
export function withInternalIgnores(patterns: string[]): string[] {
  return [...INTERNAL_IGNORES, ...patterns];
}

export function isMarkdownPath(relPath: string): boolean {
  return MARKDOWN_RE.test(relPath);
}

/** Relative POSIX path -> absolute fs path under root, rejecting escapes out of root. */
export function resolveInsideVault(root: string, relPath: string): string {
  if (!relPath || relPath.includes('\0') || relPath.includes('\\') || path.isAbsolute(relPath)) {
    throw new Error(`Unsafe vault path: ${relPath}`);
  }
  const norm = path.posix.normalize(relPath.normalize('NFC'));
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || path.posix.isAbsolute(norm)) {
    throw new Error(`Unsafe vault path: ${relPath}`);
  }
  const absRoot = path.resolve(root);
  const abs = path.resolve(absRoot, ...norm.split('/'));
  if (!abs.startsWith(absRoot + path.sep)) {
    throw new Error(`Unsafe vault path: ${relPath}`);
  }
  return abs;
}

/**
 * Resolve `relPath` under `realpath(root)` and reject any symlink component along
 * the path (existing parents or the target itself) so symlinks inside the vault
 * can never be used to read, write, or delete files outside the vault.
 */
export async function assertSafeRealPath(root: string, relPath: string): Promise<string> {
  const abs = resolveInsideVault(root, relPath);
  const absRoot = path.resolve(root);
  const relFromRoot = path.relative(absRoot, abs);
  const parts = relFromRoot.split(path.sep).filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Unsafe vault path: ${relPath}`);
  }

  let realRoot: string;
  try {
    realRoot = await fs.realpath(absRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      realRoot = absRoot;
    } else {
      throw err;
    }
  }

  let cur = realRoot;
  for (const part of parts) {
    cur = path.join(cur, part);
    try {
      const lst = await fs.lstat(cur);
      if (lst.isSymbolicLink()) {
        throw new Error(`Unsafe vault path (symlink): ${relPath}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        break; // remaining segments don't exist yet; parents above are verified real dirs inside realRoot
      }
      throw err;
    }
  }

  const finalAbs = path.resolve(realRoot, ...parts);
  if (!finalAbs.startsWith(realRoot + path.sep)) {
    throw new Error(`Unsafe vault path: ${relPath}`);
  }
  return finalAbs;
}

export class FsVaultAdapter implements VaultAdapter {
  /**
   * sha256 cache keyed by path|mtimeMs|size so unchanged attachments hash once.
   * Rebuilt on every readAllAttachments pass so it only ever holds entries for
   * attachments that still exist (edited or deleted files drop out).
   */
  private hashCache = new Map<string, string>();
  /** Markdown text cache keyed by rel|mtimeMs|size so unchanged notes aren't re-read every sync. */
  private noteCache = new Map<string, string>();
  private activeOwnPaths = new Map<string, number>();
  private recentOwnChanges = new Map<string, number>();

  /** Number of cached attachment hashes (for tests / diagnostics). */
  get attachmentCacheSize(): number {
    return this.hashCache.size;
  }

  /**
   * @param inodeStatePath Where to persist the path -> file identity map that
   *   rename detection compares against (see takeRenames). Omit to keep it in memory
   *   only, which still catches renames within one process lifetime.
   */
  constructor(
    private readonly root: string,
    private readonly ignorePatterns: () => string[],
    private readonly inodeStatePath?: string,
    private readonly ownChangeTtlMs: number = DEFAULT_OWN_CHANGE_TTL_MS,
  ) {}

  private evictNoteCache(relPath: string): void {
    const prefix = `${relPath.normalize('NFC')}|`;
    for (const key of this.noteCache.keys()) {
      if (key.startsWith(prefix)) this.noteCache.delete(key);
    }
  }

  private async withOwnChange<T>(relPath: string, fn: () => Promise<T>): Promise<T> {
    const p = relPath.normalize('NFC');
    this.activeOwnPaths.set(p, (this.activeOwnPaths.get(p) ?? 0) + 1);
    this.recentOwnChanges.set(p, Date.now() + this.ownChangeTtlMs);
    try {
      return await fn();
    } finally {
      const remaining = (this.activeOwnPaths.get(p) ?? 1) - 1;
      if (remaining <= 0) this.activeOwnPaths.delete(p);
      else this.activeOwnPaths.set(p, remaining);
      this.recentOwnChanges.set(p, Date.now() + this.ownChangeTtlMs);
    }
  }

  /** True when `relPath` was written/removed by this adapter recently (suppresses fs.watch echo syncs). */
  isOwnChange(relPath: string): boolean {
    const p = relPath.normalize('NFC');
    if ((this.activeOwnPaths.get(p) ?? 0) > 0) return true;
    const now = Date.now();
    for (const [key, expiresAt] of this.recentOwnChanges) {
      if (now > expiresAt) this.recentOwnChanges.delete(key);
    }
    const expiresAt = this.recentOwnChanges.get(p);
    return expiresAt !== undefined && now <= expiresAt;
  }

  private ignored(rel: string): boolean {
    return isIgnored(rel, withInternalIgnores(this.ignorePatterns()));
  }

  private async toSafeReadableAbs(relPath: string): Promise<string> {
    const normalized = validateVaultPath(relPath);
    if (this.ignored(normalized)) {
      throw new Error(`Unsafe vault path (ignored): ${relPath}`);
    }
    return assertSafeRealPath(this.root, normalized);
  }

  private async toSafeWritableAbs(relPath: string, allowConflictStash = false): Promise<string> {
    const normalized = validateVaultPath(relPath);
    const isConflictStash = allowConflictStash && normalized.startsWith(`${CONFLICTS_FOLDER}/`);
    if (!isConflictStash && this.ignored(normalized)) {
      throw new Error(`Unsafe vault path (ignored): ${relPath}`);
    }
    return assertSafeRealPath(this.root, normalized);
  }

  private toRel(abs: string): string {
    return path.relative(this.root, abs).split(path.sep).join('/').normalize('NFC');
  }

  private async *walk(dir: string): AsyncGenerator<string> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return; // missing/unreadable dir
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        // Skip ignored directories outright (.git, node_modules, ...) instead of
        // walking and stat'ing everything beneath them. Prefix patterns match
        // "<dir>/"; file globs like "*.tmp" never match a trailing slash.
        if (this.ignored(`${this.toRel(full)}/`)) continue;
        yield* this.walk(full);
      } else if (ent.isFile()) {
        yield full;
      }
    }
  }

  async readAll(): Promise<LocalFile[]> {
    const out: LocalFile[] = [];
    const next = new Map<string, string>();
    for await (const abs of this.walk(this.root)) {
      const rel = this.toRel(abs);
      if (!MARKDOWN_RE.test(rel)) continue;
      if (this.ignored(rel)) continue;
      try {
        const stat = await fs.stat(abs);
        const cacheKey = `${rel}|${stat.mtimeMs}|${stat.size}`;
        let content = this.noteCache.get(cacheKey);
        if (content === undefined) {
          content = await fs.readFile(abs, 'utf8');
        }
        next.set(cacheKey, content);
        out.push({ path: rel, content });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
    }
    this.noteCache = next;
    return out;
  }

  async readAllAttachments(maxBytes?: number): Promise<Array<{ path: string; hash: string; size: number }>> {
    const out: Array<{ path: string; hash: string; size: number }> = [];
    const next = new Map<string, string>();
    for await (const abs of this.walk(this.root)) {
      const rel = this.toRel(abs);
      if (MARKDOWN_RE.test(rel)) continue;
      if (this.ignored(rel)) continue;
      let stat;
      try {
        stat = await fs.stat(abs);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
      if (maxBytes !== undefined && stat.size > maxBytes) {
        out.push({ path: rel, hash: '', size: stat.size });
        continue;
      }
      const cacheKey = `${rel}|${stat.mtimeMs}|${stat.size}`;
      let hash = this.hashCache.get(cacheKey);
      if (!hash) {
        let bytes: Uint8Array;
        try {
          bytes = new Uint8Array(await fs.readFile(abs));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw err;
        }
        hash = await sha256Hex(bytes);
      }
      next.set(cacheKey, hash);
      out.push({ path: rel, hash, size: stat.size });
    }
    this.hashCache = next;
    return out;
  }

  async write(relPath: string, content: string): Promise<void> {
    const abs = await this.toSafeWritableAbs(relPath, true);
    this.evictNoteCache(relPath);
    await this.withOwnChange(relPath, async () => {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, 'utf8');
    });
  }

  async remove(relPath: string): Promise<void> {
    const abs = await this.toSafeWritableAbs(relPath, false);
    this.evictNoteCache(relPath);
    await this.withOwnChange(relPath, async () => {
      await fs.rm(abs, { force: true });
      await this.pruneEmptyDirs(path.dirname(abs));
    });
  }

  /** Remove now-empty directories above a deleted file, stopping at the vault root. */
  private async pruneEmptyDirs(dir: string): Promise<void> {
    const root = await fs.realpath(this.root).catch(() => path.resolve(this.root));
    let current = path.resolve(dir);
    while (current !== root && current.startsWith(root + path.sep)) {
      try {
        await fs.rmdir(current); // fails on anything but an empty directory
      } catch {
        return;
      }
      current = path.dirname(current);
    }
  }

  /** Last known path -> file identity (inode:birthtime) map, or null before the first load. */
  private inodes: Map<string, string> | null = null;

  private async loadInodes(): Promise<Map<string, string> | null> {
    if (this.inodeStatePath) {
      try {
        const parsed = JSON.parse(await fs.readFile(this.inodeStatePath, 'utf8')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const map = new Map<string, string>();
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === 'string') map.set(k, v);
          }
          this.inodes = map;
          return map;
        }
      } catch {
        // first run or unreadable: fall back to in-memory history if any
      }
    }
    return this.inodes;
  }

  private async saveInodes(map: Map<string, string>): Promise<void> {
    this.inodes = map;
    if (!this.inodeStatePath) return;
    await fs.mkdir(path.dirname(this.inodeStatePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.inodeStatePath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    try {
      await fs.writeFile(tmp, JSON.stringify(Object.fromEntries(map), null, 2), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      await fs.chmod(tmp, 0o600).catch(() => {});
      await fs.rename(tmp, this.inodeStatePath);
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
  }

  /**
   * Infer local renames from file identity: a path from the last pass that is
   * gone, whose file now sits at a path we had not seen, moved there. fs.watch
   * cannot tell us old -> new, and content matching fails once a moved file
   * is also edited; inode + birth time survive both the move and the edit,
   * and the birth time rules out an inode the filesystem recycled for a new
   * file (common on ext4 right after a delete). Folder renames surface as one
   * hint per file beneath them.
   */
  async takeRenames(): Promise<RenameHint[]> {
    const previous = await this.loadInodes();
    const current = new Map<string, string>();
    const byInode = new Map<string, string>();
    for await (const abs of this.walk(this.root)) {
      const rel = this.toRel(abs);
      if (this.ignored(rel)) continue;
      let ino: string;
      try {
        const st = await fs.stat(abs, { bigint: true });
        if (st.birthtimeNs === 0n) continue; // FS lacks birthtime: avoid false rename matches on recycled inodes
        ino = `${st.ino}:${st.birthtimeNs}`;
      } catch {
        continue; // vanished mid-walk
      }
      current.set(rel, ino);
      byInode.set(ino, rel);
    }
    const hints: RenameHint[] = [];
    if (previous) {
      for (const [oldPath, ino] of previous) {
        if (current.has(oldPath)) continue;
        const newPath = byInode.get(ino);
        if (!newPath || previous.has(newPath)) continue;
        hints.push({ from: oldPath, to: newPath });
      }
    }
    let changed = !previous || previous.size !== current.size;
    if (!changed) {
      for (const [p, ino] of current) {
        if (previous!.get(p) !== ino) {
          changed = true;
          break;
        }
      }
    }
    if (changed) await this.saveInodes(current);
    return hints;
  }

  async readBinary(relPath: string): Promise<Uint8Array> {
    const abs = await this.toSafeReadableAbs(relPath);
    const bytes = await fs.readFile(abs);
    return new Uint8Array(bytes);
  }

  async writeBinary(relPath: string, bytes: Uint8Array): Promise<void> {
    const abs = await this.toSafeWritableAbs(relPath, true);
    await this.withOwnChange(relPath, async () => {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, bytes);
    });
  }

  /** Count markdown files without reading their contents (cheap status probe). */
  async countMarkdown(): Promise<number> {
    let n = 0;
    for await (const abs of this.walk(this.root)) {
      const rel = this.toRel(abs);
      if (!MARKDOWN_RE.test(rel)) continue;
      if (this.ignored(rel)) continue;
      n++;
    }
    return n;
  }

  /** All non-ignored relative POSIX folder paths in the vault (excluding Sync Conflicts). */
  async readAllFolders(): Promise<string[]> {
    const out: string[] = [];
    const walkDirs = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue; // skips files & symlinks
        const full = path.join(dir, ent.name);
        const rel = this.toRel(full);
        if (this.ignored(`${rel}/`) || this.ignored(rel)) continue;
        if (rel === CONFLICTS_FOLDER || rel.startsWith(`${CONFLICTS_FOLDER}/`)) continue;
        out.push(rel);
        await walkDirs(full);
      }
    };
    await walkDirs(this.root);
    return out;
  }

  /** Ensure a folder (and parents) exists inside the vault. */
  async createFolder(relPath: string): Promise<void> {
    const abs = await this.toSafeWritableAbs(relPath, false);
    await this.withOwnChange(relPath, async () => {
      await fs.mkdir(abs, { recursive: true });
    });
  }

  /**
   * Remove a folder ONLY if it contains no subdirectories and at most
   * disposable OS junk files (.DS_Store, Thumbs.db, desktop.ini).
   */
  async removeFolder(relPath: string): Promise<void> {
    const abs = await this.toSafeWritableAbs(relPath, false);
    let entries;
    try {
      entries = await fs.readdir(abs, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    for (const ent of entries) {
      if (ent.isDirectory() || ent.isSymbolicLink()) return;
      if (!DISPOSABLE_OS_FILES.has(ent.name.toLowerCase())) return;
    }
    await this.withOwnChange(relPath, async () => {
      for (const ent of entries) {
        await fs.rm(path.join(abs, ent.name), { force: true }).catch(() => {});
      }
      try {
        await fs.rmdir(abs);
      } catch {
        return; // raced with a new file; leave intact
      }
      await this.pruneEmptyDirs(path.dirname(abs));
    });
  }
}
