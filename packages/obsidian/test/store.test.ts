import 'fake-indexeddb/auto';
import { describe, it, expect, vi } from 'vitest';
import { IndexedDbStore } from '../src/store';

const entry = (path: string, rkey: string) => ({
  path,
  rkey,
  baseContent: `content of ${path}`,
  lastCid: `cid-${rkey}`,
});

describe('IndexedDbStore', () => {
  it('round-trips index entries', async () => {
    const store = new IndexedDbStore('vault-roundtrip');
    await store.save([entry('a.md', 'r1'), entry('b.md', 'r2')]);
    expect(await store.load()).toEqual([entry('a.md', 'r1'), entry('b.md', 'r2')]);
    await store.close();
  });

  it('loads an empty array from a fresh database', async () => {
    const store = new IndexedDbStore('vault-empty');
    expect(await store.load()).toEqual([]);
    await store.close();
  });

  it('round-trips the settings blob', async () => {
    const store = new IndexedDbStore('vault-settings');
    expect(await store.loadSettings()).toBeNull();
    await store.saveSettings({ interval: 300, wrappedMasterKey: 'abc' });
    expect(await store.loadSettings()).toEqual({ interval: 300, wrappedMasterKey: 'abc' });
    await store.close();
  });

  it('skips corrupted entries (including bad collection/remotePath) with a warning', async () => {
    const store = new IndexedDbStore('vault-corrupt');
    const validWithOptionals = {
      ...entry('c.md', 'r3'),
      collection: 'app.notesky.note',
      remotePath: 'old-c.md',
    };
    await store.saveRaw('index', [
      entry('a.md', 'r1'),
      validWithOptionals,
      { path: 42, nonsense: true },
      { ...entry('bad-col.md', 'r4'), collection: 123 },
      { ...entry('bad-rp.md', 'r5'), remotePath: { nested: true } },
      null,
    ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await store.load()).toEqual([entry('a.md', 'r1'), validWithOptionals]);
    expect(warn).toHaveBeenCalledTimes(4);
    warn.mockRestore();
    await store.close();
  });

  it('resets dbPromise on open failure so subsequent operations can retry and succeed', async () => {
    const realOpen = indexedDB.open.bind(indexedDB);
    let failOnce = true;
    const openSpy = vi.spyOn(indexedDB, 'open').mockImplementation((...args) => {
      if (failOnce) {
        failOnce = false;
        const fakeReq: Record<string, unknown> = {};
        queueMicrotask(() => {
          fakeReq.error = new Error('transient open failure');
          (fakeReq.onerror as (() => void) | undefined)?.();
        });
        return fakeReq as unknown as IDBOpenDBRequest;
      }
      return realOpen(...args);
    });

    const store = new IndexedDbStore('vault-open-retry');
    await expect(store.load()).rejects.toThrow('transient open failure');
    // Subsequent call retries open() and succeeds.
    expect(await store.load()).toEqual([]);
    await store.save([entry('ok.md', 'r1')]);
    expect(await store.load()).toEqual([entry('ok.md', 'r1')]);

    openSpy.mockRestore();
    await store.close();
  });

  it('waits for transaction commit in put() and rejects if the transaction aborts', async () => {
    const store = new IndexedDbStore('vault-tx-abort');
    // Ensure DB is opened first.
    await store.save([entry('init.md', 'r0')]);

    // Intercept transaction() on the opened db to abort on put().
    const db = await (store as unknown as { open(): Promise<IDBDatabase> }).open();
    const realTx = db.transaction.bind(db);
    const txSpy = vi.spyOn(db, 'transaction').mockImplementation((...args) => {
      const tx = realTx(...args);
      const os = tx.objectStore('kv');
      const realPut = os.put.bind(os);
      vi.spyOn(os, 'put').mockImplementation((val, key) => {
        const req = realPut(val, key);
        tx.abort();
        return req;
      });
      return tx;
    });

    await expect(store.save([entry('aborted.md', 'r1')])).rejects.toThrow();
    txSpy.mockRestore();
    // Original data must remain intact since aborted write did not commit.
    expect(await store.load()).toEqual([entry('init.md', 'r0')]);
    await store.close();
  });

  it('closes cleanly and can reopen afterwards', async () => {
    const store = new IndexedDbStore('vault-close-reopen');
    await store.save([entry('x.md', 'rx')]);
    await store.close();
    // Calling close again is a no-op.
    await store.close();
    expect(await store.load()).toEqual([entry('x.md', 'rx')]);
    await store.close();
  });

  it('migrates settings and index once from legacy vault-name DB and deletes the legacy DB', async () => {
    const legacyName = 'LegacyVaultName';
    const appId = 'app-id-12345678';

    const legacy = new IndexedDbStore(legacyName);
    await legacy.saveSettings({ identifier: 'alice.bsky.social', vaultRkey: 'v1' });
    await legacy.save([entry('note.md', 'r1')]);
    await legacy.close();

    const modern = new IndexedDbStore(appId);
    expect(await modern.migrateFrom(legacyName)).toBe(true);
    expect(await modern.loadSettings()).toEqual({
      identifier: 'alice.bsky.social',
      vaultRkey: 'v1',
    });
    expect(await modern.load()).toEqual([entry('note.md', 'r1')]);

    // Legacy DB was deleted.
    const dbs = await indexedDB.databases();
    expect(dbs.some((d) => d.name === `notesky/${legacyName}`)).toBe(false);

    // Running migrateFrom again is a no-op because target now has settings.
    expect(await modern.migrateFrom(legacyName)).toBe(false);
    await modern.close();
  });
});
