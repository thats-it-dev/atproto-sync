/**
 * IndexStore backed by a JSON file inside the vault (<vault>/.atpsync/index.json),
 * replacing the Obsidian plugin's per-vault IndexedDB store. Atomic write via
 * write-to-tmp-then-rename so a mid-write crash never corrupts the index.
 */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { IndexStore } from '@atproto-sync/core/sync/engine';
import type { IndexEntry } from '@atproto-sync/core/sync/reconcile';
import { AtpsyncError } from './errors';

function isIndexEntry(value: unknown): value is IndexEntry {
  if (typeof value !== 'object' || value === null) return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.path === 'string' &&
    typeof e.rkey === 'string' &&
    typeof e.baseContent === 'string' &&
    typeof e.lastCid === 'string'
  );
}

export class FsIndexStore implements IndexStore {
  constructor(private readonly indexPath: string) {}

  async load(): Promise<IndexEntry[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.indexPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return []; // first run -> start fresh
      }
      throw new AtpsyncError(
        'ERROR',
        `Could not read sync index ${this.indexPath}: ${(err as Error).message}.`
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new AtpsyncError(
        'ERROR',
        `Corrupted sync index ${this.indexPath}: invalid JSON. Fix or remove the file to resync.`
      );
    }
    if (!Array.isArray(parsed)) {
      throw new AtpsyncError(
        'ERROR',
        `Corrupted sync index ${this.indexPath}: expected a JSON array. Fix or remove the file to resync.`
      );
    }
    return parsed.filter(isIndexEntry);
  }

  async save(entries: IndexEntry[]): Promise<void> {
    await fs.mkdir(path.dirname(this.indexPath), { recursive: true, mode: 0o700 });
    const tmp = `${this.indexPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    try {
      await fs.writeFile(tmp, JSON.stringify(entries, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      await fs.chmod(tmp, 0o600).catch(() => {});
      await fs.rename(tmp, this.indexPath);
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
  }
}
