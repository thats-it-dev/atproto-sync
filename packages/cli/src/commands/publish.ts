import { promises as fs } from 'node:fs';
import { boundVaultDir } from '../config';
import { flipPublicFlag, runSync, withAuthRetry, type SyncSummary } from '../session';
import { requireConfig, withVaultLock, type CommandDeps } from './context';

export interface PublishResult {
  ok: true;
  path: string;
  published: boolean;
  changed: boolean;
  message: string;
  sync: SyncSummary | null;
}

export async function publishCommand(
  deps: CommandDeps,
  args: { path: string; makePublic: boolean; slug?: string }
): Promise<PublishResult> {
  const cfg = await requireConfig(deps);
  return withVaultLock(boundVaultDir(cfg), deps.lock, async () => {
    // Sign in before touching the note, so a bad login leaves it unchanged.
    const first = await deps.connect(cfg);
    const flip = await flipPublicFlag(cfg, args.path, args.makePublic, args.slug);
    if (!flip.changed) {
      return {
        ok: true,
        path: args.path,
        published: args.makePublic,
        changed: false,
        message: flip.message,
        sync: null,
      };
    }
    // Only the sync is retried on an auth failure: the frontmatter flip already happened.
    // If sync fails, restore the original note content so a failed publish doesn't leave
    // notesky_public: true on disk for the next daemon sync.
    let sync: SyncSummary;
    try {
      sync = await withAuthRetry(async (n) =>
        runSync(cfg, { pds: n === 0 ? first.pds : (await deps.connect(cfg)).pds })
      );
    } catch (err) {
      if (flip.previousContent !== undefined && flip.absPath) {
        await fs.writeFile(flip.absPath, flip.previousContent, 'utf8').catch(() => {});
      }
      throw err;
    }
    return {
      ok: true,
      path: args.path,
      published: args.makePublic,
      changed: true,
      message: flip.message,
      sync,
    };
  });
}
