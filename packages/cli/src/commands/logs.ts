import { promises as fs, watchFile, unwatchFile } from 'node:fs';
import { logPath } from '../paths';

const TAIL_CHUNK_BYTES = 64 * 1024;

export async function tailLog(lines: number): Promise<string> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(logPath(), 'r');
    const { size } = await fh.stat();
    if (size === 0) return '';
    const start = Math.max(0, size - TAIL_CHUNK_BYTES);
    const len = size - start;
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, start);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      // Drop the first line if we started mid-line.
      const nl = text.indexOf('\n');
      if (nl !== -1) text = text.slice(nl + 1);
    }
    return text.split('\n').filter(Boolean).slice(-lines).join('\n');
  } catch {
    return '(no daemon log yet)';
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** Print the last 200 lines; with follow, keep printing appended bytes until aborted / SIGINT. */
export async function logsCommand(opts: {
  follow: boolean;
  write(s: string): void;
  signal?: AbortSignal;
  pollIntervalMs?: number;
}): Promise<void> {
  opts.write(`${await tailLog(200)}\n`);
  if (!opts.follow) return;
  const file = logPath();
  let offset = (await fs.stat(file).catch(() => ({ size: 0 }))).size;
  let chain: Promise<void> = Promise.resolve();

  const onChange = async () => {
    try {
      const { size } = await fs.stat(file).catch(() => ({ size: 0 }));
      if (size < offset) offset = 0; // rotated or truncated
      if (size === offset) return;
      const fh = await fs.open(file, 'r');
      try {
        const buf = Buffer.alloc(size - offset);
        const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
        offset += bytesRead;
        if (bytesRead > 0) {
          opts.write(buf.subarray(0, bytesRead).toString('utf8'));
        }
      } finally {
        await fh.close();
      }
    } catch {
      // Ignore transient rotation/ENOENT races while following.
    }
  };

  const listener = () => {
    chain = chain.then(onChange).catch(() => {});
  };
  watchFile(file, { interval: opts.pollIntervalMs ?? 500 }, listener);

  await new Promise<void>((resolve) => {
    if (opts.signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      opts.signal?.removeEventListener('abort', done);
      process.off('SIGINT', done);
      resolve();
    };
    opts.signal?.addEventListener('abort', done, { once: true });
    process.once('SIGINT', done);
  });
  unwatchFile(file, listener);
  await chain;
}
