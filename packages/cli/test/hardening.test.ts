import { describe, it, expect, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { encode } from 'cborg';
import { WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { FakePds } from '@atproto-sync/core/sync/fake-pds';
import { VAULT_COLLECTION } from '@atproto-sync/core/lexicon/build';
import { toB64 } from '@atproto-sync/core/crypto/box';
import { FsVaultAdapter, resolveInsideVault } from '../src/fs-vault';
import { FsIndexStore } from '../src/fs-store';
import { configDir, configPath, DEFAULT_CONFIG, loadConfig, saveConfig } from '../src/config';
import {
  clearConnectionCache,
  connect,
  flipPublicFlag,
  isAuthFailure,
  runSync,
} from '../src/session';
import { publishCommand } from '../src/commands/publish';
import { logoutCommand } from '../src/commands/logout';
import { startCommand } from '../src/commands/daemon-control';
import { breakStale, isStale, tryAcquireLock } from '../src/lock';
import { currentBootTime, isSameUserAlive, readProcStartTime } from '../src/pidfile';
import { lockPath } from '../src/paths';
import { createMcpServer } from '../src/mcp';
import { unlockVault, runSetup, type SetupIO } from '../src/setup';
import { RepoSubscription, decodeFrame, isRelevantCommit } from '../src/subscription';
import { SyncScheduler } from '../src/scheduler';
import { main, type CliEnv } from '../src/cli';
import { clearAtpsyncEnv, configuredCfg, sleep, tempEnv, waitFor } from './helpers';

afterEach(() => {
  vi.restoreAllMocks();
  clearAtpsyncEnv();
  clearConnectionCache();
});

describe('FsVaultAdapter & path safety', () => {
  it('resolveInsideVault allows ..notes.md and rejects empty, dot, NUL, backslash, and traversal', () => {
    expect(resolveInsideVault('/vault', '..notes.md')).toBe('/vault/..notes.md');
    expect(resolveInsideVault('/vault', 'sub/..notes.md')).toBe('/vault/sub/..notes.md');
    for (const bad of ['', '.', '..', '../x.md', 'a/../../x.md', 'a\\b.md', 'a\0b.md', '/etc/passwd']) {
      expect(() => resolveInsideVault('/vault', bad)).toThrow(/Unsafe vault path/);
    }
  });

  it('rejects writes, removes, reads, and flipPublicFlag through symlinks', async () => {
    const { root, vaultDir } = await tempEnv();
    const outsideDir = path.join(root, 'outside');
    await fs.mkdir(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'secret.md');
    await fs.writeFile(outsideFile, 'secret');

    await fs.symlink(outsideFile, path.join(vaultDir, 'link.md'));
    await fs.symlink(outsideDir, path.join(vaultDir, 'linkdir'));

    const vault = new FsVaultAdapter(vaultDir, () => []);
    await expect(vault.write('link.md', 'pwn')).rejects.toThrow(/symlink/i);
    await expect(vault.write('linkdir/new.md', 'pwn')).rejects.toThrow(/symlink/i);
    await expect(vault.writeBinary('linkdir/new.bin', new Uint8Array([1]))).rejects.toThrow(/symlink/i);
    await expect(vault.remove('link.md')).rejects.toThrow(/symlink/i);
    await expect(vault.remove('linkdir/secret.md')).rejects.toThrow(/symlink/i);
    await expect(vault.readBinary('link.md')).rejects.toThrow(/symlink/i);
    await expect(vault.readBinary('linkdir/secret.md')).rejects.toThrow(/symlink/i);

    const cfg = await configuredCfg(vaultDir);
    await expect(flipPublicFlag(cfg, 'link.md', true)).rejects.toThrow(/symlink/i);
    await expect(flipPublicFlag(cfg, 'linkdir/secret.md', true)).rejects.toThrow(/symlink/i);
    // Outside file remains untouched.
    expect(await fs.readFile(outsideFile, 'utf8')).toBe('secret');
  });

  it('rejects write, writeBinary, remove, and flipPublicFlag targeting reserved or ignored paths', async () => {
    const { vaultDir } = await tempEnv();
    const vault = new FsVaultAdapter(vaultDir, () => ['secret/', '*.tmp']);
    for (const p of ['.atpsync/index.json', '.git/config', '.obsidian/app.json', 'secret/a.md', 'draft.tmp']) {
      await expect(vault.write(p, 'x')).rejects.toThrow(/Unsafe vault path/);
      await expect(vault.writeBinary(p, new Uint8Array([1]))).rejects.toThrow(/Unsafe vault path/);
      await expect(vault.remove(p)).rejects.toThrow(/Unsafe vault path/);
    }
    const cfg = await configuredCfg(vaultDir, { ignorePatterns: ['secret/'] });
    for (const p of ['.atpsync/note.md', '.git/note.md', '.obsidian/note.md', 'secret/note.md']) {
      await expect(flipPublicFlag(cfg, p, true)).rejects.toThrow(/Unsafe vault path/);
    }
  });

  it('readAllAttachments skips reading files larger than maxBytes and returns empty hash', async () => {
    const { vaultDir } = await tempEnv();
    await fs.writeFile(path.join(vaultDir, 'small.bin'), Buffer.alloc(10, 1));
    await fs.writeFile(path.join(vaultDir, 'huge.bin'), Buffer.alloc(200, 2));
    const vault = new FsVaultAdapter(vaultDir, () => []);
    const readSpy = vi.spyOn(fs, 'readFile');
    const atts = await vault.readAllAttachments(50);
    const huge = atts.find((a) => a.path === 'huge.bin');
    const small = atts.find((a) => a.path === 'small.bin');
    expect(huge).toEqual({ path: 'huge.bin', hash: '', size: 200 });
    expect(small?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(readSpy.mock.calls.some(([p]) => String(p).endsWith('huge.bin'))).toBe(false);
  });

  it('takeRenames skips files when filesystem reports birthtimeNs === 0n', async () => {
    const { vaultDir } = await tempEnv();
    await fs.writeFile(path.join(vaultDir, 'a.md'), 'hello');
    const realStat = fs.stat.bind(fs);
    vi.spyOn(fs, 'stat').mockImplementation((async (p: Parameters<typeof fs.stat>[0], opts?: Parameters<typeof fs.stat>[1]) => {
      const st = await realStat(p, opts as never);
      if (opts && typeof opts === 'object' && 'bigint' in opts && opts.bigint) {
        return { ...st, birthtimeNs: 0n } as never;
      }
      return st as never;
    }) as typeof fs.stat);

    const vault = new FsVaultAdapter(vaultDir, () => []);
    expect(await vault.takeRenames()).toEqual([]);
    await fs.rename(path.join(vaultDir, 'a.md'), path.join(vaultDir, 'b.md'));
    expect(await vault.takeRenames()).toEqual([]);
  });
});

describe('FsIndexStore corruption handling', () => {
  it('returns [] on ENOENT but throws AtpsyncError on corrupted or non-array index.json', async () => {
    const { vaultDir } = await tempEnv();
    const indexPath = path.join(vaultDir, '.atpsync', 'index.json');
    const store = new FsIndexStore(indexPath);
    expect(await store.load()).toEqual([]);

    await fs.mkdir(path.dirname(indexPath), { recursive: true });
    await fs.writeFile(indexPath, '{corrupted');
    await expect(store.load()).rejects.toMatchObject({ code: 'ERROR', message: expect.stringMatching(/Corrupted sync index/) });

    await fs.writeFile(indexPath, JSON.stringify({ not: 'an array' }));
    await expect(store.load()).rejects.toMatchObject({ code: 'ERROR', message: expect.stringMatching(/expected a JSON array/) });

    await store.save([{ path: 'a.md', rkey: 'r1', baseContent: 'hi', lastCid: 'c1' }]);
    const st = await fs.stat(indexPath);
    expect(st.mode & 0o777).toBe(0o600);
    expect(await fs.readdir(path.dirname(indexPath))).toEqual(['index.json']);
  });
});

describe('config zod validation and safe error messages', () => {
  it('rejects invalid config fields (NaN/negative interval, non-array ignores, invalid remote)', async () => {
    await tempEnv();
    await fs.mkdir(configDir(), { recursive: true });
    for (const bad of [
      { syncIntervalMinutes: -5 },
      { syncIntervalMinutes: 0 },
      { syncIntervalMinutes: 'NaN' },
      { ignorePatterns: 'not-an-array' },
      { remote: 'carrier-pigeon' },
    ]) {
      await fs.writeFile(configPath(), JSON.stringify(bad));
      await expect(loadConfig()).rejects.toMatchObject({ code: 'ERROR', message: expect.stringMatching(/invalid config/i) });
    }
  });

  it('does not echo secret contents from malformed JSON syntax errors', async () => {
    await tempEnv();
    await fs.mkdir(configDir(), { recursive: true });
    await fs.writeFile(configPath(), '{"appPassword": "SUPER_SECRET_PASSWORD_1234", broken');
    const err = await loadConfig().then(
      () => null,
      (e: unknown) => e as Error
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toMatch(/invalid JSON syntax/);
    expect(err!.message).not.toContain('SUPER_SECRET_PASSWORD_1234');
  });

  it('creates configDir with 0700 and config.json with 0600', async () => {
    await tempEnv();
    await saveConfig({ ...DEFAULT_CONFIG, identifier: 'me.test' });
    expect((await fs.stat(configDir())).mode & 0o777).toBe(0o700);
    expect((await fs.stat(configPath())).mode & 0o777).toBe(0o600);
  });
});

describe('publish rollback, slug update, logout revocation, credential resurrection', () => {
  it('allows updating slug on an already-public note and rejects invalid slugs', async () => {
    const { vaultDir } = await tempEnv();
    const cfg = await configuredCfg(vaultDir);
    await fs.writeFile(path.join(vaultDir, 'post.md'), '---\nnotesky_public: true\nnotesky_slug: old-slug\n---\n\nbody');
    await expect(flipPublicFlag(cfg, 'post.md', true, 'bad\ninjected: true')).rejects.toThrow(/Invalid slug/);
    const res = await flipPublicFlag(cfg, 'post.md', true, 'new-slug');
    expect(res.changed).toBe(true);
    expect(await fs.readFile(path.join(vaultDir, 'post.md'), 'utf8')).toContain('notesky_slug: new-slug');
  });

  it('publishCommand restores original note content when sync fails', async () => {
    const { vaultDir } = await tempEnv();
    const cfg = await configuredCfg(vaultDir);
    await saveConfig(cfg);
    const original = '# Private draft\n\nSecret content';
    const notePath = path.join(vaultDir, 'draft.md');
    await fs.writeFile(notePath, original);

    const failingPds = new FakePds();
    failingPds.applyCreates = async () => {
      throw new Error('PDS down');
    };
    failingPds.putRecord = async () => {
      throw new Error('PDS down');
    };
    await expect(
      publishCommand(
        {
          loadConfig: async () => cfg,
          connect: async () => ({ pds: failingPds, did: 'did:plc:me', pdsUrl: 'https://fake' }),
          lock: { wait: false, timeoutMs: 0 },
        },
        { path: 'draft.md', makePublic: true, slug: 'draft' }
      )
    ).rejects.toThrow('PDS down');

    // Original private content must be restored so daemon won't publish it later!
    expect(await fs.readFile(notePath, 'utf8')).toBe(original);
  });

  it('runSync does not resurrect credentials if logout cleared config.json', async () => {
    const { vaultDir } = await tempEnv();
    const cfg = await configuredCfg(vaultDir);
    // Config on disk is already logged out (empty credentials).
    await saveConfig({ ...cfg, appPassword: '', masterKeyB64: '' });
    await fs.writeFile(path.join(vaultDir, 'a.md'), 'hi');
    await runSync(cfg, { pds: new FakePds() });
    const after = await loadConfig();
    expect(after.appPassword).toBe('');
    expect(after.masterKeyB64).toBe('');
    expect(after.lastSyncAt).toBeUndefined();
  });

  it('logoutCommand best-effort revokes cached PDS session', async () => {
    const { vaultDir } = await tempEnv();
    const cfg = await configuredCfg(vaultDir, { pdsUrlOverride: 'https://pds.test' });
    await saveConfig(cfg);
    const deleteSession = vi.fn(async () => {});
    const fakeClient = Object.assign(new FakePds(), { did: 'did:plc:me', deleteSession });
    await connect(cfg, { login: async () => fakeClient as never });

    await logoutCommand(
      { loadConfig, connect: (c) => connect(c), lock: { wait: false, timeoutMs: 0 } },
      async () => ({ wasRunning: false })
    );
    expect(deleteSession).toHaveBeenCalledTimes(1);
    expect((await loadConfig()).appPassword).toBe('');
  });

  it('isAuthFailure recognizes InvalidToken', () => {
    expect(isAuthFailure({ status: 400, error: 'InvalidToken' })).toBe(true);
  });
});

describe('lock & pidfile hardening', () => {
  it('treats EPERM from process.kill(pid, 0) as not our process', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });
    expect(isSameUserAlive(12345)).toBe(false);
  });

  it('treats lock from before a reboot (bootTime mismatch) as stale even if pid is alive', async () => {
    const { vaultDir } = await tempEnv();
    const file = lockPath(vaultDir);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({
        pid: process.pid,
        host: os.hostname(),
        startedAt: 'old',
        bootTime: currentBootTime() - 24 * 3600_000,
      })
    );
    expect(await isStale(file, 60_000)).not.toBeNull();
    const lock = await tryAcquireLock(vaultDir);
    expect(lock).not.toBeNull();
    await lock!.release();
  });

  it('treats lock with mismatched Linux procStartTime as stale', async () => {
    const curStart = await readProcStartTime(process.pid);
    if (curStart === undefined) return; // non-Linux
    const { vaultDir } = await tempEnv();
    const file = lockPath(vaultDir);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({
        pid: process.pid,
        host: os.hostname(),
        startedAt: 'old',
        bootTime: currentBootTime(),
        procStartTime: `${curStart}999`,
      })
    );
    expect(await isStale(file, 60_000)).not.toBeNull();
  });

  it('3-way breakStale race: late breaker cannot hide fresh lock A from contender C', async () => {
    const { vaultDir } = await tempEnv();
    const file = lockPath(vaultDir);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ pid: 99999999, host: os.hostname(), startedAt: 'dead' }));
    const judgedOld = await isStale(file, 60_000);
    expect(judgedOld).not.toBeNull();

    // A acquires fresh lock
    const lockA = await tryAcquireLock(vaultDir);
    expect(lockA).not.toBeNull();

    // B attempts late break with judgedOld while C simultaneously tries to acquire
    const [broke, lockC] = await Promise.all([breakStale(file, judgedOld!), tryAcquireLock(vaultDir)]);
    expect(broke).toBe(false);
    expect(lockC).toBeNull();
    // Gate cleaned up
    expect(await fs.readdir(path.dirname(file))).toEqual(['lock']);
    await lockA!.release();
  });

  it('heartbeat updates only our own inode and never refreshes a foreign replacement lock', async () => {
    const { vaultDir } = await tempEnv();
    const lockA = (await tryAcquireLock(vaultDir, { heartbeatMs: 25 }))!;
    const file = lockPath(vaultDir);
    // Replace lock file with a foreign lock (new inode) with an old mtime.
    await fs.rm(file);
    await fs.writeFile(file, JSON.stringify({ pid: 1, host: 'other', startedAt: 'z', token: 'foreign' }));
    const old = new Date(Date.now() - 10 * 60_000);
    await fs.utimes(file, old, old);
    await sleep(100);
    const st = await fs.stat(file);
    expect(Date.now() - st.mtimeMs).toBeGreaterThan(5 * 60_000);
    await lockA.release();
  });

  it('startCommand strips secret env vars from daemon env and kills child on startup timeout', async () => {
    const { root, vaultDir } = await tempEnv();
    const cfg = await configuredCfg(vaultDir);
    await saveConfig(cfg);
    const outFile = path.join(root, 'leaked.json');
    const stub = path.join(root, 'env-stub.cjs');
    await fs.writeFile(
      stub,
      `const fs = require('fs');
       fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
         pass: process.env.ATPSYNC_PASSPHRASE ?? null,
         app: process.env.ATPSYNC_APP_PASSWORD ?? null,
         handle: process.env.ATPSYNC_HANDLE ?? null,
         rkey: process.env.ATPSYNC_VAULT_RKEY ?? null,
         name: process.env.ATPSYNC_VAULT_NAME ?? null,
       }));
       setInterval(() => {}, 1e6);`
    );
    process.env.ATPSYNC_PASSPHRASE = 'secret-pass';
    process.env.ATPSYNC_APP_PASSWORD = 'secret-app';
    process.env.ATPSYNC_HANDLE = 'me.test';
    process.env.ATPSYNC_VAULT_RKEY = 'v1';
    process.env.ATPSYNC_VAULT_NAME = 'MyVault';

    await expect(
      startCommand(
        { loadConfig: async () => cfg, connect: async () => { throw new Error('unused'); }, lock: { wait: false, timeoutMs: 0 } },
        { execPath: process.execPath, cliPath: stub, waitMs: 300 }
      )
    ).rejects.toThrow(/timed out/);

    const leaked = JSON.parse(await fs.readFile(outFile, 'utf8'));
    expect(leaked).toEqual({ pass: null, app: null, handle: null, rkey: null, name: null });
  });
});

