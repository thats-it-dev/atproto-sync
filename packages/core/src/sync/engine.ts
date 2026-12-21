import {
  ATTACHMENT_COLLECTION,
  FOLDER_COLLECTION,
  FORMAT_VERSION,
  NOTE_COLLECTION,
  TOMBSTONE_COLLECTION,
  buildEncryptedAttachment,
  buildEncryptedFolder,
  buildEncryptedNote,
  buildPlaintextAttachment,
  buildPlaintextNote,
  generateTid,
  sha256Hex,
} from '../lexicon/build';
import { getPublicSlug, isPublicNote } from '../publish/frontmatter';
import type { AttachmentRecord, FolderRecord, NoteRecord, TombstoneRecord } from '../lexicon/types';
import {
  decryptAttachmentBlob,
  decryptAttachmentMeta,
  encryptAttachment,
} from '../crypto/attachment';
import { decryptFolder, encryptFolder } from '../crypto/folder';
import { mimeFromPath, resolvePublicAttachments } from '../publish/cascade';
import { decryptNote, encryptNote } from '../crypto/note';
import { CasError, PdsClient } from './pds';
import { IndexEntry, LocalFile, Op, RemoteNote, RenameHint, applyRenames, reconcile } from './reconcile';
import { merge3 } from './merge';
import { validateVaultPath } from './path-safety';

export interface VaultAdapter {
  readAll(): Promise<LocalFile[]>;
  write(path: string, content: string): Promise<void>;
  remove(path: string): Promise<void>;
  /**
   * All non-markdown files: path + plaintext sha256 + size (adapters may cache hashes).
   * When `maxBytes` is provided, adapters may skip reading/hashing files with `size > maxBytes`
   * and return `hash: ''` for them; the engine skips and freezes oversized files.
   */
  readAllAttachments(maxBytes?: number): Promise<Array<{ path: string; hash: string; size: number }>>;
  readBinary(path: string): Promise<Uint8Array>;
  writeBinary(path: string, bytes: Uint8Array): Promise<void>;
  /**
   * Local renames (files or folders) observed since the last call, oldest
   * first; the engine rewrites its index with them before reconciling so a
   * move keeps its record instead of becoming delete + create. Optional:
   * without it, moves are inferred from identical content where possible.
   */
  takeRenames?(): Promise<RenameHint[]>;
  /**
   * All non-ignored relative POSIX folder paths (no leading/trailing slash).
   * Optional: when readAllFolders, createFolder, and removeFolder are all
   * implemented, SyncEngine also syncs app.notesky.folder records so empty
   * folders create, rename, and delete across devices.
   */
  readAllFolders?(): Promise<string[]>;
  /** Ensure a folder (and any missing parents) exists locally. */
  createFolder?(path: string): Promise<void>;
  /** Remove a folder locally ONLY if empty (or containing only disposable OS junk). */
  removeFolder?(path: string): Promise<void>;
}

export interface IndexStore {
  load(): Promise<IndexEntry[]>;
  save(entries: IndexEntry[]): Promise<void>;
}

/** Losing merge content is stashed here; device-local, never reconciled. */
export const CONFLICTS_FOLDER = 'Sync Conflicts';

const MAX_CAS_RETRIES = 4;

/** Shared mutable cursor state so callers that recreate SyncEngine keep the repo-rev fast path. */
export interface SyncCursorState {
  lastRev: string | null;
  lastEntryCount: number;
}

export interface SyncEngineOptions {
  pds: PdsClient;
  vault: VaultAdapter;
  index: IndexStore;
  masterKey: Uint8Array;
  /** rkey of this vault's app.notesky.vault record. */
  vaultRkey: string;
  now?: () => string;
  /** Override rkey generation (tests use a deterministic counter). */
  rkeyGen?: () => string;
  /** Max writes per burst/batch (default 10). */
  batchSize?: number;
  /** Pause between bursts so big initial syncs don't hammer the PDS. */
  interBatchDelayMs?: number;
  /** Optional persistent-in-process rev cache for skipping idle listRecords. */
  cursorState?: SyncCursorState;
  /** Called after each executed op (and each batch) with (done, total). */
  onProgress?: (done: number, total: number) => void;
  /** Non-fatal problems (e.g. undecryptable records) surface here. */
  onWarning?: (message: string) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
}

class UnsupportedFormatError extends Error {
  constructor(version: number) {
    super(`Unsupported record formatVersion: ${version}`);
    this.name = 'UnsupportedFormatError';
  }
}

class InvalidRemotePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRemotePathError';
  }
}

type ListedRecord = { rkey: string; cid: string; value: unknown };
type MergeOp = Extract<Op, { kind: 'merge' }>;

/** Cid string out of a BlobRef, whether lex-parsed (CID instance) or raw JSON ({$link}). */
function blobRefString(blob: unknown): string {
  const ref = (blob as { ref?: unknown })?.ref;
  if (!ref) throw new Error('attachment record has no blob ref');
  if (typeof ref === 'string') return ref;
  const link = (ref as { $link?: string }).$link;
  return link ?? String(ref);
}

/**
 * What differs per synced collection (notes vs attachments). The shared
 * sync pass handles listing, tombstones, canonicalization, CAS, batching,
 * progress, and index persistence.
 */
