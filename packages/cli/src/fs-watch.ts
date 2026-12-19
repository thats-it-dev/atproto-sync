/**
 * File watcher over the vault. Events on ignored paths are dropped so the
 * engine's own <vault>/.atpsync/ writes don't re-trigger a sync.
 * On Linux, we attach one non-recursive watcher per non-ignored directory so
 * ignored trees (.git/, node_modules/, .atpsync/) never consume inotify watches.
 * Where watching fails, `onHealth(false)` lets the daemon keep slow polling.
 */
import { existsSync, lstatSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import * as path from 'node:path';

function normalizeRel(rel: string): string {
  return rel.split('\\').join('/').normalize('NFC');
}

export function watchVault(
  root: string,
  ignore: (rel: string) => boolean,
  onChange: () => void,
  warn: (m: string) => void = () => {},
  onHealth?: (healthy: boolean) => void
): () => void {
  if (process.platform !== 'linux') {
    try {
      const w = watch(root, { recursive: true }, (_event, filename) => {
        if (filename != null) {
          const rel = normalizeRel(String(filename));
          if (ignore(rel) || ignore(`${rel}/`)) return;
        }
        onChange();
      });
      w.on('error', (err) => {
        warn(`file watcher error: ${err.message}`);
        onHealth?.(false);
      });
      onHealth?.(true);
      return () => w.close();
    } catch (err) {
      warn(`fs.watch failed (${(err as Error).message}); polling only.`);
      onHealth?.(false);
      return () => {};
    }
  }

  // Linux: attach non-recursive fs.watch per non-ignored directory to avoid
  // consuming inotify watches on .git/, node_modules/, .atpsync/, etc.
  const absRoot = path.resolve(root);
  const watchers = new Map<string, FSWatcher>();
  let closed = false;
  let healthy = true;

  const markUnhealthy = (msg: string) => {
    warn(msg);
    if (healthy) {
      healthy = false;
      onHealth?.(false);
    }
  };

  const toRel = (dir: string): string => {
    const rel = path.relative(absRoot, dir);
    return rel ? normalizeRel(rel.split(path.sep).join('/')) : '';
  };

  const pruneRemoved = () => {
    for (const [dir, w] of watchers) {
      if (dir !== absRoot && !existsSync(dir)) {
        w.close();
        watchers.delete(dir);
      }
    }
  };

  const watchDirTree = (dir: string): void => {
    if (closed || watchers.has(dir)) return;
    const dirRel = toRel(dir);
    if (dirRel && ignore(`${dirRel}/`)) return;

    let w: FSWatcher;
    try {
      w = watch(dir, { recursive: false }, (_event, filename) => {
        if (closed) return;
        if (filename != null) {
          const name = normalizeRel(String(filename));
          const rel = dirRel ? `${dirRel}/${name}` : name;
          if (ignore(rel) || ignore(`${rel}/`)) return;
          const full = path.join(dir, String(filename));
          try {
            const st = lstatSync(full);
            if (st.isDirectory() && !st.isSymbolicLink()) {
              watchDirTree(full);
            }
          } catch {
            // Entry vanished or was deleted; prune any watcher for deleted subdirs.
            pruneRemoved();
          }
        }
        onChange();
      });
    } catch (err) {
      markUnhealthy(`fs.watch failed for ${dirRel || '.'} (${(err as Error).message}); polling only.`);
      return;
    }

    w.on('error', (err) => {
      watchers.delete(dir);
      w.close();
      if (!closed && existsSync(dir)) {
        markUnhealthy(`file watcher error: ${err.message}`);
      }
    });
    watchers.set(dir, w);

    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue; // Dirent.isDirectory() is false for symlinks
      const sub = path.join(dir, ent.name);
      const subRel = toRel(sub);
      if (ignore(`${subRel}/`)) continue;
      watchDirTree(sub);
    }
  };

  watchDirTree(absRoot);
  if (watchers.size === 0 && healthy) {
    healthy = false;
    onHealth?.(false);
  } else if (healthy) {
    onHealth?.(true);
  }

  return () => {
    closed = true;
    for (const w of watchers.values()) w.close();
    watchers.clear();
  };
}
