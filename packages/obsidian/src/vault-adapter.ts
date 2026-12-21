import { App, TFile, TFolder, normalizePath } from 'obsidian';
import { CONFLICTS_FOLDER, type VaultAdapter } from '@atproto-sync/core/sync/engine';
import type { LocalFile, RenameHint } from '@atproto-sync/core/sync/reconcile';
import { sha256Hex } from '@atproto-sync/core/lexicon/build';
import { isIgnored } from '@atproto-sync/core/sync/ignore';
import { validateVaultPath } from '@atproto-sync/core/sync/path-safety';

const DISPOSABLE_OS_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);
const DEFAULT_OWN_CHANGE_TTL_MS = 3000;

/** VaultAdapter over the Obsidian vault. All paths NFC-normalize at this boundary. */
export class ObsidianVaultAdapter implements VaultAdapter {
  private activeOwnPaths = new Map<string, number>();
  private recentOwnChanges = new Map<string, number>();

  constructor(
    private readonly app: App,
    private readonly ignorePatterns: () => string[],
    private readonly ownChangeTtlMs: number = DEFAULT_OWN_CHANGE_TTL_MS
  ) {}

  private safePath(rawPath: string): string {
    const configDir = this.app.vault.configDir;
    const validated = validateVaultPath(rawPath, {
      forbiddenPrefixes: configDir ? [configDir] : undefined,
    });
    return normalizePath(validated);
  }

  private async withOwnChange<T>(normalizedPath: string, fn: () => Promise<T>): Promise<T> {
    this.activeOwnPaths.set(normalizedPath, (this.activeOwnPaths.get(normalizedPath) ?? 0) + 1);
    this.recentOwnChanges.set(normalizedPath, Date.now() + this.ownChangeTtlMs);
    try {
      return await fn();
    } finally {
      const remaining = (this.activeOwnPaths.get(normalizedPath) ?? 1) - 1;
      if (remaining <= 0) this.activeOwnPaths.delete(normalizedPath);
      else this.activeOwnPaths.set(normalizedPath, remaining);
      this.recentOwnChanges.set(normalizedPath, Date.now() + this.ownChangeTtlMs);
    }
  }

  /**
   * True when `rawPath` is currently being modified/removed by this adapter or
   * was written/removed within the recent TTL window, so vault event handlers
   * do not echo our own sync writes back into another sync cycle.
   */
  isOwnChange(rawPath: string): boolean {
    const p = normalizePath(rawPath.normalize('NFC'));
    if ((this.activeOwnPaths.get(p) ?? 0) > 0) return true;
    const now = Date.now();
    // Prune expired entries lazily so the map stays small.
    for (const [key, expiresAt] of this.recentOwnChanges) {
      if (now > expiresAt) this.recentOwnChanges.delete(key);
    }
    const expiresAt = this.recentOwnChanges.get(p);
    return expiresAt !== undefined && now <= expiresAt;
  }

  /** Markdown content cache keyed by path|mtime|size so unchanged notes aren't re-read on every sync. */
  private noteCache = new Map<string, string>();

  private evictNoteCache(normalizedPath: string): void {
    const prefix = `${normalizedPath}|`;
    for (const key of this.noteCache.keys()) {
      if (key.startsWith(prefix)) this.noteCache.delete(key);
    }
  }

  async readAll(): Promise<LocalFile[]> {
    const out: LocalFile[] = [];
    const nextCache = new Map<string, string>();
    for (const file of this.app.vault.getMarkdownFiles()) {
      const path = file.path.normalize('NFC');
      if (isIgnored(path, this.ignorePatterns())) continue;
      const mtime = file.stat?.mtime;
      const size = file.stat?.size;
      const cacheKey = mtime !== undefined && size !== undefined ? `${path}|${mtime}|${size}` : null;
      let content = cacheKey ? this.noteCache.get(cacheKey) : undefined;
      if (content === undefined) {
        content = await this.app.vault.read(file);
      }
      if (cacheKey) nextCache.set(cacheKey, content);
      out.push({ path, content });
    }
    this.noteCache = nextCache;
    return out;
  }

  async write(path: string, content: string): Promise<void> {
    const p = this.safePath(path);
    const existing = this.app.vault.getAbstractFileByPath(p);
    if (existing instanceof TFolder) {
      throw new Error(`Cannot write note to "${p}": a folder exists at that path`);
    }
    this.evictNoteCache(p);
    await this.withOwnChange(p, async () => {
      if (existing instanceof TFile) {
        await this.app.vault.modify(existing, content);
        return;
      }
      const dir = p.split('/').slice(0, -1).join('/');
      if (dir && !this.app.vault.getAbstractFileByPath(dir)) {
        // createFolder throws if a parent exists; nested creation is fine to race.
        await this.app.vault.createFolder(dir).catch(() => {});
      }
      await this.app.vault.create(p, content);
    });
  }

  async remove(path: string): Promise<void> {
    const p = this.safePath(path);
    const file = this.app.vault.getAbstractFileByPath(p);
    if (file instanceof TFolder) {
      // Never trash a folder when asked to remove a file path.
      return;
    }
    if (file instanceof TFile) {
      this.evictNoteCache(p);
      await this.withOwnChange(p, async () => {
        await this.app.fileManager.trashFile(file); // respects the user's deletion preference
      });
    }
    await this.pruneEmptyFolders(p);
  }

