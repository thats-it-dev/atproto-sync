import { describe, it, expect, vi } from 'vitest';
// `obsidian` ships types only; vitest.config.mts aliases it to test/obsidian-stub.ts.
import { TFile, TFolder } from 'obsidian';
import { ObsidianVaultAdapter } from '../src/vault-adapter';

const tfile = (path: string, opts: { size?: number; mtime?: number } = {}) => {
  const ext = path.includes('.') ? path.split('.').pop()! : '';
  const base = (path.split('/').pop() ?? path).replace(/\.[^.]+$/, '');
  return Object.assign(new TFile(), {
    path,
    extension: ext,
    basename: base,
    stat: { size: opts.size ?? 10, mtime: opts.mtime ?? 1000, ctime: 1000 },
  });
};
const tfolder = (path: string) => Object.assign(new TFolder(), { path });

/** Minimal vault: a set of file paths plus hidden files; folders are implied by paths. */
function fakeApp(
  files: string[],
  hidden: string[] = [],
  opts: { configDir?: string; contents?: Record<string, string>; binaries?: Record<string, Uint8Array> } = {}
) {
  const all = new Set([...files, ...hidden]);
  const trashed: string[] = [];
  const created: Record<string, string> = {};
  const modified: Record<string, string> = {};
  const contents = { ...(opts.contents ?? {}) };
  const binaries = { ...(opts.binaries ?? {}) };

  const folderSet = new Set<string>();
  for (const f of all) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) folderSet.add(parts.slice(0, i).join('/'));
  }

  const readSpy = vi.fn(async (file: TFile) => contents[file.path] ?? '');
  const cachedReadSpy = vi.fn(async () => {
    throw new Error('cachedRead should not be called');
  });
  const readBinarySpy = vi.fn(async (file: TFile) => {
    const bytes = binaries[file.path] ?? new Uint8Array([1, 2, 3]);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  });

  const app = {
    vault: {
      configDir: opts.configDir ?? '.obsidian',
      getAbstractFileByPath(p: string) {
        if (p === '' || p === '/') return tfolder('/');
        if (all.has(p)) return tfile(p, { size: binaries[p]?.byteLength ?? 10 });
        if (folderSet.has(p)) return tfolder(p);
        return null;
      },
      getMarkdownFiles() {
        return [...files]
          .filter((p) => p.toLowerCase().endsWith('.md'))
          .map((p) => tfile(p));
      },
      getFiles() {
        return [...files].map((p) => tfile(p, { size: binaries[p]?.byteLength ?? 10 }));
      },
      read: readSpy,
      cachedRead: cachedReadSpy,
      readBinary: readBinarySpy,
      async modify(file: TFile, content: string) {
        modified[file.path] = content;
        contents[file.path] = content;
      },
      async create(path: string, content: string) {
        all.add(path);
        created[path] = content;
        contents[path] = content;
      },
      async modifyBinary(file: TFile, buf: ArrayBuffer) {
        binaries[file.path] = new Uint8Array(buf);
      },
      async createBinary(path: string, buf: ArrayBuffer) {
        all.add(path);
        binaries[path] = new Uint8Array(buf);
      },
      async createFolder(dir: string) {
        folderSet.add(dir);
      },
      adapter: {
        async list(dir: string) {
          const prefix = `${dir}/`;
          const fs: string[] = [];
          const ds = new Set<string>();
          for (const f of all) {
            if (!f.startsWith(prefix)) continue;
            const rest = f.slice(prefix.length);
            if (rest.includes('/')) ds.add(prefix + rest.split('/')[0]);
            else fs.push(f);
          }
          return { files: fs, folders: [...ds] };
        },
      },
    },
    fileManager: {
      async trashFile(file: { path: string }) {
        trashed.push(file.path);
        for (const f of [...all]) {
          if (f === file.path || f.startsWith(`${file.path}/`)) all.delete(f);
        }
        for (const d of [...folderSet]) {
          if (d === file.path || d.startsWith(`${file.path}/`)) folderSet.delete(d);
        }
      },
    },
  };
  return { app, trashed, all, created, modified, readSpy, cachedReadSpy, readBinarySpy };
}

