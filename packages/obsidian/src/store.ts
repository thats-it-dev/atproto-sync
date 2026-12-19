import type { IndexStore } from '@atproto-sync/core/sync/engine';
import type { IndexEntry } from '@atproto-sync/core/sync/reconcile';

const STORE_NAME = 'kv';
const INDEX_KEY = 'index';
const SETTINGS_KEY = 'settings';

/** Persisted plugin settings: cached wrapped master key, KDF params, sync cursor, etc. */
export type SettingsBlob = Record<string, unknown>;

function isIndexEntry(value: unknown): value is IndexEntry {
  if (typeof value !== 'object' || value === null) return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.path === 'string' &&
    typeof e.rkey === 'string' &&
    typeof e.baseContent === 'string' &&
    typeof e.lastCid === 'string' &&
    (e.collection === undefined || typeof e.collection === 'string') &&
    (e.remotePath === undefined || typeof e.remotePath === 'string')
  );
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function databaseExists(name: string): Promise<boolean | null> {
  if (typeof indexedDB.databases !== 'function') return null;
  try {
    const dbs = await indexedDB.databases();
    return dbs.some((d) => d.name === name);
  } catch {
    return null;
  }
}

/** IndexStore + settings blob persisted in IndexedDB, one database per vault. */
export class IndexedDbStore implements IndexStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(private readonly vaultId: string) {}

  private open(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        try {
          const req = indexedDB.open(`notesky/${this.vaultId}`, 1);
          req.onupgradeneeded = () => {
            if (!req.result.objectStoreNames.contains(STORE_NAME)) {
              req.result.createObjectStore(STORE_NAME);
            }
          };
          req.onsuccess = () => {
            const db = req.result;
            db.onversionchange = () => {
              db.close();
              this.dbPromise = null;
            };
            resolve(db);
          };
          req.onerror = () => {
            this.dbPromise = null;
            reject(req.error ?? new Error('IndexedDB open failed'));
          };
          req.onblocked = () => {
            this.dbPromise = null;
            reject(new Error('IndexedDB open blocked'));
          };
        } catch (err) {
          this.dbPromise = null;
          reject(err);
        }
      });
    }
    return this.dbPromise;
  }

  /** Close the underlying database handle (called on plugin unload). */
  async close(): Promise<void> {
    const pending = this.dbPromise;
    this.dbPromise = null;
    if (!pending) return;
    try {
      const db = await pending;
      db.close();
    } catch {
      // open failed; nothing to close
    }
  }

  private async get(key: string): Promise<unknown> {
    const db = await this.open();
    const tx = db.transaction(STORE_NAME, 'readonly');
    return request(tx.objectStore(STORE_NAME).get(key));
  }

  private async put(key: string, value: unknown): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
      tx.objectStore(STORE_NAME).put(value, key);
    });
  }

  /**
   * One-time migration from the legacy vault-name-keyed DB (`notesky/${legacyVaultId}`)
   * to this vault-ID-keyed DB when the new DB has no settings yet. Copies settings
   * and sync index, closes the legacy handle, and deletes the legacy database.
   */
  async migrateFrom(legacyVaultId: string): Promise<boolean> {
    if (!legacyVaultId || legacyVaultId === this.vaultId) return false;
    if ((await this.loadSettings()) !== null) return false;

    const legacyDbName = `notesky/${legacyVaultId}`;
    const exists = await databaseExists(legacyDbName);
    if (exists === false) return false;

    const legacy = new IndexedDbStore(legacyVaultId);
    let legacySettings: SettingsBlob | null = null;
    let legacyIndex: IndexEntry[] = [];
    try {
      legacySettings = await legacy.loadSettings();
      legacyIndex = await legacy.load();
    } finally {
      await legacy.close();
    }

    if (legacySettings === null && legacyIndex.length === 0) {
      // Clean up the empty DB if we had to probe-open it (when indexedDB.databases() is absent).
      if (exists === null) await deleteDatabase(legacyDbName);
      return false;
    }

    if (legacyIndex.length > 0) {
      await this.save(legacyIndex);
    }
    if (legacySettings !== null) {
      await this.saveSettings(legacySettings);
    }
    await deleteDatabase(legacyDbName);
    return true;
  }

  async load(): Promise<IndexEntry[]> {
    const stored = await this.get(INDEX_KEY);
    if (stored === undefined || stored === null) return [];
    if (!Array.isArray(stored)) {
      console.warn('ATProto Sync: sync index is not an array; starting from empty');
      return [];
    }
    const entries: IndexEntry[] = [];
    for (const item of stored) {
      if (isIndexEntry(item)) {
        entries.push(item);
      } else {
        console.warn('ATProto Sync: skipping corrupted sync index entry', item);
      }
    }
    return entries;
  }

  async save(entries: IndexEntry[]): Promise<void> {
    await this.put(INDEX_KEY, entries);
  }

  async loadSettings(): Promise<SettingsBlob | null> {
    const stored = await this.get(SETTINGS_KEY);
    return typeof stored === 'object' && stored !== null ? (stored as SettingsBlob) : null;
  }

  async saveSettings(settings: SettingsBlob): Promise<void> {
    await this.put(SETTINGS_KEY, settings);
  }

  /** Test hook / escape hatch: write an arbitrary value at a key. */
  async saveRaw(key: string, value: unknown): Promise<void> {
    await this.put(key, value);
  }
}