describe('MCP slug validation and annotations', () => {
  it('rejects slug injection and marks atpsync_publish destructiveHint: true', async () => {
    const { vaultDir } = await tempEnv();
    const cfg = await configuredCfg(vaultDir);
    await saveConfig(cfg);
    await fs.writeFile(path.join(vaultDir, 'post.md'), 'hello');
    const server = createMcpServer(
      {
        loadConfig: async () => cfg,
        connect: async () => ({ pds: new FakePds(), did: 'did:plc:me', pdsUrl: 'https://fake' }),
        lock: { wait: false, timeoutMs: 0 },
      },
      { execPath: process.execPath, cliPath: '/nonexistent' }
    );
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(b);

    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === 'atpsync_publish')?.annotations?.destructiveHint).toBe(true);

    const bad = await client.callTool({
      name: 'atpsync_publish',
      arguments: { path: 'post.md', slug: 'good\nevil_key: injected' },
    });
    expect(bad.isError).toBe(true);
    expect(await fs.readFile(path.join(vaultDir, 'post.md'), 'utf8')).toBe('hello');
  });
});

describe('setup validation & deferred vault creation', () => {
  it('unlockVault rejects unsupported formatVersion and invalid KDF params', async () => {
    const pds = new FakePds();
    const saltB64 = await toB64(new Uint8Array(16).fill(1));
    await pds.putRecord(
      VAULT_COLLECTION,
      'badver',
      { formatVersion: 99, kdf: { alg: 'argon2id13', saltB64, opsLimit: 2, memLimit: 32 * 1024 * 1024 } },
      null
    );
    await expect(unlockVault(pds, 'badver', 'pw')).rejects.toThrow(/formatVersion/i);

    await pds.putRecord(
      VAULT_COLLECTION,
      'badkdf',
      { formatVersion: 1, kdf: { alg: 'argon2id13', saltB64, opsLimit: 999999, memLimit: 32 * 1024 * 1024 } },
      null
    );
    await expect(unlockVault(pds, 'badkdf', 'pw')).rejects.toThrow(/opsLimit/i);
  });

  it('runSetup does not create vault directory when auth fails', async () => {
    const { root } = await tempEnv();
    const target = path.join(root, 'should-not-exist');
    process.env.ATPSYNC_HANDLE = 'me.test';
    process.env.ATPSYNC_APP_PASSWORD = 'bad';
    const io: SetupIO = {
      cwd: root,
      hasUI: false,
      vaultDir: target,
      input: async () => undefined,
      select: async () => undefined,
      notify: () => {},
    };
    await expect(
      runSetup(io, {
        login: async () => {
          throw Object.assign(new Error('Invalid'), { status: 401, error: 'AuthenticationRequired' });
        },
      })
    ).rejects.toMatchObject({ code: 'AUTH' });
    await expect(fs.access(target)).rejects.toThrow();
  });
});

