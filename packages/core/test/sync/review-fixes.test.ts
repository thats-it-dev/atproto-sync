import { describe, it, expect } from 'vitest';
import { FakePds } from '../../src/sync/fake-pds';
import { SyncEngine, VaultAdapter } from '../../src/sync/engine';
import { merge3 } from '../../src/sync/merge';
import { isIgnored } from '../../src/sync/ignore';
import { validateVaultPath, isSafeVaultPath } from '../../src/sync/path-safety';
import {
  ATTACHMENT_COLLECTION,
  NOTE_COLLECTION,
  TOMBSTONE_COLLECTION,
  buildPlaintextAttachment,
  buildPlaintextNote,
  generateTid,
  sha256Hex,
} from '../../src/lexicon/build';
import { deriveMasterKey, validateKdfParams } from '../../src/crypto/keys';
import { encryptAttachment } from '../../src/crypto/attachment';
import {
  extractEmbedTargets,
  getPublicSlug,
  isPublicNote,
  removePublicFlag,
  setPublicFlag,
  validateSlug,
} from '../../src/publish/frontmatter';
import { mimeFromPath, resolvePublicAttachments } from '../../src/publish/cascade';
import { FakeIndexStore, FakeVault, makeEngine } from './helpers';

const MASTER = new Uint8Array(32).fill(7);

/** Case-insensitive VaultAdapter simulating macOS APFS / Windows NTFS. */
class CaseInsensitiveVault extends FakeVault {
  private actualCase = new Map<string, string>();

  private canonical(p: string): string | undefined {
    return this.actualCase.get(p.toLowerCase());
  }

  override async write(path: string, content: string): Promise<void> {
    const existing = this.canonical(path);
    const key = existing ?? path;
    this.actualCase.set(path.toLowerCase(), key);
    await super.write(key, content);
  }

  override async remove(path: string): Promise<void> {
    const existing = this.canonical(path);
    if (existing) {
      this.actualCase.delete(path.toLowerCase());
      await super.remove(existing);
    }
  }
}