interface CollectionStrategy {
  collection: string;
  /** Skip content-based rename heuristics (used for folders, whose sentinel content is identical). */
  disableContentRename?: boolean;
  /** Local view + any paths that must be frozen (e.g. oversized attachments). */
  listLocal(): Promise<{ files: LocalFile[]; frozenPaths?: string[] }>;
  /** Remote view of one listed record. Throws on undecryptable/unsupported/unsafe → record is frozen. */
  decryptRemote(rec: ListedRecord): Promise<{ path: string; content: string }>;
  /**
   * Optional hook invoked when a remote record's CID matches the indexed
   * `lastCid` so full decryption is skipped (e.g. to still read outer createdAt).
   */
  observeUnchangedRemote?(rec: ListedRecord): void;
  /** Record value to put for a push/pushCreate of this path+content. */
  makeRecord(path: string, content: string, existingRkey?: string): Promise<unknown>;
  /**
   * Prepare pull payload before mutating disk (e.g. download + decrypt + verify blob),
   * returning a commit callback that writes to `path`. Splitting prepare/commit ensures
   * case-only renames can safely unlink the old case only after the new bytes are verified.
   */
  preparePull(path: string, content: string, rkey: string): Promise<() => Promise<void>>;
  /**
   * Resolve a merge op.
   * - `push`: push this content, then call `onCommitted` (for deferred conflict stash/warning)
   *   and write locally.
   * - `accept`: take the remote side as-is, nothing pushed.
   */
  resolveMerge(
    op: MergeOp
  ): Promise<
    | { push: string; onCommitted?: () => Promise<void> }
    | { accept: true; onBeforeAccept?: () => Promise<void> }
  >;
  /** Copy a local file into Sync Conflicts/ before a remote rename overwrites its path. */
  stashLocal(path: string): Promise<void>;
  removeLocal(path: string): Promise<void>;
  unreadableWarning(count: number): string;
}

function opPhase(op: Op): number {
  switch (op.kind) {
    case 'deleteLocal':
      return 0;
    case 'stashConflict':
      return 1;
    case 'merge':
      return 2;
    default:
      return 3;
  }
}

function isFolderScopeError(err: unknown): boolean {
  const e = err as { status?: unknown; error?: unknown; message?: unknown } | null;
  if (!e) return false;
  if (Number(e.status) === 403) return true;
  const code = typeof e.error === 'string' ? e.error : '';
  if (/scope|forbidden/i.test(code)) return true;
  const msg = typeof e.message === 'string' ? e.message : '';
  return /insufficient.*scope|missing.*scope|scope.*folder|app\.notesky\.folder/i.test(msg);
}

export class SyncEngine {
  private readonly opts: SyncEngineOptions;
  private readonly cursorState: SyncCursorState;
  private inFlight: Promise<void> | null = null;
  private stashSeq = 0;
  private folderSyncDisabled = false;
  /** Repo paths (`collection/rkey`) written to the PDS in the most recent sync() call. */
  lastPushedPaths: string[] = [];

  constructor(options: SyncEngineOptions) {
    this.opts = options;
    this.cursorState = options.cursorState ?? { lastRev: null, lastEntryCount: -1 };
  }

  async sync(): Promise<void> {
    if (this.inFlight) {
      await this.inFlight;
      return;
    }
    const run = (async () => {
      this.lastPushedPaths = [];
      for (let attempt = 0; attempt <= MAX_CAS_RETRIES; attempt++) {
        const dirty = await this.syncOnce();
        if (!dirty) return;
      }
      this.opts.onWarning?.(
        'Sync encountered repeated concurrent edits; remaining changes will finish on the next sync.'
      );
    })();
    this.inFlight = run;
    try {
      await run;
    } finally {
      this.inFlight = null;
    }
  }

  private nowIso(): string {
    return this.opts.now ? this.opts.now() : new Date().toISOString();
  }

  private newRkey(): string {
    return this.opts.rkeyGen ? this.opts.rkeyGen() : generateTid();
  }

  private stashPath(notePath: string): string {
    const safeLabel = notePath.normalize('NFC').replaceAll('/', ' — ');
    const stamp = this.nowIso().slice(0, 19).replace('T', ' ').replaceAll(':', '.');
    const seq = this.stashSeq++;
    const suffix = seq === 0 ? '' : ` (${seq})`;
    return `${CONFLICTS_FOLDER}/${stamp}${suffix} ${safeLabel}`;
  }

  private validateRemotePath(rawPath: string): string {
    try {
      return validateVaultPath(rawPath, { forbiddenPrefixes: [CONFLICTS_FOLDER] });
    } catch (err) {
      throw new InvalidRemotePathError(err instanceof Error ? err.message : String(err));
    }
  }

  private checkFormatVersion(value: { formatVersion?: unknown }): void {
    if (typeof value.formatVersion === 'number' && value.formatVersion > FORMAT_VERSION) {
      throw new UnsupportedFormatError(value.formatVersion);
    }
  }

