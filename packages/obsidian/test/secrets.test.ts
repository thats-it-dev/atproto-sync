import { describe, it, expect } from 'vitest';
import { DEFAULT_SETTINGS, resolveSettings } from '../src/auth-settings';
import { SecretStorageLike, VaultSecrets, secretIdsForVault } from '../src/secrets';

function makeMemorySecretStorage(): SecretStorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getSecret(id: string): string | null {
      if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`Invalid secret ID: ${id}`);
      return data.has(id) ? data.get(id)! : null;
    },
    setSecret(id: string, secret: string): void {
      if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`Invalid secret ID: ${id}`);
      data.set(id, secret);
    },
  };
}

describe('VaultSecrets', () => {
  it('generates valid lowercase-alphanumeric-dash secret IDs scoped to the vault ID', () => {
    const simple = secretIdsForVault('a1b2c3d4e5f60718');
    expect(simple.masterKeyId).toBe('atproto-sync-a1b2c3d4e5f60718-master-key');
    expect(simple.appPasswordId).toBe('atproto-sync-a1b2c3d4e5f60718-app-password');

    const fancy1 = secretIdsForVault('My Vault!');
    const fancy2 = secretIdsForVault('my-vault');
    expect(fancy1.masterKeyId).toMatch(/^[a-z0-9-]+$/);
    expect(fancy1.appPasswordId).toMatch(/^[a-z0-9-]+$/);
    expect(fancy1.masterKeyId).not.toBe(fancy2.masterKeyId);
  });

  it('migrates legacy masterKeyB64 and appPassword out of IndexedDB settings and strips them on persist', () => {
    const storage = makeMemorySecretStorage();
    const secrets = new VaultSecrets(storage, 'vault-abc');

    const rawSaved = {
      identifier: 'alice.bsky.social',
      appPassword: 'legacy-app-password',
      masterKeyB64: 'legacy-master-key',
      vaultRkey: 'vault1',
    };
    const settings = resolveSettings(rawSaved);
    const needsStrip = secrets.hydrateAndMigrate(settings, rawSaved);

    expect(needsStrip).toBe(true);
    expect(settings.masterKeyB64).toBe('legacy-master-key');
    expect(settings.appPassword).toBe('legacy-app-password');
    expect(storage.getSecret(secrets.masterKeyId)).toBe('legacy-master-key');
    expect(storage.getSecret(secrets.appPasswordId)).toBe('legacy-app-password');

    const persisted = secrets.persistAndStrip(settings);
    expect('masterKeyB64' in persisted).toBe(false);
    expect('appPassword' in persisted).toBe(false);
    expect(persisted.vaultRkey).toBe('vault1');

    // Subsequent load from stripped IndexedDB blob hydrates secrets back into memory without re-migrating.
    const reloaded = resolveSettings(persisted);
    const needsStripAgain = secrets.hydrateAndMigrate(reloaded, persisted);
    expect(needsStripAgain).toBe(false);
    expect(reloaded.masterKeyB64).toBe('legacy-master-key');
    expect(reloaded.appPassword).toBe('legacy-app-password');
  });

  it('falls back cleanly to persisting in settings when secretStorage is unavailable', () => {
    const secrets = new VaultSecrets(undefined, 'vault-fallback');
    expect(secrets.isAvailable).toBe(false);

    const settings = {
      ...DEFAULT_SETTINGS,
      masterKeyB64: 'mk-fallback',
      appPassword: 'pw-fallback',
    };
    expect(secrets.hydrateAndMigrate(settings, { ...settings })).toBe(false);
    const persisted = secrets.persistAndStrip(settings);
    expect(persisted.masterKeyB64).toBe('mk-fallback');
    expect(persisted.appPassword).toBe('pw-fallback');
  });
});
