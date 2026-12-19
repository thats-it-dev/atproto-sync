export type AuthMode = 'oauth' | 'app-password';

export interface AtprotoSyncSettings {
  identifier: string;
  appPassword: string;
  /** The sign-in method the user chose; only that method's credentials are used. */
  authMode: AuthMode;
  /** DID of the OAuth session to restore on load. */
  authDid: string;
  /** DID that owns the bound vaultRkey/masterKeyB64/sync index (guards cross-account switches). */
  vaultOwnerDid?: string;
  /** Direct PDS URL, skipping handle resolution (self-hosted / local testing). */
  pdsUrlOverride: string;
  /** rkey of the app.notesky.vault record; set during onboarding. */
  vaultRkey: string;
  /** Cached master key (base64, device-local); set after passphrase entry. */
  masterKeyB64: string;
  syncIntervalMinutes: number;
  ignorePatterns: string[];
  /** True after an abandoned setup was rolled back; drives the alert status icon. */
  setupIncomplete: boolean;
}

export const DEFAULT_SETTINGS: AtprotoSyncSettings = {
  identifier: '',
  appPassword: '',
  authMode: 'oauth',
  authDid: '',
  vaultOwnerDid: '',
  pdsUrlOverride: '',
  vaultRkey: '',
  masterKeyB64: '',
  syncIntervalMinutes: 5,
  ignorePatterns: [],
  setupIncomplete: false,
};

/** Clamp sync interval to a finite number >= 1 minute, falling back to default. */
export function sanitizeSyncIntervalMinutes(value: unknown): number {
  if (value === '' || value === null || value === undefined) {
    return DEFAULT_SETTINGS.syncIntervalMinutes;
  }
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return DEFAULT_SETTINGS.syncIntervalMinutes;
  return Math.max(1, num);
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Validate an optional PDS URL override: empty string clears it; otherwise
 * require https: (or http: only for loopback hosts during local testing).
 */
export function validatePdsUrlOverride(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('PDS URL must be a valid URL (e.g. https://pds.example.com).');
  }
  if (parsed.protocol === 'https:') return trimmed;
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return trimmed;
  }
  throw new Error('PDS URL must use https:// (http:// is only allowed for localhost).');
}

/**
 * Merge saved settings over the defaults. A saved blob without an authMode
 * keeps whichever credential it holds rather than taking the new default.
 */
export function resolveSettings(saved: Partial<AtprotoSyncSettings> | null): AtprotoSyncSettings {
  const merged = { ...DEFAULT_SETTINGS, ...(saved ?? {}) };
  merged.syncIntervalMinutes = sanitizeSyncIntervalMinutes(merged.syncIntervalMinutes);
  if (!saved?.authMode) {
    merged.authMode = !merged.authDid && merged.appPassword ? 'app-password' : 'oauth';
  }
  return merged;
}

/** Whether the chosen method has the credentials it needs. */
export function hasAuth(s: AtprotoSyncSettings): boolean {
  return s.authMode === 'oauth' ? Boolean(s.authDid) : Boolean(s.identifier && s.appPassword);
}

/** True when the vault is currently associated with a different DID than `newDid`. */
export function isDifferentAccount(s: AtprotoSyncSettings, newDid: string): boolean {
  const knownDid = s.vaultOwnerDid || s.authDid;
  return Boolean(knownDid && newDid && knownDid !== newDid);
}