describe('ObsidianVaultAdapter path safety & folder guards', () => {
  it('rejects path traversal, backslashes, .obsidian, and custom configDir on all mutating/binary methods', async () => {
    const { app } = fakeApp(['ok.md'], [], { configDir: '.obsidian-work' });
    const adapter = new ObsidianVaultAdapter(app as never, () => []);
    const badPaths = [
      '../escape.md',
      'sub/../../escape.md',
      'a\\b.md',
      '/abs.md',
      '.obsidian/plugins/x/main.js',
      '.obsidian-work/app.json',
      '.git/config',
    ];
    for (const p of badPaths) {
      await expect(adapter.write(p, 'x')).rejects.toThrow(/Unsafe vault path/);
      await expect(adapter.writeBinary(p, new Uint8Array([1]))).rejects.toThrow(/Unsafe vault path/);
      await expect(adapter.remove(p)).rejects.toThrow(/Unsafe vault path/);
      await expect(adapter.readBinary(p)).rejects.toThrow(/Unsafe vault path/);
    }
  });

  it('never trashes a TFolder in remove()', async () => {
    const { app, trashed } = fakeApp(['Projects/note.md']);
    const adapter = new ObsidianVaultAdapter(app as never, () => []);
    await adapter.remove('Projects');
    expect(trashed).toEqual([]);
  });

  it('throws a clear error if write() or writeBinary() targets an existing TFolder', async () => {
    const { app } = fakeApp(['Projects/note.md']);
    const adapter = new ObsidianVaultAdapter(app as never, () => []);
    await expect(adapter.write('Projects', 'hello')).rejects.toThrow(/folder exists/);
    await expect(adapter.writeBinary('Projects', new Uint8Array([1]))).rejects.toThrow(
      /folder exists/
    );
  });
});

describe('ObsidianVaultAdapter.readAll', () => {
  it('uses vault.read instead of vault.cachedRead', async () => {
    const { app, readSpy, cachedReadSpy } = fakeApp(['a.md', 'b.md'], [], {
      contents: { 'a.md': 'alpha', 'b.md': 'beta' },
    });
    const adapter = new ObsidianVaultAdapter(app as never, () => []);
    const files = await adapter.readAll();
    expect(files).toEqual([
      { path: 'a.md', content: 'alpha' },
      { path: 'b.md', content: 'beta' },
    ]);
    expect(readSpy).toHaveBeenCalledTimes(2);
    expect(cachedReadSpy).not.toHaveBeenCalled();

    // Second readAll() with unchanged mtime/size serves from noteCache (0 extra vault.read calls).
    const files2 = await adapter.readAll();
    expect(files2).toEqual(files);
    expect(readSpy).toHaveBeenCalledTimes(2);
  });
});

