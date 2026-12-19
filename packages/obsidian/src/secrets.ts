import type { AtprotoSyncSettings } from './auth-settings';

/** Minimal subset of Obsidian's SecretStorage API (added in Obsidian 1.11.4). */
export interface SecretStorageLike {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
}

/** FNV-1a 32-bit hash as lowercase hex, used to avoid collisions when sanitizing vault IDs. */
function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

const VALID_SEGMENT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Convert an arbitrary vault identifier into a valid Obsidian SecretStorage ID
 * segment (lowercase alphanumeric with optional single dashes).
 */
export function safeSecretVaultId(vaultId: string): string {
  const trimmed = vaultId.trim();
  if (trimmed.length > 0 && trimmed.length <= 48 && VALID_SEGMENT_RE.test(trimmed)) {
    return trimmed;
  }
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  const suffix = fnv1aHex(vaultId);
  return slug ? `${slug}-${suffix}` : `v-${suffix}`;
}

export function secretIdsForVault(vaultId: string): {
  masterKeyId: string;
  appPasswordId: string;
} {
  const safeId = safeSecretVaultId(vaultId);
  return {
    masterKeyId: `atproto-sync-${safeId}-master-key`,
    appPasswordId: `atproto-sync-${safeId}-app-password`,
  };
}

/**
 * Stores vault-scoped sensitive credentials (`masterKeyB64`, `appPassword`) in
 * Obsidian's OS-keychain-backed `secretStorage` when available, gracefully
 * falling back to IndexedDB settings in mocks/tests or older Obsidian builds.
 */
export class VaultSecrets {
  readonly masterKeyId: string;
  readonly appPasswordId: string;
  private readonly storage: SecretStorageLike | null;

  constructor(storage: SecretStorageLike | null | undefined, vaultId: string) {
    const ids = secretIdsForVault(vaultId);
    this.masterKeyId = ids.masterKeyId;
    this.appPasswordId = ids.appPasswordId;
    this.storage =
      storage &&
      typeof storage.getSecret === 'function' &&
      typeof storage.setSecret === 'function'
        ? storage
        : null;
  }

  get isAvailable(): boolean {
    return this.storage !== null;
  }

  /**
   * Populate `settings.masterKeyB64` and `settings.appPassword` from
   * `secretStorage`, migrating any legacy plaintext values that were still
   * present in the raw IndexedDB settings blob.
   *
   * Returns `true` when IndexedDB should be re-saved immediately to strip
   * migrated secret fields from the stored blob.
   */
  hydrateAndMigrate(
    settings: AtprotoSyncSettings,
    rawSaved: Record<string, unknown> | null
  ): boolean {
    if (!this.storage) return false;

    const storedMasterKey = this.storage.getSecret(this.masterKeyId) ?? '';
    const storedAppPassword = this.storage.getSecret(this.appPasswordId) ?? '';
    let needsStrip = false;

    if (rawSaved && Object.prototype.hasOwnProperty.call(rawSaved, 'masterKeyB64')) {
      needsStrip = true;
      const legacy = typeof rawSaved.masterKeyB64 === 'string' ? rawSaved.masterKeyB64 : '';
      if (legacy && !storedMasterKey) {
        this.storage.setSecret(this.masterKeyId, legacy);
        settings.masterKeyB64 = legacy;
      } else {
        settings.masterKeyB64 = storedMasterKey;
      }
    } else {
      settings.masterKeyB64 = storedMasterKey;
    }

    if (rawSaved && Object.prototype.hasOwnProperty.call(rawSaved, 'appPassword')) {
      needsStrip = true;
      const legacy = typeof rawSaved.appPassword === 'string' ? rawSaved.appPassword : '';
      if (legacy && !storedAppPassword) {
        this.storage.setSecret(this.appPasswordId, legacy);
        settings.appPassword = legacy;
      } else {
        settings.appPassword = storedAppPassword;
      }
    } else {
      settings.appPassword = storedAppPassword;
    }

    // Re-evaluate implicit authMode for legacy blobs lacking authMode once appPassword is hydrated.
    if (rawSaved && !rawSaved.authMode && !settings.authDid && settings.appPassword) {
      settings.authMode = 'app-password';
    }

    return needsStrip;
  }

  /**
   * Persist sensitive fields to `secretStorage` and return the settings object
   * to write to IndexedDB (with secret fields stripped when `secretStorage` is
   * available, or unchanged when falling back).
   */
  persistAndStrip(settings: AtprotoSyncSettings): Record<string, unknown> {
    if (!this.storage) {
      return { ...settings };
    }
    this.storage.setSecret(this.masterKeyId, settings.masterKeyB64);
    this.storage.setSecret(this.appPasswordId, settings.appPassword);
    const { masterKeyB64: _mk, appPassword: _pw, ...rest } = settings;
    return rest;
  }
}