  private notesStrategy(cachedLocalNotes?: LocalFile[]): CollectionStrategy {
    const { vault, masterKey } = this.opts;
    const createdAtByRkey = new Map<string, string>();
    return {
      collection: NOTE_COLLECTION,

      listLocal: async () => {
        if (cachedLocalNotes) return { files: cachedLocalNotes };
        const files = (await vault.readAll())
          .map((f) => ({ path: f.path.normalize('NFC'), content: f.content }))
          .filter((f) => !f.path.startsWith(`${CONFLICTS_FOLDER}/`));
        return { files };
      },

      observeUnchangedRemote: (rec) => {
        const value = rec.value as NoteRecord;
        if (typeof value?.createdAt === 'string' && value.createdAt) {
          createdAtByRkey.set(rec.rkey, value.createdAt);
        }
      },

      decryptRemote: async (rec) => {
        const value = rec.value as NoteRecord;
        this.checkFormatVersion(value);
        if (typeof value.createdAt === 'string' && value.createdAt) {
          createdAtByRkey.set(rec.rkey, value.createdAt);
        }
        const payload =
          'ciphertext' in value.content
            ? await decryptNote(value.content, masterKey)
            : { path: value.content.path, title: value.content.title, body: value.content.text };
        if (
          typeof payload.path !== 'string' ||
          typeof payload.body !== 'string'
        ) {
          throw new Error('Malformed note record payload');
        }
        const safePath = this.validateRemotePath(payload.path);
        return { path: safePath, content: payload.body };
      },

      makeRecord: async (path, content, existingRkey) => {
        const existingCreatedAt = existingRkey ? createdAtByRkey.get(existingRkey) : undefined;
        return this.encryptToRecord(path, content, existingCreatedAt);
      },

      preparePull: async (path, content) => {
        return async () => {
          await vault.write(path, content);
        };
      },

      resolveMerge: async (op) => {
        const r = merge3(op.base, op.local, op.remote);
        if (!r.clean) {
          // Defer writing the conflict stash until putRecord succeeds so a
          // CAS retry never leaves duplicate conflict files behind.
          return {
            push: r.merged,
            onCommitted: async () => {
              await vault.write(this.stashPath(op.path), op.local);
              this.opts.onWarning?.(
                `Conflicting edits in "${op.path}" could not be fully merged. ` +
                  `Your version is saved in "${CONFLICTS_FOLDER}".`
              );
            },
          };
        }
        return { push: r.merged };
      },

      stashLocal: async (path) => {
        const all = await vault.readAll();
        const found = all.find((f) => f.path.normalize('NFC') === path);
        if (found) {
          await vault.write(this.stashPath(path), found.content);
          this.opts.onWarning?.(
            `A remote rename targeted "${path}", which already existed locally. ` +
              `Your local version was saved in "${CONFLICTS_FOLDER}".`
          );
        }
      },

      async removeLocal(path) {
        await vault.remove(path);
      },

      unreadableWarning: (count) => {
        return (
          `${count} note record(s) could not be decrypted and were skipped. ` +
          'Check that every device uses the same passphrase.'
        );
      },
    };
  }

  private attachmentsStrategy(cachedLocalNotes?: LocalFile[]): CollectionStrategy {
    const { pds, vault, masterKey } = this.opts;
    // Listed records and expected plaintext hashes this cycle, for pull-time verification.
    const recordByRkey = new Map<string, { record: AttachmentRecord; expectedHash: string }>();
    // Public state is derived: an attachment is public iff some public local
    // note embeds it. Toggling flips the content tag, which triggers a push.
    let publicPaths = new Set<string>();
    const isPublic = (contentTag: string) => contentTag.endsWith(':pub');
    return {
      collection: ATTACHMENT_COLLECTION,

      listLocal: async () => {
        const limit = await pds.getBlobLimit();
        const all = (await vault.readAllAttachments(limit))
          .map((f) => ({ ...f, path: f.path.normalize('NFC') }))
          .filter((f) => !f.path.startsWith(`${CONFLICTS_FOLDER}/`));
        const localNotes =
          cachedLocalNotes ??
          (await vault.readAll())
            .map((f) => ({ path: f.path.normalize('NFC'), content: f.content }))
            .filter((f) => !f.path.startsWith(`${CONFLICTS_FOLDER}/`));
        publicPaths = resolvePublicAttachments(
          localNotes,
          all.map((f) => f.path)
        );
        // Encrypted blob = plaintext + 16-byte MAC; public blobs have no MAC overhead.
        const skipped = all
          .filter((f) => f.size + (publicPaths.has(f.path) ? 0 : 16) > limit)
          .map((f) => f.path)
          .sort();
        this.lastSkippedPaths = skipped;
        if (skipped.length > 0) {
          this.opts.onWarning?.(
            `${skipped.length} file(s) too large for your PDS to store, not synced: ` +
              skipped.join(', ')
          );
        }
        const skippedSet = new Set(skipped);
        const kept = all.filter((f) => !skippedSet.has(f.path));
        return {
          files: kept.map((f) => ({
            path: f.path,
            content: `${f.hash}:${publicPaths.has(f.path) ? 'pub' : 'enc'}`,
          })),
          // Freeze skipped paths so a previously synced attachment that grows
          // past blobLimit is never deleted remotely or overwritten locally.
          frozenPaths: skipped,
        };
      },

      decryptRemote: async (rec) => {
        const value = rec.value as AttachmentRecord;
        this.checkFormatVersion(value);
        if (!value.meta || typeof value.meta !== 'object') {
          throw new Error('Malformed attachment record metadata');
        }
        if ('ciphertext' in value.meta) {
          const meta = await decryptAttachmentMeta(value.meta, masterKey);
          const safePath = this.validateRemotePath(meta.path);
          recordByRkey.set(rec.rkey, { record: value, expectedHash: meta.hash });
          return { path: safePath, content: `${meta.hash}:enc` };
        }
        if (typeof value.meta.path !== 'string' || typeof value.contentHash !== 'string') {
          throw new Error('Malformed plaintext attachment record');
        }
        const safePath = this.validateRemotePath(value.meta.path);
        recordByRkey.set(rec.rkey, { record: value, expectedHash: value.contentHash });
        return { path: safePath, content: `${value.contentHash}:pub` };
      },

      makeRecord: async (path, content) => {
        const bytes = await vault.readBinary(path);
        const mimeType = mimeFromPath(path);
        if (isPublic(content)) {
          const uploaded = await pds.uploadBlob(bytes, mimeType);
          return buildPlaintextAttachment({
            vault: this.opts.vaultRkey,
            path,
            mimeType,
            blob: uploaded.blob,
            contentHash: await sha256Hex(bytes),
            updatedAt: this.nowIso(),
          });
        }
        const enc = await encryptAttachment(bytes, { path, mimeType }, masterKey);
        const uploaded = await pds.uploadBlob(enc.blob, 'application/octet-stream');
        return buildEncryptedAttachment({
          vault: this.opts.vaultRkey,
          meta: enc.meta,
          blob: uploaded.blob,
          contentHash: await sha256Hex(enc.blob),
          updatedAt: this.nowIso(),
        });
      },

      preparePull: async (path, _content, rkey) => {
        const entry = recordByRkey.get(rkey);
        if (!entry) throw new Error(`no listed attachment record for ${rkey}`);
        const { record: value, expectedHash } = entry;
        const blobBytes = await pds.getBlob(blobRefString(value.blob));
        let bytes: Uint8Array;
        if ('ciphertext' in value.meta) {
          bytes = await decryptAttachmentBlob(value.meta, blobBytes, masterKey, expectedHash);
        } else {
          const actualHash = await sha256Hex(blobBytes);
          if (actualHash !== expectedHash) {
            throw new Error(`Attachment "${path}" blob hash mismatch`);
          }
          bytes = blobBytes;
        }
        return async () => {
          await vault.writeBinary(path, bytes);
        };
      },

      resolveMerge: async (op) => {
        // Binaries cannot merge: remote stands, local bytes are stashed.
        const bytes = await vault.readBinary(op.localPath);
        return {
          accept: true,
          onBeforeAccept: async () => {
            await vault.writeBinary(this.stashPath(op.path), bytes);
            this.opts.onWarning?.(
              `"${op.path}" was changed on two devices. The other device's version won; ` +
                `yours is saved in "${CONFLICTS_FOLDER}".`
            );
          },
        };
      },

      stashLocal: async (path) => {
        const bytes = await vault.readBinary(path);
        await vault.writeBinary(this.stashPath(path), bytes);
        this.opts.onWarning?.(
          `A remote rename targeted "${path}", which already existed locally. ` +
            `Your local version was saved in "${CONFLICTS_FOLDER}".`
        );
      },

      async removeLocal(path) {
        await vault.remove(path);
      },

      unreadableWarning: (count) => {
        return (
          `${count} attachment record(s) could not be decrypted and were skipped. ` +
          'Check that every device uses the same passphrase.'
        );
      },
    };
  }