describe('ObsidianVaultAdapter.readAllAttachments', () => {
  it('skips reading/hashing files larger than maxBytes and skips .MD case-insensitively', async () => {
    const small = new Uint8Array([1, 2, 3, 4]);
    const huge = new Uint8Array(500);
    const { app, readBinarySpy } = fakeApp(['note.MD', 'small.png', 'huge.bin'], [], {
      binaries: { 'small.png': small, 'huge.bin': huge },
    });
    const adapter = new ObsidianVaultAdapter(app as never, () => []);
    const atts = await adapter.readAllAttachments(100);
    expect(atts).toHaveLength(2);
    const smallAtt = atts.find((a) => a.path === 'small.png')!;
    const hugeAtt = atts.find((a) => a.path === 'huge.bin')!;
    expect(smallAtt.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(smallAtt.size).toBe(4);
    expect(hugeAtt.hash).toBe('');
    expect(hugeAtt.size).toBe(500);
    // readBinary was only called for small.png, never for huge.bin or note.MD.
    expect(readBinarySpy).toHaveBeenCalledTimes(1);
    expect(readBinarySpy.mock.calls[0][0].path).toBe('small.png');
  });

  it('evicts deleted files from hashCache on subsequent passes', async () => {
    const small = new Uint8Array([9, 8, 7]);
    const files = ['a.png'];
    const { app, readBinarySpy } = fakeApp(files, [], { binaries: { 'a.png': small } });
    const adapter = new ObsidianVaultAdapter(app as never, () => []);
    await adapter.readAllAttachments();
    expect(readBinarySpy).toHaveBeenCalledTimes(1);
    // Second pass hits cache.
    await adapter.readAllAttachments();
    expect(readBinarySpy).toHaveBeenCalledTimes(1);
    // Remove a.png from vault listing so cache entry is evicted.
    files.length = 0;
    await adapter.readAllAttachments();
    // Re-add a.png; cache was evicted so it must re-hash.
    files.push('a.png');
    await adapter.readAllAttachments();
    expect(readBinarySpy).toHaveBeenCalledTimes(2);
  });
});

describe('ObsidianVaultAdapter.remove & pruneEmptyFolders', () => {
  it('trashes the file and then every folder it left empty, stopping at a non-empty one', async () => {
    const { app, trashed } = fakeApp(['A/B/C/x.md', 'A/keep.md']);
    const adapter = new ObsidianVaultAdapter(app as never, () => []);
    await adapter.remove('A/B/C/x.md');
    expect(trashed).toEqual(['A/B/C/x.md', 'A/B/C', 'A/B']);
  });

  it('treats a folder holding only OS junk files (.DS_Store, Thumbs.db) as empty and never touches the root', async () => {
    const { app, trashed } = fakeApp(['Old/n.md'], ['Old/.DS_Store', 'Old/Thumbs.db']);
    const adapter = new ObsidianVaultAdapter(app as never, () => []);
    await adapter.remove('Old/n.md');
    expect(trashed).toEqual(['Old/n.md', 'Old']);
  });

  it('keeps folders containing non-junk dotfiles like .gitignore, .env, or .nomedia', async () => {
    for (const dotfile of ['.gitignore', '.env', '.nomedia']) {
      const { app, trashed } = fakeApp(['Keep/n.md'], [`Keep/${dotfile}`]);
      const adapter = new ObsidianVaultAdapter(app as never, () => []);
      await adapter.remove('Keep/n.md');
      expect(trashed).toEqual(['Keep/n.md']);
    }
  });

  it('keeps a folder that still has a subfolder (even a hidden one)', async () => {
    const { app, trashed } = fakeApp(['Old/n.md'], ['Old/.git/config']);
    const adapter = new ObsidianVaultAdapter(app as never, () => []);
    await adapter.remove('Old/n.md');
    expect(trashed).toEqual(['Old/n.md']);
  });

  it('prunes even when the file itself was already gone', async () => {
    const { app, trashed } = fakeApp([], []);
    (app.vault as { getAbstractFileByPath: (p: string) => unknown }).getAbstractFileByPath = (p) =>
      p === 'Empty' ? tfolder('Empty') : null;
    const adapter = new ObsidianVaultAdapter(app as never, () => []);
    await adapter.remove('Empty/x.md');
    expect(trashed).toEqual(['Empty']);
  });
});

describe('ObsidianVaultAdapter folder sync methods', () => {
  it('createFolder and removeFolder respect empty/disposable checks and keep non-empty folders', async () => {
    const { app, trashed } = fakeApp(['Keep/a.md'], ['EmptyDir/.DS_Store', 'DotDir/.gitignore']);
    (app.vault as Record<string, unknown>).getAbstractFileByPath = (p: string) => {
      if (p === 'EmptyDir' || p === 'Keep' || p === 'DotDir') return tfolder(p);
      return null;
    };
    (app.vault as Record<string, unknown>).getAllLoadedFiles = () => [
      tfolder(''),
      tfolder('EmptyDir'),
      tfolder('Keep'),
      tfolder('Sync Conflicts'),
    ];
    const adapter = new ObsidianVaultAdapter(app as never, () => []);

    expect(await adapter.readAllFolders()).toEqual(['EmptyDir', 'Keep']);

    await adapter.removeFolder('Keep');
    await adapter.removeFolder('DotDir');
    expect(trashed).toEqual([]);

    await adapter.removeFolder('EmptyDir');
    expect(trashed).toEqual(['EmptyDir']);
  });
});

describe('ObsidianVaultAdapter self-write suppression', () => {
  it('marks paths written/removed by the adapter as own changes for the TTL window', async () => {
    vi.useFakeTimers();
    try {
      const { app } = fakeApp(['note.md']);
      const adapter = new ObsidianVaultAdapter(app as never, () => [], 3000);
      expect(adapter.isOwnChange('note.md')).toBe(false);

      await adapter.write('note.md', 'synced');
      expect(adapter.isOwnChange('note.md')).toBe(true);
      expect(adapter.isOwnChange('other.md')).toBe(false);

      vi.advanceTimersByTime(3001);
      expect(adapter.isOwnChange('note.md')).toBe(false);

      await adapter.remove('note.md');
      expect(adapter.isOwnChange('note.md')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ObsidianVaultAdapter rename hints', () => {
  it('queues NFC-normalized renames in order and drains them once', async () => {
    const { app } = fakeApp([]);
    const adapter = new ObsidianVaultAdapter(app as never, () => []);
    adapter.noteRename('Ideas', 'Projects');
    adapter.noteRename('café.md', 'cafe.md'); // decomposed e + acute
    adapter.noteRename('same.md', 'same.md'); // dropped
    expect(await adapter.takeRenames()).toEqual([
      { from: 'Ideas', to: 'Projects' },
      { from: 'café.md', to: 'cafe.md' },
    ]);
    expect(await adapter.takeRenames()).toEqual([]);
  });
});
