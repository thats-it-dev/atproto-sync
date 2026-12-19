import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import AtprotoSyncPlugin from '../src/main';
import { IndexedDbStore } from '../src/store';
import { VaultSecrets } from '../src/secrets';
import { DEFAULT_SETTINGS } from '../src/auth-settings';
import { unlockVault } from '../src/onboarding';
import { isSafeHttpUrl } from '../src/ui';

function makeTestPlugin(vaultId: string) {
  const plugin = new AtprotoSyncPlugin({} as never, {} as never);
  plugin.store = new IndexedDbStore(vaultId);
  plugin.secrets = new VaultSecrets(undefined, vaultId);
  plugin.oauth = {
    logout: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
    hasPendingSignIn: vi.fn(() => false),
  } as never;
  // Provide minimal statusBar and window timers for methods called outside onload().
  (plugin as unknown as { statusBar: Record<string, unknown> }).statusBar = {
    setAttr: vi.fn(),
    querySelector: vi.fn(() => null),
  };
  return plugin;
}

beforeEach(() => {
  if (typeof globalThis.window === 'undefined') {
    (globalThis as unknown as { window: typeof globalThis }).window = globalThis;
  }
});

describe('AtprotoSyncPlugin cross-account isolation & auth lifecycle', () => {
  it('wipes vault binding and sync index when signing into a different DID', async () => {
    const plugin = makeTestPlugin('vault-switch-test');
    plugin.settings = {
      ...DEFAULT_SETTINGS,
      authMode: 'oauth',
      authDid: 'did:plc:accountaaaaaaaaaaaaaaaaa',
      vaultOwnerDid: 'did:plc:accountaaaaaaaaaaaaaaaaa',
      vaultRkey: 'vault-old',
      masterKeyB64: 'secret-key',
    };
    await plugin.store.save([
      { path: 'a.md', rkey: 'r1', baseContent: 'hello', lastCid: 'cid1' },
    ]);

    // Same account: no wipe
    expect(await plugin.resetIfDifferentAccount('did:plc:accountaaaaaaaaaaaaaaaaa')).toBe(false);
    expect(plugin.settings.vaultRkey).toBe('vault-old');
    expect(await plugin.store.load()).toHaveLength(1);

    // Different account: clears vault binding, master key, owner DID, and wipes sync index
    expect(await plugin.resetIfDifferentAccount('did:plc:accountbbbbbbbbbbbbbbbbb')).toBe(true);
    expect(plugin.settings.vaultRkey).toBe('');
    expect(plugin.settings.masterKeyB64).toBe('');
    expect(plugin.settings.vaultOwnerDid).toBe('');
    expect(await plugin.store.load()).toEqual([]);

    await plugin.store.close();
  });

  it('unconditionally wipes sync index and clears credentials in disconnectAccount()', async () => {
    const plugin = makeTestPlugin('vault-disconnect-test');
    const deleteSession = vi.fn(async () => {});
    plugin.pdsClient = { did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', deleteSession } as never;
    plugin.settings = {
      ...DEFAULT_SETTINGS,
      authMode: 'app-password',
      identifier: 'alice.bsky.social',
      appPassword: 'pw',
      vaultOwnerDid: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
      vaultRkey: 'vault1',
      masterKeyB64: 'mk1',
    };
    await plugin.store.save([
      { path: 'note.md', rkey: 'r1', baseContent: 'hi', lastCid: 'c1' },
    ]);

    await plugin.disconnectAccount();

    expect(deleteSession).toHaveBeenCalledTimes(1);
    expect(plugin.settings.identifier).toBe('');
    expect(plugin.settings.appPassword).toBe('');
    expect(plugin.settings.masterKeyB64).toBe('');
    expect(plugin.settings.vaultRkey).toBe('');
    expect(plugin.settings.vaultOwnerDid).toBe('');
    expect(await plugin.store.load()).toEqual([]);

    plugin.onunload();
    await plugin.store.close();
  });

  it('coalesces concurrent runSync() calls into a guaranteed follow-up pass', async () => {
    const plugin = makeTestPlugin('vault-pending-sync');
    let resolveFirst!: () => void;
    let calls = 0;
    const syncSpy = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        await new Promise<void>((r) => {
          resolveFirst = r;
        });
      }
    });
    (plugin as unknown as { engine: { sync: () => Promise<void> } }).engine = { sync: syncSpy };

    const first = plugin.runSync(false);
    const second = plugin.runSync(true);
    const third = plugin.runSync(true);

    expect(syncSpy).toHaveBeenCalledTimes(1);
    resolveFirst();

    const [ok1, ok2, ok3] = await Promise.all([first, second, third]);
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(ok3).toBe(true);
    // First pass + exactly one coalesced follow-up pass.
    expect(syncSpy).toHaveBeenCalledTimes(2);

    plugin.onunload();
    await plugin.store.close();
  });
});

describe('onboarding unlockVault validation', () => {
  it('rejects unsupported formatVersion and invalid KDF params before deriving key', async () => {
    const basePlugin = {
      settings: { ...DEFAULT_SETTINGS },
      saveSettings: vi.fn(async () => {}),
    };

    // Unsupported formatVersion
    const p1 = {
      ...basePlugin,
      pdsClient: {
        did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
        getRecord: vi.fn(async () => ({
          cid: 'c1',
          value: {
            formatVersion: 2,
            kdf: { alg: 'argon2id13', saltB64: 'AAAAAAAAAAAAAAAAAAAAAA', opsLimit: 2, memLimit: 33554432 },
            checkValue: { nonce: 'a', ciphertext: 'b' },
          },
        })),
      },
    };
    await expect(unlockVault(p1 as never, 'v1', 'pass')).rejects.toThrow(/formatVersion/);

    // Out-of-bounds KDF memLimit (e.g. 10 GB DoS payload)
    const p2 = {
      ...basePlugin,
      pdsClient: {
        did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
        getRecord: vi.fn(async () => ({
          cid: 'c1',
          value: {
            formatVersion: 1,
            kdf: {
              alg: 'argon2id13',
              saltB64: 'AAAAAAAAAAAAAAAAAAAAAA',
              opsLimit: 2,
              memLimit: 10 * 1024 * 1024 * 1024,
            },
            checkValue: { nonce: 'a', ciphertext: 'b' },
          },
        })),
      },
    };
    await expect(unlockVault(p2 as never, 'v1', 'pass')).rejects.toThrow(/Invalid KDF memLimit/);
  });
});

describe('ui.isSafeHttpUrl', () => {
  it('allows only http: and https: URLs', () => {
    expect(isSafeHttpUrl('https://notesky.app/oauth')).toBe(true);
    expect(isSafeHttpUrl('http://localhost:3000/callback')).toBe(true);
    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpUrl('data:text/html,hi')).toBe(false);
    expect(isSafeHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeHttpUrl('not-a-url')).toBe(false);
  });
});