describe('subscription tooBig, #sync, fast-DID-filter, and error sanitization', () => {
  function makeFrame(header: object, body: object): Uint8Array {
    const h = encode(header);
    const b = encode(body);
    const out = new Uint8Array(h.length + b.length);
    out.set(h, 0);
    out.set(b, h.length);
    return out;
  }

  it('isRelevantCommit accepts tooBig commits and #sync frames for our DID', () => {
    const me = 'did:plc:me';
    expect(isRelevantCommit(decodeFrame(makeFrame({ op: 1, t: '#commit' }, { repo: me, tooBig: true, ops: [] }))!, me)).toBe(true);
    expect(isRelevantCommit(decodeFrame(makeFrame({ op: 1, t: '#commit' }, { repo: 'did:plc:other', tooBig: true, ops: [] }))!, me)).toBe(false);
    expect(isRelevantCommit(decodeFrame(makeFrame({ op: 1, t: '#sync' }, { did: me }))!, me)).toBe(true);
    expect(isRelevantCommit(decodeFrame(makeFrame({ op: 1, t: '#sync' }, { did: 'did:plc:other' }))!, me)).toBe(false);
  });

  it('strips newlines from logged remote error frames and fast-skips foreign DIDs', async () => {
    const wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    const pdsUrl = `http://127.0.0.1:${(wss.address() as AddressInfo).port}`;
    const logs: string[] = [];
    let relevant = 0;

    wss.on('connection', (s) => {
      // Malformed body with foreign DID: fast DID check skips decoding body without error.
      const foreign = Buffer.concat([encode({ op: 1, t: '#commit' }), Buffer.from('did:plc:someoneelse\xff\xff')]);
      s.send(foreign);
      // #sync for our DID triggers onRelevant
      s.send(makeFrame({ op: 1, t: '#sync' }, { did: 'did:plc:me' }));
      // Error frame with CRLF injection
      s.send(makeFrame({ op: -1 }, { error: 'Bad\r\nInjected', message: 'line1\nline2' }));
    });

    const sub = new RepoSubscription({
      resolveTarget: async () => ({ pdsUrl, did: 'did:plc:me' }),
      onRelevant: () => relevant++,
      onState: () => {},
      log: (m) => logs.push(m),
      minBackoffMs: 500,
      maxBackoffMs: 1000,
    });
    sub.start();
    try {
      await waitFor(() => relevant >= 1 && logs.some((l) => l.includes('event stream error')));
      const errLog = logs.find((l) => l.includes('event stream error'))!;
      expect(errLog).not.toMatch(/[\r\n]/);
      expect(errLog).toContain('Bad Injected line1 line2');
    } finally {
      sub.stop();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });
});

describe('SyncScheduler hardening', () => {
  afterEach(() => vi.useRealTimers());

  it('does not postpone an earlier armed fs run when remote arrives near its deadline', async () => {
    vi.useFakeTimers();
    const runs: string[] = [];
    const s = new SyncScheduler(async (r) => {
      runs.push(r);
      return 'ok';
    });
    s.trigger('fs'); // armed for t=2000
    await vi.advanceTimersByTimeAsync(1800);
    s.trigger('remote'); // would target t=2300 > 2000: must NOT postpone!
    await vi.advanceTimersByTimeAsync(200);
    expect(runs).toEqual(['fs']);
    await s.stop();
  });

  it('caps continuous fs debounce at maxDebounceMs and backs off busy retries', async () => {
    vi.useFakeTimers();
    const runs: string[] = [];
    let busyLeft = 2;
    const s = new SyncScheduler(
      async (r) => {
        runs.push(r);
        if (busyLeft > 0) {
          busyLeft--;
          return 'busy';
        }
        return 'ok';
      },
      { maxDebounceMs: 5000, busyRetryMs: 100, maxBusyRetryMs: 1000 }
    );
    // Continuous fs events every 500ms for 6s -> must flush at 5000ms cap.
    for (let i = 0; i < 10; i++) {
      s.trigger('fs');
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(runs).toEqual(['fs']); // first attempt returned 'busy', armed 100ms retry
    await vi.advanceTimersByTimeAsync(100);
    expect(runs).toEqual(['fs', 'fs']); // second attempt returned 'busy', armed 200ms retry (doubled!)
    await vi.advanceTimersByTimeAsync(199);
    expect(runs).toEqual(['fs', 'fs']);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toEqual(['fs', 'fs', 'fs']);
    await s.stop();
  });
});

describe('CLI arg validation and --json parseArgs error', () => {
  function cliEnv(): { e: CliEnv; out: string[]; err: string[] } {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      e: {
        io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) },
        deps: {
          loadConfig: async () => ({ ...DEFAULT_CONFIG }),
          connect: async () => { throw new Error('unused'); },
          lock: { wait: false, timeoutMs: 0 },
        },
        ctl: { execPath: process.execPath, cliPath: '/nonexistent' },
        cwd: process.cwd(),
      },
    };
  }

  it('emits JSON USAGE error on unknown flag when --json is passed', async () => {
    const { e, out } = cliEnv();
    expect(await main(['status', '--bogus', '--json'], e)).toBe(2);
    expect(JSON.parse(out.join(''))).toMatchObject({ ok: false, error: { code: 'USAGE' } });
  });

  it('rejects extra positional arguments on setup, publish, and unpublish', async () => {
    const { e } = cliEnv();
    expect(await main(['setup', 'dir1', 'dir2'], e)).toBe(2);
    expect(await main(['publish', 'a.md', 'slug', 'extra'], e)).toBe(2);
    expect(await main(['unpublish', 'a.md', 'extra'], e)).toBe(2);
  });
});