  private foldersStrategy(cachedLocalFolders?: LocalFile[]): CollectionStrategy {
    const { vault, masterKey } = this.opts;
    return {
      collection: FOLDER_COLLECTION,
      disableContentRename: true,

      listLocal: async () => {
        if (cachedLocalFolders) return { files: cachedLocalFolders };
        const raw = (await vault.readAllFolders!())
          .map((p) => p.normalize('NFC').replace(/^\/+|\/+$/g, ''))
          .filter((p) => p.length > 0 && p !== CONFLICTS_FOLDER && !p.startsWith(`${CONFLICTS_FOLDER}/`));
        const unique = [...new Set(raw)];
        return { files: unique.map((path) => ({ path, content: 'dir' })) };
      },

      decryptRemote: async (rec) => {
        const value = rec.value as FolderRecord;
        this.checkFormatVersion(value);
        if (!value.meta || typeof value.meta !== 'object') {
          throw new Error('Malformed folder record metadata');
        }
        const rawPath =
          'ciphertext' in value.meta
            ? (await decryptFolder(value.meta, masterKey)).path
            : value.meta.path;
        if (typeof rawPath !== 'string') {
          throw new Error('Malformed folder record path');
        }
        const safePath = this.validateRemotePath(rawPath);
        return { path: safePath, content: 'dir' };
      },

      makeRecord: async (path) => {
        const meta = await encryptFolder({ path }, masterKey);
        return buildEncryptedFolder({
          vault: this.opts.vaultRkey,
          meta,
          updatedAt: this.nowIso(),
        });
      },

      preparePull: async (path) => {
        return async () => {
          await vault.createFolder!(path);
        };
      },

      resolveMerge: async () => {
        return { accept: true };
      },

      stashLocal: async () => {
        // Folders carry no file content to stash.
      },

      removeLocal: async (path) => {
        await vault.removeFolder!(path);
      },

      unreadableWarning: (count) => {
        return (
          `${count} folder record(s) could not be decrypted and were skipped. ` +
          'Check that every device uses the same passphrase.'
        );
      },
    };
  }

  /** Oversized paths found by the most recent sync (visible in settings). */
  lastSkippedPaths: string[] = [];

  private static localMatchesIndex(local: LocalFile[], indexed: IndexEntry[]): boolean {
    if (local.length !== indexed.length) return false;
    const byPath = new Map<string, IndexEntry>();
    for (const e of indexed) {
      if (e.remotePath && e.remotePath !== e.path) return false;
      byPath.set(e.path, e);
    }
    if (byPath.size !== indexed.length) return false;
    for (const f of local) {
      const e = byPath.get(f.path);
      if (!e || e.baseContent !== f.content) return false;
    }
    return true;
  }

