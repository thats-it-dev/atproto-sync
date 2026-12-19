import { describe, it, expect, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { logsCommand, tailLog } from '../src/commands/logs';
import { createFileLogger } from '../src/logger';
import { logPath } from '../src/paths';
import { clearAtpsyncEnv, tempEnv, waitFor } from './helpers';

afterEach(clearAtpsyncEnv);

describe('tailLog', () => {
  it('returns fallback message when daemon log does not exist', async () => {
    await tempEnv();
    expect(await tailLog(20)).toBe('(no daemon log yet)');
  });

  it('reads only the tail chunk for large log files without partial leading lines', async () => {
    await tempEnv();
    const file = logPath();
    await fs.mkdir(path.dirname(file), { recursive: true });
    const lines = Array.from({ length: 2000 }, (_, i) => `2026-01-01T00:00:00.000Z INFO line-${String(i).padStart(4, '0')} ${'x'.repeat(60)}`);
    await fs.writeFile(file, `${lines.join('\n')}\n`, 'utf8');
    const st = await fs.stat(file);
    expect(st.size).toBeGreaterThan(64 * 1024);

    const tail = await tailLog(5);
    const out = tail.split('\n');
    expect(out).toHaveLength(5);
    expect(out[0]).toContain('line-1995');
    expect(out[4]).toContain('line-1999');
  });
});

describe('logsCommand', () => {
  it('follows appended bytes cleanly, handles rotation, strips NULs, and removes SIGINT listener on abort', async () => {
    await tempEnv();
    const file = logPath();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'initial line\n', 'utf8');

    const chunks: string[] = [];
    const ac = new AbortController();
    const beforeListeners = process.listenerCount('SIGINT');
    const running = logsCommand({
      follow: true,
      write: (s) => chunks.push(s),
      signal: ac.signal,
      pollIntervalMs: 30,
    });

    await waitFor(() => chunks.join('').includes('initial line'));
    await fs.appendFile(file, 'second line\n', 'utf8');
    await waitFor(() => chunks.join('').includes('second line'));

    // Simulate rotation (file becomes smaller than previous offset).
    await fs.writeFile(file, 'rotated!\n', 'utf8');
    await waitFor(() => chunks.join('').includes('rotated!'));

    ac.abort();
    await running;

    const full = chunks.join('');
    expect(full).not.toContain('\0');
    expect(process.listenerCount('SIGINT')).toBe(beforeListeners);
  });
});

describe('createFileLogger hardening', () => {
  it('creates daemon.log with 0600 permissions and rotates inline when crossing maxBytes', async () => {
    const { root } = await tempEnv();
    const file = path.join(root, 'state', 'daemon.log');
    const log = createFileLogger(file, { maxBytes: 80 });
    log.info('first entry');
    const st = await fs.stat(file);
    expect(st.mode & 0o777).toBe(0o600);

    // Crossing maxBytes should rotate automatically without an explicit rotateIfNeeded() call.
    for (let i = 0; i < 4; i++) log.info(`entry-${i}-${'a'.repeat(30)}`);
    await expect(fs.access(`${file}.1`)).resolves.toBeUndefined();
    const rotated = await fs.readFile(`${file}.1`, 'utf8');
    expect(rotated.length).toBeGreaterThan(80);
  });
});