describe('core sync review regression tests', () => {
  it('C1: case-only remote rename preserves file on case-insensitive filesystem', async () => {
    const pds = new FakePds();
    const a = makeEngine(pds, MASTER);
    const bVault = new CaseInsensitiveVault();
    const bIndex = new FakeIndexStore();
    const bEngine = new SyncEngine({ pds, vault: bVault, index: bIndex, masterKey: MASTER, vaultRkey: 'test-vault' });

    await a.vault.write('Note.md', 'hello world');
    await a.engine.sync();
    await bEngine.sync();
    expect(bVault.files.get('Note.md')).toBe('hello world');

    // Device A renames Note.md -> note.md (case-only)
    await a.vault.remove('Note.md');
    await a.vault.write('note.md', 'hello world');
    await a.engine.sync();

    // Device B pulls on case-insensitive FS: must not delete the file!
    await bEngine.sync();
    expect(bVault.files.get('note.md')).toBe('hello world');
    expect(bVault.files.has('Note.md')).toBe(false);

    // Subsequent syncs must not delete the remote record
    await bEngine.sync();
    await a.engine.sync();
    expect((await pds.listRecords(NOTE_COLLECTION)).length).toBe(1);
    expect(a.vault.files.get('note.md')).toBe('hello world');
  });

  it('C2: canonicalization of duplicate remote records preserves losing device content via merge/stash', async () => {
    const pds = new FakePds();
    const a = makeEngine(pds, MASTER);
    const b = makeEngine(pds, MASTER);

    // Simulate concurrent creates before either sees the other (both pushCreate)
    await a.vault.write('diary.md', 'A entry');
    await a.engine.sync();
    // Inject a second live record at the same path owned by B's index (higher rkey so A wins)
    await b.vault.write('diary.md', 'B entry');
    const bRkey = 'z999999999999';
    const bRec = await buildPlaintextNote({
      vault: 'test-vault',
      path: 'diary.md',
      text: 'B entry',
      createdAt: '2026-08-16T00:00:00Z',
      updatedAt: '2026-08-16T00:00:00Z',
    });
    const { cid: bCid } = await pds.putRecord(NOTE_COLLECTION, bRkey, bRec, null);
    await b.index.save([{ path: 'diary.md', rkey: bRkey, baseContent: 'B entry', lastCid: bCid }]);

    // Device A canonicalizes (deletes loser without tombstoning)
    await a.engine.sync();
    expect((await pds.listRecords(TOMBSTONE_COLLECTION)).length).toBe(0);

    // Device B syncs: must NOT delete its local copy silently; must stash conflict
    await b.engine.sync();
    const stashes = [...b.vault.files.entries()].filter(([p]) => p.startsWith('Sync Conflicts/'));
    expect(stashes.length).toBe(1);
    expect(stashes[0][1]).toBe('B entry');
    expect(b.vault.files.get('diary.md')).toBe('A entry');
  });

  it('C3: synced attachment growing past blobLimit is frozen, never deleted remotely', async () => {
    const pds = new FakePds({ blobLimit: 100 });
    const a = makeEngine(pds, MASTER);
    const b = makeEngine(pds, MASTER);

    await a.vault.writeBinary('doc.bin', new Uint8Array(50).fill(1));
    await a.engine.sync();
    await b.engine.sync();
    expect(b.vault.binaries.get('doc.bin')?.length).toBe(50);

    // File grows past 100 bytes on A
    await a.vault.writeBinary('doc.bin', new Uint8Array(200).fill(2));
    await a.engine.sync();

    // Remote record must still exist and B must keep its copy
    expect((await pds.listRecords(ATTACHMENT_COLLECTION)).length).toBe(1);
    expect((await pds.listRecords(TOMBSTONE_COLLECTION)).length).toBe(0);
    await b.engine.sync();
    expect(b.vault.binaries.get('doc.bin')?.length).toBe(50);
    // A's local 200-byte file must not be overwritten either
    expect(a.vault.binaries.get('doc.bin')?.length).toBe(200);
  });

  it('C4: swap renames (a <-> b) and delete+rename preserve all files', async () => {
    const pds = new FakePds();
    const a = makeEngine(pds, MASTER);
    const b = makeEngine(pds, MASTER);

    await a.vault.write('a.md', 'content A');
    await a.vault.write('b.md', 'content B');
    await a.engine.sync();
    await b.engine.sync();

    // Swap a.md <-> b.md on Device A via rename hints
    await a.vault.rename('a.md', 'tmp.md');
    await a.vault.rename('b.md', 'a.md');
    await a.vault.rename('tmp.md', 'b.md');
    await a.engine.sync();

    // Device B pulls swap: neither file may be lost!
    await b.engine.sync();
    expect(b.vault.files.get('a.md')).toBe('content B');
    expect(b.vault.files.get('b.md')).toBe('content A');

    // Delete a.md and rename b.md -> a.md on A in one cycle
    await a.vault.remove('a.md');
    await a.vault.rename('b.md', 'a.md');
    await a.engine.sync();

    await b.engine.sync();
    expect(b.vault.files.get('a.md')).toBe('content A');
    expect(b.vault.files.has('b.md')).toBe(false);
    await b.engine.sync();
    expect((await pds.listRecords(NOTE_COLLECTION)).length).toBe(1);
  });

  it('C4: remote rename colliding with unindexed local create stashes the local file instead of destroying it', async () => {
    const pds = new FakePds();
    const a = makeEngine(pds, MASTER);
    const b = makeEngine(pds, MASTER);

    await a.vault.write('a.md', 'original A');
    await a.engine.sync();
    await b.engine.sync();

    // A renames a.md -> b.md
    await a.vault.rename('a.md', 'b.md');
    await a.engine.sync();

    // Before syncing, B creates a brand-new local b.md
    await b.vault.write('b.md', 'B brand new note');
    await b.engine.sync();

    expect(b.vault.files.get('b.md')).toBe('original A');
    expect(b.vault.files.has('a.md')).toBe(false);
    const stashes = [...b.vault.files.entries()].filter(([p]) => p.startsWith('Sync Conflicts/'));
    expect(stashes.length).toBe(1);
    expect(stashes[0][1]).toBe('B brand new note');
  });

  it('C5: remote records with unsafe paths (traversal, .git, .atpsync, .obsidian, Sync Conflicts) are rejected and frozen', async () => {
    const pds = new FakePds();
    const warnings: string[] = [];
    const a = makeEngine(pds, MASTER, { onWarning: (m) => warnings.push(m) });

    for (const badPath of ['../evil.md', '.git/hooks/post-checkout', '.atpsync/index.json', '.obsidian/plugins/x.js', 'Sync Conflicts/fake.md']) {
      const rec = await buildPlaintextNote({
        vault: 'test-vault',
        path: badPath,
        text: 'pwned',
        createdAt: '2026-08-16T00:00:00Z',
        updatedAt: '2026-08-16T00:00:00Z',
      });
      await pds.putRecord(NOTE_COLLECTION, generateTid(), rec, null);
    }

    await a.engine.sync();
    expect(a.vault.files.size).toBe(0);
    expect(warnings.some((w) => /invalid or unsafe file paths/i.test(w))).toBe(true);
  });

  it('H2: attachment pull rejects tampered plaintext or swapped encrypted blobs via hash verification', async () => {
    const pds = new FakePds();
    const a = makeEngine(pds, MASTER);
    const { blob } = await pds.uploadBlob(new Uint8Array([9, 9, 9]), 'image/png');
    const rec = await buildPlaintextAttachment({
      vault: 'test-vault',
      path: 'pic.png',
      mimeType: 'image/png',
      blob,
      contentHash: await sha256Hex(new Uint8Array([1, 2, 3])), // wrong hash!
      updatedAt: '2026-08-16T00:00:00Z',
    });
    await pds.putRecord(ATTACHMENT_COLLECTION, generateTid(), rec, null);

    await expect(a.engine.sync()).rejects.toThrow(/hash mismatch/i);
    expect(a.vault.binaries.has('pic.png')).toBe(false);

    // Also verify encrypted attachment blob-for-meta substitution fails hash check
    const pds2 = new FakePds();
    const b = makeEngine(pds2, MASTER);
    const enc = await encryptAttachment(new Uint8Array([1, 2, 3]), { path: 'secret.bin', mimeType: 'application/octet-stream' }, MASTER);
    // Replace blob with meta ciphertext and blobNonce with metaNonce
    const sodium = (await import('libsodium-wrappers-sumo')).default;
    await sodium.ready;
    const metaBytes = sodium.from_base64(enc.meta.ciphertext, sodium.base64_variants.URLSAFE_NO_PADDING);
    const uploadedSwap = await pds2.uploadBlob(metaBytes, 'application/octet-stream');
    await pds2.putRecord(ATTACHMENT_COLLECTION, generateTid(), {
      $type: 'app.notesky.attachment',
      vault: 'test-vault',
      formatVersion: 1,
      updatedAt: '2026-08-16T00:00:00Z',
      contentHash: await sha256Hex(metaBytes),
      blob: uploadedSwap.blob,
      meta: { ...enc.meta, blobNonce: enc.meta.metaNonce },
    }, null);
    await expect(b.engine.sync()).rejects.toThrow(/hash mismatch/i);
    expect(b.vault.binaries.has('secret.bin')).toBe(false);
  });

  it('H3: generateTid produces strict 13-char ATProto TIDs and monotonic ordering', () => {
    const tidRe = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;
    let prev = '';
    for (let i = 0; i < 50; i++) {
      const tid = generateTid();
      expect(tid).toMatch(tidRe);
      if (prev) expect(tid > prev).toBe(true);
      prev = tid;
    }
  });

  it('H4: validateKdfParams & deriveMasterKey reject out-of-bounds KDF params', async () => {
    const salt = new Uint8Array(16).fill(1);
    expect(() => validateKdfParams({ alg: 'scrypt', opsLimit: 2, memLimit: 32 * 1024 * 1024 }, salt)).toThrow(/algorithm/i);
    await expect(deriveMasterKey('pass', salt, { opsLimit: 999, memLimit: 32 * 1024 * 1024 })).rejects.toThrow(/opsLimit/i);
    await expect(deriveMasterKey('pass', salt, { opsLimit: 2, memLimit: 2 * 1024 * 1024 * 1024 })).rejects.toThrow(/memLimit/i);
    await expect(deriveMasterKey('pass', new Uint8Array(8), { opsLimit: 2, memLimit: 32 * 1024 * 1024 })).rejects.toThrow(/salt/i);
  });

  it('H5: local move + remote edit preserves remotePath when push fails after pull', async () => {
    const pds = new FakePds();
    const a = makeEngine(pds, MASTER);
    const b = makeEngine(pds, MASTER);

    await a.vault.write('old.md', 'v1');
    await a.engine.sync();
    await b.engine.sync();

    // B edits remotely
    await b.vault.write('old.md', 'v2 from B');
    await b.engine.sync();

    // A moves old.md -> new.md locally without editing
    await a.vault.rename('old.md', 'new.md');

    // Inject one transient network error on A's putRecord
    let failOnce = true;
    const flakyPds = new Proxy(pds, {
      get(target, prop, receiver) {
        if (prop === 'putRecord') {
          return async (...args: Parameters<FakePds['putRecord']>) => {
            if (failOnce) {
              failOnce = false;
              throw new Error('transient network failure');
            }
            return target.putRecord(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const aFlaky = new SyncEngine({ pds: flakyPds, vault: a.vault, index: a.index, masterKey: MASTER, vaultRkey: 'test-vault' });
    await expect(aFlaky.sync()).rejects.toThrow(/transient network failure/);

    // Retry must STILL push the rename to new.md!
    await aFlaky.sync();
    await b.engine.sync();
    expect(b.vault.files.get('new.md')).toBe('v2 from B');
    expect(b.vault.files.has('old.md')).toBe(false);
  });

  it('H7: merge3 flags incompatible overlapping edits and simultaneous creates as conflicts', () => {
    const numConflict = merge3('Total: $100\n', 'Total: $200\n', 'Total: $300\n');
    expect(numConflict.clean).toBe(false);
    expect(numConflict.merged).toBe('Total: $300\n');

    const simCreate = merge3('', 'local note', 'remote note');
    expect(simCreate.clean).toBe(false);
    expect(simCreate.merged).toBe('remote note');
  });

  it('H9 & H13: frontmatter handles CRLF, BOM, mid-line ---, preserves slug, and rejects injected slugs', () => {
    const crlf = '---\r\ntitle: A --- B\r\nnotesky_public: true # inline comment\r\nnotesky_slug: "my-post"\r\n---\r\n\r\nBody\r\n';
    expect(isPublicNote(crlf)).toBe(true);
    expect(getPublicSlug(crlf)).toBe('my-post');

    const rep = setPublicFlag(crlf);
    expect(rep).toContain('notesky_slug: my-post');
    expect(rep).toContain('\r\n');

    const unpub = removePublicFlag(crlf);
    expect(isPublicNote(unpub)).toBe(false);
    expect(unpub).toContain('title: A --- B');

    const bom = '\uFEFF---\nnotesky_public: true\n---\n\nHi\n';
    expect(isPublicNote(bom)).toBe(true);

    expect(() => validateSlug('ok\n---\ninjected')).toThrow(/invalid slug/i);
    expect(() => setPublicFlag('Hi', 'bad slug!')).toThrow(/invalid slug/i);
  });

  it('H10: cascade never publishes private attachments via code blocks, comments, //urls, or missing explicit paths', () => {
    const note = {
      path: 'blog/post.md',
      content: [
        '---',
        'notesky_public: true',
        '---',
        '',
        '```md',
        '![[secret-in-fence.png]]',
        '```',
        'Inline `![[secret-inline.png]]` and %% ![[secret-comment.png]] %% and <!-- ![[secret-html.png]] -->',
        '![cdn](//cdn.example.com/logo.png)',
        '![missing explicit](blog/missing.png)',
        '![valid relative](./pic.png "caption")',
        '![[doc.pdf#page=2|Doc]]',
        '![encoded](img/my%20pic_(1).png)',
      ].join('\n'),
    };
    const targets = extractEmbedTargets(note.content);
    expect(targets).toEqual(['doc.pdf', 'blog/missing.png', './pic.png', 'img/my pic_(1).png']);

    const pub = resolvePublicAttachments(
      [note],
      [
        'Private/secret-in-fence.png',
        'Private/secret-inline.png',
        'Private/secret-comment.png',
        'Private/secret-html.png',
        'Private/logo.png',
        'Private/missing.png',
        'blog/pic.png',
        'docs/doc.pdf',
        'img/my pic_(1).png',
      ]
    );
    expect(pub).toEqual(new Set(['blog/pic.png', 'docs/doc.pdf', 'img/my pic_(1).png']));
    expect(mimeFromPath('png')).toBe('application/octet-stream');
    expect(mimeFromPath('dir.png/file')).toBe('application/octet-stream');
  });

  it('M4 & Low: future formatVersion warns distinctly; ignore **/ matches root; path-safety allows ..notes.md', async () => {
    expect(isIgnored('tmp-1.md', ['**/tmp-*.md'])).toBe(true);
    expect(isIgnored('a/b/tmp-1.md', ['**/tmp-*.md'])).toBe(true);
    expect(isIgnored('Private/a.md', ['/Private'])).toBe(true);

    expect(validateVaultPath('..notes.md')).toBe('..notes.md');
    expect(isSafeVaultPath('../escape.md')).toBe(false);
    expect(isSafeVaultPath('a\\b.md')).toBe(false);

    const pds = new FakePds();
    const warnings: string[] = [];
    const a = makeEngine(pds, MASTER, { onWarning: (m) => warnings.push(m) });
    await pds.putRecord(NOTE_COLLECTION, generateTid(), {
      $type: 'app.notesky.note',
      vault: 'test-vault',
      formatVersion: 99,
      updatedAt: '2026-08-16T00:00:00Z',
      contentHash: '0'.repeat(64),
      content: { path: 'future.md', title: 'future', slug: 'future', text: 'hi', createdAt: '', updatedAt: '' },
    }, null);
    await a.engine.sync();
    expect(warnings.some((w) => /newer format version/i.test(w))).toBe(true);
    expect(a.vault.files.size).toBe(0);
  });

  it('M1: SyncEngine passes maxBytes to readAllAttachments so adapters skip hashing huge files', async () => {
    const pds = new FakePds({ blobLimit: 1024 });
    let seenMaxBytes: number | undefined;
    const baseVault = new FakeVault();
    const spyVault: VaultAdapter = {
      readAll: () => baseVault.readAll(),
      write: (p, c) => baseVault.write(p, c),
      remove: (p) => baseVault.remove(p),
      readAllAttachments: (maxBytes) => {
        seenMaxBytes = maxBytes;
        return baseVault.readAllAttachments();
      },
      readBinary: (p) => baseVault.readBinary(p),
      writeBinary: (p, b) => baseVault.writeBinary(p, b),
    };
    const engine = new SyncEngine({ pds, vault: spyVault, index: new FakeIndexStore(), masterKey: MASTER, vaultRkey: 'test-vault' });
    await engine.sync();
    expect(seenMaxBytes).toBe(1024);
  });

  it('Battery: idle polls take the getLatestCommit fast path (0 listRecords, 0 index saves, 1 readAll)', async () => {
    const pds = new FakePds();
    let listCalls = 0;
    let commitCalls = 0;
    const spyPds = new Proxy(pds, {
      get(target, prop, receiver) {
        if (prop === 'listRecords') {
          return async (col: string) => {
            listCalls++;
            return target.listRecords(col);
          };
        }
        if (prop === 'getLatestCommit') {
          return async () => {
            commitCalls++;
            return target.getLatestCommit();
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const vault = new FakeVault();
    let readAllCalls = 0;
    const origReadAll = vault.readAll.bind(vault);
    vault.readAll = async () => {
      readAllCalls++;
      return origReadAll();
    };
    const index = new FakeIndexStore();
    let saveCalls = 0;
    const origSave = index.save.bind(index);
    index.save = async (entries) => {
      saveCalls++;
      return origSave(entries);
    };

    const engine = new SyncEngine({ pds: spyPds, vault, index, masterKey: MASTER, vaultRkey: 'test-vault' });
    await vault.write('note.md', 'hello');
    await engine.sync(); // pushCreate -> records lastPushedPaths
    expect(engine.lastPushedPaths.length).toBe(1);

    // First clean read sync caches revAtStart (0 index saves, 1 readAll)
    listCalls = 0;
    saveCalls = 0;
    readAllCalls = 0;
    await engine.sync();
    expect(saveCalls).toBe(0);
    expect(readAllCalls).toBe(1);

    // Subsequent idle polls hit getLatestCommit fast path: 0 listRecords, 0 saves!
    listCalls = 0;
    saveCalls = 0;
    commitCalls = 0;
    readAllCalls = 0;
    await engine.sync();
    expect(commitCalls).toBe(1);
    expect(listCalls).toBe(0);
    expect(saveCalls).toBe(0);
    expect(readAllCalls).toBe(1);

    // A remote edit bumps rev -> engine detects it and pulls the update!
    const other = makeEngine(pds, MASTER);
    await other.engine.sync();
    await other.vault.write('note.md', 'updated remotely');
    await other.engine.sync();

    listCalls = 0;
    await engine.sync();
    expect(listCalls).toBeGreaterThan(0);
    expect(vault.files.get('note.md')).toBe('updated remotely');
  });

  it('Folders: empty folder create, nested delete, move-all-out + delete, and non-empty safety across two devices', async () => {
    class FolderAwareVault extends FakeVault {
      folders = new Set<string>();

      private ensureParents(p: string) {
        const parts = p.split('/');
        for (let i = 1; i < parts.length; i++) {
          this.folders.add(parts.slice(0, i).join('/'));
        }
      }

      override async write(path: string, content: string): Promise<void> {
        this.ensureParents(path);
        await super.write(path, content);
      }

      async readAllFolders(): Promise<string[]> {
        return [...this.folders];
      }

      async createFolder(path: string): Promise<void> {
        this.ensureParents(path);
        this.folders.add(path);
      }

      async removeFolder(path: string): Promise<void> {
        const prefix = `${path}/`;
        const hasChild =
          [...this.files.keys()].some((p) => p.startsWith(prefix)) ||
          [...this.binaries.keys()].some((p) => p.startsWith(prefix)) ||
          [...this.folders].some((f) => f.startsWith(prefix));
        if (!hasChild) this.folders.delete(path);
      }
    }

    const pds = new FakePds();
    const vA = new FolderAwareVault();
    const vB = new FolderAwareVault();
    const eA = new SyncEngine({ pds, vault: vA, index: new FakeIndexStore(), masterKey: MASTER, vaultRkey: 'test-vault' });
    const eB = new SyncEngine({ pds, vault: vB, index: new FakeIndexStore(), masterKey: MASTER, vaultRkey: 'test-vault' });

    // 1. Empty folder + nested empty subfolder sync from A -> B
    await vA.createFolder('index-inbox/sub');
    await vA.write('index-inbox/n1.md', 'note 1');
    await eA.sync();
    await eB.sync();
    expect(vB.folders.has('index-inbox')).toBe(true);
    expect(vB.folders.has('index-inbox/sub')).toBe(true);
    expect(vB.files.get('index-inbox/n1.md')).toBe('note 1');

    // 2. Move note out to inbox/index/ and delete index-inbox/sub + index-inbox on A
    await vA.rename('index-inbox/n1.md', 'inbox/index/n1.md');
    await vA.createFolder('inbox/index');
    await vA.removeFolder('index-inbox/sub');
    await vA.removeFolder('index-inbox');
    await eA.sync();
    await eB.sync();
    expect(vB.files.get('inbox/index/n1.md')).toBe('note 1');
    expect(vB.folders.has('inbox/index')).toBe(true);
    expect(vB.folders.has('index-inbox/sub')).toBe(false);
    expect(vB.folders.has('index-inbox')).toBe(false);

    // 3. Safety: if A deletes a folder while B creates a new note inside it, B keeps its folder & note
    await vA.createFolder('shared');
    await eA.sync();
    await eB.sync();
    await vA.removeFolder('shared');
    await vB.write('shared/keep.md', 'important');
    await eA.sync();
    await eB.sync();
    expect(vB.files.get('shared/keep.md')).toBe('important');
    expect(vB.folders.has('shared')).toBe(true);
  });

  it('Folders: gracefully skips folder sync on 403 InsufficientScope without breaking note sync', async () => {
    const pds = new FakePds();
    const scopedPds = new Proxy(pds, {
      get(target, prop, receiver) {
        if (prop === 'applyCreates' || prop === 'putRecord') {
          return async (...args: unknown[]) => {
            const isFolder =
              prop === 'putRecord'
                ? args[0] === 'app.notesky.folder'
                : Array.isArray(args[0]) && args[0].some((w: { collection: string }) => w.collection === 'app.notesky.folder');
            if (isFolder) {
              const err = Object.assign(new Error('InsufficientScope for app.notesky.folder'), {
                status: 403,
                error: 'InsufficientScope',
              });
              throw err;
            }
            return (Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const vault = new FakeVault() as FakeVault & {
      readAllFolders(): Promise<string[]>;
      createFolder(p: string): Promise<void>;
      removeFolder(p: string): Promise<void>;
    };
    vault.readAllFolders = async () => ['empty-dir'];
    vault.createFolder = async () => {};
    vault.removeFolder = async () => {};
    const warnings: string[] = [];
    const engine = new SyncEngine({
      pds: scopedPds,
      vault,
      index: new FakeIndexStore(),
      masterKey: MASTER,
      vaultRkey: 'test-vault',
      onWarning: (m) => warnings.push(m),
    });

    await vault.write('still-works.md', 'notes sync fine');
    await engine.sync();
    expect((await pds.listRecords(NOTE_COLLECTION)).length).toBe(1);
    expect(warnings.some((w) => /folder permissions/i.test(w))).toBe(true);

    // Subsequent syncs do not repeat the warning
    await engine.sync();
    expect(warnings.filter((w) => /folder permissions/i.test(w)).length).toBe(1);
  });
});