describe('Battery & echo optimizations (FsVaultAdapter + subscription)', () => {
  it('FsVaultAdapter marks own writes for fs.watch suppression and caches unchanged markdown reads', async () => {
    const { vaultDir } = await tempEnv();
    const adapter = new FsVaultAdapter(vaultDir, () => []);
    expect(adapter.isOwnChange('pulled.md')).toBe(false);
    await adapter.write('pulled.md', 'hello');
    expect(adapter.isOwnChange('pulled.md')).toBe(true);

    const first = await adapter.readAll();
    expect(first).toEqual([{ path: 'pulled.md', content: 'hello' }]);
    const second = await adapter.readAll();
    expect(second).toEqual([{ path: 'pulled.md', content: 'hello' }]);
  });

  it('relevantOpPaths extracts app.notesky.* op paths for commit-echo suppression', async () => {
    const { relevantOpPaths } = await import('../src/subscription');
    expect(
      relevantOpPaths(
        {
          header: { op: 1, t: '#commit' },
          body: {
            repo: 'did:plc:me',
            ops: [{ path: 'app.notesky.note/abc' }, { path: 'app.bsky.feed.post/xyz' }],
          },
        },
        'did:plc:me'
      )
    ).toEqual(['app.notesky.note/abc']);

    expect(
      relevantOpPaths(
        { header: { op: 1, t: '#commit' }, body: { repo: 'did:plc:me', tooBig: true, ops: [] } },
        'did:plc:me'
      )
    ).toEqual([]);
  });

  it('DEFAULT_IGNORES includes .trash/ and FsVaultAdapter syncs empty folder create/delete safely', async () => {
    const { DEFAULT_IGNORES } = await import('../src/config');
    expect(DEFAULT_IGNORES).toContain('.trash/');

    const { vaultDir } = await tempEnv();
    const adapter = new FsVaultAdapter(vaultDir, () => [...DEFAULT_IGNORES]);
    await adapter.createFolder('empty-a/nested');
    await fs.mkdir(path.join(vaultDir, '.trash', 'deleted-dir'), { recursive: true });
    expect((await adapter.readAllFolders()).sort()).toEqual(['empty-a', 'empty-a/nested']);

    // Non-empty folder is NOT removed by removeFolder
    await fs.writeFile(path.join(vaultDir, 'empty-a/nested/keep.md'), 'hi');
    await adapter.removeFolder('empty-a/nested');
    expect(await adapter.readAllFolders()).toContain('empty-a/nested');

    // Empty folder (even with .DS_Store) IS removed by removeFolder
    await fs.rm(path.join(vaultDir, 'empty-a/nested/keep.md'));
    await fs.writeFile(path.join(vaultDir, 'empty-a/nested/.DS_Store'), 'junk');
    await adapter.removeFolder('empty-a/nested');
    await adapter.removeFolder('empty-a');
    expect(await adapter.readAllFolders()).toEqual([]);
  });
});