  /** Returns true if a CAS conflict made the cycle dirty. */
  private async syncOnce(): Promise<boolean> {
    const forCollection = (entries: IndexEntry[], collection: string) =>
      entries.filter((e) => (e.collection ?? NOTE_COLLECTION) === collection);
    const otherThan = (entries: IndexEntry[], collection: string) =>
      entries.filter((e) => (e.collection ?? NOTE_COLLECTION) !== collection);

    const { vault } = this.opts;
    const supportsFolders = Boolean(
      !this.folderSyncDisabled && vault.readAllFolders && vault.createFolder && vault.removeFolder
    );

    this.stashSeq = 0;
    let entries = await this.opts.index.load();
    const rawRenames = (await vault.takeRenames?.()) ?? [];
    const renames = rawRenames.map((r) => ({
      from: r.from.normalize('NFC'),
      to: r.to.normalize('NFC'),
    }));
    if (renames.length > 0) {
      // Persist before any network work so the moves survive a failed cycle.
      entries = applyRenames(entries, renames);
      await this.opts.index.save(entries);
    }

    // Lightweight repo-head check: if neither the remote repo rev nor any
    // local note/attachment/folder changed since the last clean sync, skip all
    // listRecords calls, WASM decryption, and index writes completely.
    let revAtStart: string | null = null;
    if (this.opts.pds.getLatestCommit) {
      try {
        revAtStart = await this.opts.pds.getLatestCommit();
      } catch {
        // Non-standard PDS or transient error: fall through to normal listRecords.
        revAtStart = null;
      }
    }

    const noteEntries = forCollection(entries, NOTE_COLLECTION);
    const attachmentEntries = forCollection(entries, ATTACHMENT_COLLECTION);
    const folderEntries = forCollection(entries, FOLDER_COLLECTION);
    const localNotes = (await vault.readAll())
      .map((f) => ({ path: f.path.normalize('NFC'), content: f.content }))
      .filter((f) => !f.path.startsWith(`${CONFLICTS_FOLDER}/`));

    if (
      revAtStart !== null &&
      this.cursorState.lastRev === revAtStart &&
      this.cursorState.lastEntryCount === entries.length &&
      renames.length === 0 &&
      SyncEngine.localMatchesIndex(localNotes, noteEntries)
    ) {
      const attStrategy = this.attachmentsStrategy(localNotes);
      const { files: localAtts, frozenPaths: skippedAtts = [] } = await attStrategy.listLocal();
      if (skippedAtts.length === 0 && SyncEngine.localMatchesIndex(localAtts, attachmentEntries)) {
        if (!supportsFolders) return false;
        const { files: localFolders } = await this.foldersStrategy().listLocal();
        if (SyncEngine.localMatchesIndex(localFolders, folderEntries)) {
          return false;
        }
      }
    }

    // Fetch tombstones once per cycle and share across all collections.
    const allTombstones = (await this.opts.pds.listRecords(TOMBSTONE_COLLECTION)).filter(
      (t) => (t.value as TombstoneRecord).vault === this.opts.vaultRkey
    );

    const notesResult = await this.syncCollection(
      this.notesStrategy(localNotes),
      noteEntries,
      otherThan(entries, NOTE_COLLECTION),
      allTombstones
    );
    if (notesResult.dirty) {
      this.cursorState.lastRev = null;
      // Let notes converge before deriving attachment public/private state.
      return true;
    }

    // Only reload index / re-read local notes if the notes pass changed anything.
    let latestEntries = notesResult.indexMutated ? await this.opts.index.load() : entries;
    const attResult = await this.syncCollection(
      this.attachmentsStrategy(notesResult.localMutated ? undefined : localNotes),
      forCollection(latestEntries, ATTACHMENT_COLLECTION),
      otherThan(latestEntries, ATTACHMENT_COLLECTION),
      allTombstones
    );
    if (attResult.dirty) {
      this.cursorState.lastRev = null;
      return true;
    }

    let finalEntryCount = attResult.finalEntryCount;
    let totalRemoteWrites = notesResult.remoteWrites + attResult.remoteWrites;
    let hadUnreadable = notesResult.hadUnreadable || attResult.hadUnreadable;

    if (supportsFolders) {
      latestEntries = attResult.indexMutated ? await this.opts.index.load() : latestEntries;
      try {
        const folderResult = await this.syncCollection(
          this.foldersStrategy(),
          forCollection(latestEntries, FOLDER_COLLECTION),
          otherThan(latestEntries, FOLDER_COLLECTION),
          allTombstones
        );
        if (folderResult.dirty) {
          this.cursorState.lastRev = null;
          return true;
        }
        finalEntryCount = folderResult.finalEntryCount;
        totalRemoteWrites += folderResult.remoteWrites;
        hadUnreadable = hadUnreadable || folderResult.hadUnreadable;
      } catch (err) {
        if (isFolderScopeError(err)) {
          this.folderSyncDisabled = true;
          this.opts.onWarning?.(
            'Empty folder sync was skipped because your OAuth session does not have folder permissions yet. Notes and attachments still synced.'
          );
        } else {
          throw err;
        }
      }
    }

    if (
      revAtStart !== null &&
      totalRemoteWrites === 0 &&
      !hadUnreadable &&
      this.lastSkippedPaths.length === 0
    ) {
      this.cursorState.lastRev = revAtStart;
      this.cursorState.lastEntryCount = finalEntryCount;
    } else {
      // Remote writes occurred (or records were skipped/unreadable): clear
      // cached rev so the next sync verifies once against the new repo head.
      this.cursorState.lastRev = null;
      this.cursorState.lastEntryCount = -1;
    }
    return false;
  }