  /**
   * Remove the now-empty folders above a deleted file so a folder deleted or
   * renamed on another device disappears here too. A folder counts as empty
   * when it has no subfolders and only explicit OS junk files (.DS_Store,
   * Thumbs.db, desktop.ini) left, which go to the trash with it; the vault
   * root is never touched.
   */
  private async pruneEmptyFolders(filePath: string): Promise<void> {
    const parts = filePath.split('/');
    for (let depth = parts.length - 1; depth >= 1; depth--) {
      const dir = parts.slice(0, depth).join('/');
      const folder = this.app.vault.getAbstractFileByPath(dir);
      if (!(folder instanceof TFolder) || folder.isRoot()) return;
      let listing: { files: string[]; folders: string[] };
      try {
        listing = await this.app.vault.adapter.list(dir);
      } catch {
        return;
      }
      const onlyDisposable = listing.files.every((f) => {
        const name = (f.split('/').pop() ?? f).toLowerCase();
        return DISPOSABLE_OS_FILES.has(name);
      });
      if (listing.folders.length > 0 || !onlyDisposable) return;
      try {
        await this.withOwnChange(dir, async () => {
          await this.app.fileManager.trashFile(folder);
        });
      } catch {
        return; // leave it; nothing else depends on this
      }
    }
  }

  private pendingRenames: RenameHint[] = [];

  /**
   * Record a vault `rename` event (file or folder). Paths NFC-normalize here;
   * the engine drains them at the start of the next sync.
   */
  noteRename(oldPath: string, newPath: string): void {
    const from = normalizePath(oldPath.normalize('NFC'));
    const to = normalizePath(newPath.normalize('NFC'));
    if (from === to) return;
    this.pendingRenames.push({ from, to });
  }

  async takeRenames(): Promise<RenameHint[]> {
    const out = this.pendingRenames;
    this.pendingRenames = [];
    return out;
  }

  /** sha256 cache keyed by path|mtime|size so unchanged files hash once. */
  private hashCache = new Map<string, string>();

  async readAllAttachments(
    maxBytes?: number
  ): Promise<Array<{ path: string; hash: string; size: number }>> {
    const out: Array<{ path: string; hash: string; size: number }> = [];
    const nextCache = new Map<string, string>();
    for (const file of this.app.vault.getFiles()) {
      if (file.extension.toLowerCase() === 'md') continue;
      const path = file.path.normalize('NFC');
      if (isIgnored(path, this.ignorePatterns())) continue;
      const size = file.stat.size;
      if (maxBytes !== undefined && size > maxBytes) {
        // Avoid reading oversized files into memory (prevents mobile OOM).
        out.push({ path, hash: '', size });
        continue;
      }
      const cacheKey = `${path}|${file.stat.mtime}|${size}`;
      let hash = this.hashCache.get(cacheKey);
      if (!hash) {
        const bytes = new Uint8Array(await this.app.vault.readBinary(file));
        hash = await sha256Hex(bytes);
      }
      nextCache.set(cacheKey, hash);
      out.push({ path, hash, size });
    }
    this.hashCache = nextCache;
    return out;
  }

  async readBinary(path: string): Promise<Uint8Array> {
    const p = this.safePath(path);
    const file = this.app.vault.getAbstractFileByPath(p);
    if (!(file instanceof TFile)) throw new Error(`no file at ${path}`);
    return new Uint8Array(await this.app.vault.readBinary(file));
  }

  async writeBinary(path: string, bytes: Uint8Array): Promise<void> {
    const p = this.safePath(path);
    const existing = this.app.vault.getAbstractFileByPath(p);
    if (existing instanceof TFolder) {
      throw new Error(`Cannot write binary file to "${p}": a folder exists at that path`);
    }
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength
    ) as ArrayBuffer;
    await this.withOwnChange(p, async () => {
      if (existing instanceof TFile) {
        await this.app.vault.modifyBinary(existing, buffer);
        return;
      }
      const dir = p.split('/').slice(0, -1).join('/');
      if (dir && !this.app.vault.getAbstractFileByPath(dir)) {
        await this.app.vault.createFolder(dir).catch(() => {});
      }
      await this.app.vault.createBinary(p, buffer);
    });
  }

  async readAllFolders(): Promise<string[]> {
    const out: string[] = [];
    const patterns = this.ignorePatterns();
    const all =
      typeof this.app.vault.getAllLoadedFiles === 'function'
        ? this.app.vault.getAllLoadedFiles()
        : [];
    for (const item of all) {
      if (!(item instanceof TFolder) || item.isRoot()) continue;
      const p = item.path.normalize('NFC');
      if (p === CONFLICTS_FOLDER || p.startsWith(`${CONFLICTS_FOLDER}/`)) continue;
      if (isIgnored(p, patterns) || isIgnored(`${p}/`, patterns)) continue;
      out.push(p);
    }
    return out;
  }

  async createFolder(path: string): Promise<void> {
    const p = this.safePath(path);
    const existing = this.app.vault.getAbstractFileByPath(p);
    if (existing instanceof TFolder) return;
    if (existing instanceof TFile) {
      throw new Error(`Cannot create folder "${p}": a file exists at that path`);
    }
    await this.withOwnChange(p, async () => {
      await this.app.vault.createFolder(p).catch(() => {});
    });
  }

  async removeFolder(path: string): Promise<void> {
    const p = this.safePath(path);
    const folder = this.app.vault.getAbstractFileByPath(p);
    if (!(folder instanceof TFolder) || folder.isRoot()) return;
    let listing: { files: string[]; folders: string[] };
    try {
      listing = await this.app.vault.adapter.list(p);
    } catch {
      return;
    }
    const onlyDisposable = listing.files.every((f) => {
      const name = (f.split('/').pop() ?? f).toLowerCase();
      return DISPOSABLE_OS_FILES.has(name);
    });
    if (listing.folders.length > 0 || !onlyDisposable) return;
    try {
      await this.withOwnChange(p, async () => {
        await this.app.fileManager.trashFile(folder);
      });
    } catch {
      return;
    }
  }
}