  /**
   * One reconcile-and-execute pass over a collection. `entries` are this
   * collection's index entries; `otherEntries` are preserved verbatim in
   * every save so passes never clobber each other.
   */
  private async syncCollection(
    strategy: CollectionStrategy,
    indexEntries: IndexEntry[],
    otherEntries: IndexEntry[],
    allTombstones: ListedRecord[]
  ): Promise<{
    dirty: boolean;
    indexMutated: boolean;
    localMutated: boolean;
    remoteWrites: number;
    hadUnreadable: boolean;
    finalEntryCount: number;
  }> {
    const { pds, index: store } = this.opts;

    let indexMutated = false;
    let localMutated = false;
    let remoteWrites = 0;

    const indexByRkey = new Map(indexEntries.map((e) => [e.rkey, e]));
    // One index entry per path: a newly indexed rkey supersedes whatever
    // previously owned that path (e.g. a canonicalization loser).
    const setEntry = (entry: IndexEntry) => {
      for (const [rkey, e] of indexByRkey) {
        if (e.path === entry.path && rkey !== entry.rkey) indexByRkey.delete(rkey);
      }
      indexByRkey.set(entry.rkey, { ...entry, collection: strategy.collection });
      indexMutated = true;
    };
    const deleteEntry = (rkey: string) => {
      if (indexByRkey.delete(rkey)) indexMutated = true;
    };
    const { files: local, frozenPaths: strategyFrozen = [] } = await strategy.listLocal();

    // Only this vault's records take part; other vaults on the same account
    // (or stale test data) are invisible.
    const records = (await pds.listRecords(strategy.collection)).filter(
      (r) => (r.value as { vault?: string }).vault === this.opts.vaultRkey
    );
    const tombstones = allTombstones.filter(
      (t) => (t.value as TombstoneRecord).collection === strategy.collection
    );
    const liveRkeys = new Set(records.map((r) => r.rkey));
    // Tombstones targeting a live record are stale (the note was resurrected).
    const tombstonesByTarget = new Map<string, ListedRecord[]>();
    for (const t of tombstones) {
      const target = (t.value as TombstoneRecord).target;
      if (liveRkeys.has(target)) continue;
      const list = tombstonesByTarget.get(target);
      if (list) list.push(t);
      else tombstonesByTarget.set(target, [t]);
    }

    const remote: RemoteNote[] = [];
    const unreadableRkeys = new Set<string>();
    let unsupportedVersionCount = 0;
    let unsafePathCount = 0;
    let decryptErrorCount = 0;
    for (const rec of records) {
      // CID-cache fast path: ATProto CIDs are cryptographic hashes of the
      // record, so an unchanged CID needs zero WASM decryption.
      const indexed = indexByRkey.get(rec.rkey);
      if (indexed && indexed.lastCid === rec.cid) {
        strategy.observeUnchangedRemote?.(rec);
        remote.push({
          rkey: rec.rkey,
          cid: rec.cid,
          path: indexed.remotePath ?? indexed.path,
          content: indexed.baseContent,
        });
        continue;
      }
      try {
        const payload = await strategy.decryptRemote(rec);
        remote.push({ rkey: rec.rkey, cid: rec.cid, path: payload.path, content: payload.content });
      } catch (err) {
        // Wrong key, unsupported future formatVersion, or unsafe path: freeze
        // everything related to it this cycle (never delete or overwrite).
        unreadableRkeys.add(rec.rkey);
        if (err instanceof UnsupportedFormatError) unsupportedVersionCount++;
        else if (err instanceof InvalidRemotePathError) unsafePathCount++;
        else decryptErrorCount++;
      }
    }
    if (decryptErrorCount > 0) {
      this.opts.onWarning?.(strategy.unreadableWarning(decryptErrorCount));
    }
    if (unsupportedVersionCount > 0) {
      this.opts.onWarning?.(
        `${unsupportedVersionCount} record(s) use a newer format version and were skipped. ` +
          'Please update ATProto Sync on this device.'
      );
    }
    if (unsafePathCount > 0) {
      this.opts.onWarning?.(
        `${unsafePathCount} remote record(s) had invalid or unsafe file paths and were skipped.`
      );
    }
    // Freeze: unreadable records and oversized local attachments sit out this
    // cycle so the reconciler cannot mistake them for creates or deletes.
    const frozenPaths = new Set<string>([
      ...strategyFrozen,
      ...indexEntries.filter((e) => unreadableRkeys.has(e.rkey)).map((e) => e.path),
    ]);
    const activeIndex = indexEntries.filter(
      (e) => !unreadableRkeys.has(e.rkey) && !frozenPaths.has(e.path)
    );
    const activeLocal = local.filter((f) => !frozenPaths.has(f.path));
    for (const [target, tombs] of tombstonesByTarget) {
      const entry = indexByRkey.get(target);
      if (!entry || unreadableRkeys.has(target) || frozenPaths.has(entry.path)) continue;
      remote.push({
        rkey: target,
        cid: tombs[0].cid,
        path: entry.path,
        content: entry.baseContent,
        deleted: true,
      });
    }

    const tombstonedRkeys = new Set(tombstonesByTarget.keys());
    const activeRemote = remote.filter((r) => !frozenPaths.has(r.path));
    const allOps = reconcile(activeLocal, activeRemote, activeIndex, {
      disableContentRename: strategy.disableContentRename,
    });
    let dirty = false;

    // Garbage-collect index entries deleted on both sides (tombstoned remotely
    // and missing locally) so their baseContent does not leak in the index forever.
    const activeLocalPaths = new Set(activeLocal.map((f) => f.path));
    for (const e of activeIndex) {
      if (tombstonedRkeys.has(e.rkey) && !activeLocalPaths.has(e.path)) {
        deleteEntry(e.rkey);
      }
    }

    const batchSize = this.opts.batchSize ?? 10;
    const delayMs = this.opts.interBatchDelayMs ?? 0;
    const total = allOps.length;
    let done = 0;
    let burst = 0;
    const progress = async (count: number) => {
      done += count;
      burst += count;
      this.opts.onProgress?.(done, total);
      if (burst >= batchSize && done < total) {
        burst = 0;
        if (delayMs > 0) await sleep(delayMs);
      }
    };

    // Creates are order-independent of the other ops (paths are disjoint), so
    // they run as atomic batches; remaining ops execute in phased order
    // (deleteLocal deepest-first -> stashConflict -> merge -> pull/push/adopt/deleteRemote).
    const creates = allOps.filter((op) => op.kind === 'pushCreate');
    const ops = allOps
      .filter((op) => op.kind !== 'pushCreate')
      .sort((a, b) => {
        const phaseDiff = opPhase(a) - opPhase(b);
        if (phaseDiff !== 0) return phaseDiff;
        if (a.kind === 'deleteLocal' && b.kind === 'deleteLocal') {
          return b.path.split('/').length - a.path.split('/').length;
        }
        return 0;
      });

    // Track paths written during this cycle so swap/chain renames never unlink
    // a file that an earlier op in the same cycle just wrote.
    const writtenPaths = new Set<string>();
    const writtenPathsLower = new Set<string>();
    const markWritten = (p: string) => {
      writtenPaths.add(p);
      writtenPathsLower.add(p.toLowerCase());
      localMutated = true;
    };
    const isWritten = (p: string) => writtenPaths.has(p) || writtenPathsLower.has(p.toLowerCase());
    const recordRemoteWrite = (collection: string, rkey: string) => {
      remoteWrites++;
      this.lastPushedPaths.push(`${collection}/${rkey}`);
    };

    try {
      for (let i = 0; i < creates.length; i += batchSize) {
        const chunk = creates.slice(i, i + batchSize);
        try {
          if (pds.applyCreates) {
            const writes = await Promise.all(
              chunk.map(async (op) => ({
                collection: strategy.collection,
                rkey: this.newRkey(),
                value: await strategy.makeRecord(op.path, op.content),
              }))
            );
            const results = await pds.applyCreates(writes);
            chunk.forEach((op, j) => {
              recordRemoteWrite(strategy.collection, writes[j].rkey);
              setEntry({
                path: op.path,
                rkey: writes[j].rkey,
                baseContent: op.content,
                lastCid: results[j].cid,
              });
            });
          } else {
            for (const op of chunk) {
              const rkey = this.newRkey();
              const { cid } = await pds.putRecord(
                strategy.collection,
                rkey,
                await strategy.makeRecord(op.path, op.content),
                null
              );
              recordRemoteWrite(strategy.collection, rkey);
              setEntry({ path: op.path, rkey, baseContent: op.content, lastCid: cid });
            }
          }
        } catch (err) {
          if (err instanceof CasError) {
            dirty = true;
          } else {
            throw err;
          }
        }
        await progress(chunk.length);
      }

      for (const op of ops) {
        try {
          switch (op.kind) {
            case 'stashConflict': {
              await strategy.stashLocal(op.path);
              localMutated = true;
              break;
            }
            case 'push': {
              // A push onto a tombstoned rkey recreates the record (edit wins over delete).
              const resurrect = tombstonedRkeys.has(op.rkey);
              const { cid } = await pds.putRecord(
                strategy.collection,
                op.rkey,
                await strategy.makeRecord(op.path, op.content, op.rkey),
                resurrect ? null : op.swapCid
              );
              recordRemoteWrite(strategy.collection, op.rkey);
              if (resurrect) {
                for (const tomb of tombstonesByTarget.get(op.rkey) ?? []) {
                  await pds.deleteRecord(TOMBSTONE_COLLECTION, tomb.rkey).catch(() => {});
                  recordRemoteWrite(TOMBSTONE_COLLECTION, tomb.rkey);
                }
              }
              setEntry({
                path: op.path,
                rkey: op.rkey,
                baseContent: op.content,
                lastCid: cid,
              });
              break;
            }
            case 'pull':
            case 'pullCreate': {
              const previous = indexByRkey.get(op.rkey);
              const commitPull = await strategy.preparePull(op.path, op.content, op.rkey);
              const isRemoteRename = Boolean(previous && previous.path !== op.path);
              const isCaseOnlyRename = Boolean(
                isRemoteRename && previous!.path.toLowerCase() === op.path.toLowerCase()
              );
              if (isCaseOnlyRename && !isWritten(previous!.path)) {
                // Remove old-case entry first so case-insensitive filesystems
                // (macOS APFS / Windows NTFS) recreate with the new casing and
                // do not delete the freshly written file afterwards.
                await strategy.removeLocal(previous!.path);
                localMutated = true;
              }
              await commitPull();
              markWritten(op.path);
              if (isRemoteRename && !isCaseOnlyRename && !isWritten(previous!.path)) {
                await strategy.removeLocal(previous!.path); // renamed remotely
                localMutated = true;
              }
              // Preserve pending local rename (remotePath) if this pull is the
              // first half of local-move + remote-edit (followed by push).
              const keepRemotePath =
                previous?.remotePath && previous.path === op.path && previous.remotePath !== op.path
                  ? previous.remotePath
                  : undefined;
              setEntry({
                path: op.path,
                rkey: op.rkey,
                baseContent: op.content,
                lastCid: op.cid,
                ...(keepRemotePath ? { remotePath: keepRemotePath } : {}),
              });
              break;
            }
            case 'merge': {
              const resolution = await strategy.resolveMerge(op);
              const isRemoteRename = op.localPath !== op.path;
              const isCaseOnlyRename =
                isRemoteRename && op.localPath.toLowerCase() === op.path.toLowerCase();
              if ('push' in resolution) {
                const { cid } = await pds.putRecord(
                  strategy.collection,
                  op.rkey,
                  await strategy.makeRecord(op.path, resolution.push, op.rkey),
                  op.swapCid
                );
                recordRemoteWrite(strategy.collection, op.rkey);
                await resolution.onCommitted?.();
                const commitPull = await strategy.preparePull(op.path, resolution.push, op.rkey);
                if (isCaseOnlyRename && !isWritten(op.localPath)) {
                  await strategy.removeLocal(op.localPath);
                  localMutated = true;
                }
                await commitPull();
                markWritten(op.path);
                setEntry({
                  path: op.path,
                  rkey: op.rkey,
                  baseContent: resolution.push,
                  lastCid: cid,
                });
              } else {
                // Remote side stands as-is; prepare (download/decrypt/verify) before
                // stashing or mutating local files.
                const commitPull = await strategy.preparePull(op.path, op.remote, op.rkey);
                await resolution.onBeforeAccept?.();
                if (isCaseOnlyRename && !isWritten(op.localPath)) {
                  await strategy.removeLocal(op.localPath);
                  localMutated = true;
                }
                await commitPull();
                markWritten(op.path);
                setEntry({
                  path: op.path,
                  rkey: op.rkey,
                  baseContent: op.remote,
                  lastCid: op.swapCid,
                });
              }
              if (isRemoteRename && !isCaseOnlyRename && !isWritten(op.localPath)) {
                await strategy.removeLocal(op.localPath); // renamed remotely
                localMutated = true;
              }
              break;
            }
            case 'deleteRemote': {
              // Write tombstone BEFORE deleting the record so a crash in between
              // cannot cause zombie resurrection (liveRkeys ignores tombstones
              // while the target record still exists). Skip tombstones for
              // canonicalization duplicate cleanup.
              let tombRkey: string | null = null;
              if (!op.noTombstone) {
                tombRkey = this.newRkey();
                const tombstone: TombstoneRecord = {
                  $type: 'app.notesky.tombstone',
                  vault: this.opts.vaultRkey,
                  target: op.rkey,
                  collection: strategy.collection,
                  deletedAt: this.nowIso(),
                };
                await pds.putRecord(TOMBSTONE_COLLECTION, tombRkey, tombstone, null);
              }
              try {
                await pds.deleteRecord(strategy.collection, op.rkey, op.swapCid);
              } catch (err) {
                if (tombRkey) {
                  await pds.deleteRecord(TOMBSTONE_COLLECTION, tombRkey).catch(() => {});
                }
                throw err;
              }
              if (tombRkey) recordRemoteWrite(TOMBSTONE_COLLECTION, tombRkey);
              recordRemoteWrite(strategy.collection, op.rkey);
              deleteEntry(op.rkey);
              break;
            }
            case 'deleteLocal': {
              if (!isWritten(op.path)) {
                await strategy.removeLocal(op.path);
                localMutated = true;
              }
              deleteEntry(op.rkey);
              break;
            }
            case 'adopt': {
              // Local and remote already agree: re-bind the index, no I/O.
              setEntry({
                path: op.path,
                rkey: op.rkey,
                baseContent: op.content,
                lastCid: op.cid,
              });
              break;
            }
          }
        } catch (err) {
          if (err instanceof CasError) {
            dirty = true; // lost a race; the re-run sees fresh cids
          } else {
            throw err;
          }
        }
        await progress(1);
      }
    } finally {
      // Persist only when the index actually changed (avoids rewriting multi-MB
      // IndexedDB / index.json twice on every idle sync).
      if (indexMutated) {
        await store.save([...otherEntries, ...indexByRkey.values()]);
      }
    }
    return {
      dirty,
      indexMutated,
      localMutated,
      remoteWrites,
      hadUnreadable: unreadableRkeys.size > 0,
      finalEntryCount: otherEntries.length + indexByRkey.size,
    };
  }

  private async encryptToRecord(
    path: string,
    content: string,
    existingCreatedAt?: string
  ): Promise<NoteRecord> {
    const now = this.nowIso();
    if (isPublicNote(content)) {
      // The frontmatter flag is the source of truth: publish plaintext.
      return buildPlaintextNote({
        vault: this.opts.vaultRkey,
        path,
        text: content,
        slug: getPublicSlug(content),
        createdAt: existingCreatedAt ?? now,
        updatedAt: now,
      });
    }
    const title = (path.split('/').pop() ?? path).replace(/\.md$/i, '');
    const encrypted = await encryptNote({ path, title, body: content }, this.opts.masterKey);
    return buildEncryptedNote({
      vault: this.opts.vaultRkey,
      content: encrypted,
      updatedAt: now,
    });
  }
}
