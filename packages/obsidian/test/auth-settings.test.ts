import { describe, it, expect } from 'vitest';
import {
  DEFAULT_SETTINGS,
  hasAuth,
  isDifferentAccount,
  resolveSettings,
  sanitizeSyncIntervalMinutes,
  validatePdsUrlOverride,
} from '../src/auth-settings';

describe('resolveSettings', () => {
  it('defaults a fresh install to OAuth', () => {
    expect(resolveSettings(null).authMode).toBe('oauth');
    expect(resolveSettings({}).authMode).toBe('oauth');
  });

  it('keeps a saved method', () => {
    expect(resolveSettings({ authMode: 'app-password', appPassword: 'pw' }).authMode).toBe(
      'app-password'
    );
    expect(resolveSettings({ authMode: 'oauth', authDid: 'did:plc:x' }).authMode).toBe('oauth');
  });

  it('keeps an existing app-password user on app passwords when authMode is missing', () => {
    expect(resolveSettings({ identifier: 'me.test', appPassword: 'pw' }).authMode).toBe(
      'app-password'
    );
  });

  it('treats a saved OAuth session as OAuth when authMode is missing', () => {
    expect(resolveSettings({ authDid: 'did:plc:x', appPassword: 'stale' }).authMode).toBe('oauth');
  });

  it('sanitizes NaN / non-finite / sub-1 syncIntervalMinutes values', () => {
    expect(resolveSettings({ syncIntervalMinutes: Number.NaN }).syncIntervalMinutes).toBe(5);
    expect(resolveSettings({ syncIntervalMinutes: Number.POSITIVE_INFINITY }).syncIntervalMinutes).toBe(5);
    expect(resolveSettings({ syncIntervalMinutes: 0 }).syncIntervalMinutes).toBe(1);
    expect(resolveSettings({ syncIntervalMinutes: -10 }).syncIntervalMinutes).toBe(1);
    expect(resolveSettings({ syncIntervalMinutes: 15 }).syncIntervalMinutes).toBe(15);
  });
});

describe('sanitizeSyncIntervalMinutes', () => {
  it('guards NaN, Infinity, empty strings, and invalid inputs', () => {
    expect(sanitizeSyncIntervalMinutes(Number.NaN)).toBe(DEFAULT_SETTINGS.syncIntervalMinutes);
    expect(sanitizeSyncIntervalMinutes(Infinity)).toBe(DEFAULT_SETTINGS.syncIntervalMinutes);
    expect(sanitizeSyncIntervalMinutes(-Infinity)).toBe(DEFAULT_SETTINGS.syncIntervalMinutes);
    expect(sanitizeSyncIntervalMinutes('')).toBe(DEFAULT_SETTINGS.syncIntervalMinutes);
    expect(sanitizeSyncIntervalMinutes('not-a-number')).toBe(DEFAULT_SETTINGS.syncIntervalMinutes);
    expect(sanitizeSyncIntervalMinutes(0)).toBe(1);
    expect(sanitizeSyncIntervalMinutes(-3)).toBe(1);
    expect(sanitizeSyncIntervalMinutes('10')).toBe(10);
  });
});

describe('validatePdsUrlOverride', () => {
  it('allows empty, https, and loopback http URLs while rejecting insecure or malformed URLs', () => {
    expect(validatePdsUrlOverride('')).toBe('');
    expect(validatePdsUrlOverride('   ')).toBe('');
    expect(validatePdsUrlOverride('https://pds.example.com')).toBe('https://pds.example.com');
    expect(validatePdsUrlOverride('http://localhost:3000')).toBe('http://localhost:3000');
    expect(validatePdsUrlOverride('http://127.0.0.1:2583')).toBe('http://127.0.0.1:2583');

    expect(() => validatePdsUrlOverride('http://pds.example.com')).toThrow(/https:\/\//);
    expect(() => validatePdsUrlOverride('javascript:alert(1)')).toThrow(/https:\/\//);
    expect(() => validatePdsUrlOverride('not a url')).toThrow(/valid URL/);
  });
});

describe('hasAuth', () => {
  const s = { ...DEFAULT_SETTINGS, identifier: 'me.test', appPassword: 'pw', authDid: 'did:plc:x' };

  it('checks only the chosen method', () => {
    expect(hasAuth({ ...s, authMode: 'oauth', authDid: '' })).toBe(false);
    expect(hasAuth({ ...s, authMode: 'app-password', appPassword: '' })).toBe(false);
    expect(hasAuth({ ...s, authMode: 'oauth' })).toBe(true);
    expect(hasAuth({ ...s, authMode: 'app-password' })).toBe(true);
  });
});

describe('isDifferentAccount', () => {
  it('detects account switches via vaultOwnerDid or authDid', () => {
    expect(isDifferentAccount({ ...DEFAULT_SETTINGS }, 'did:plc:a')).toBe(false);
    expect(
      isDifferentAccount({ ...DEFAULT_SETTINGS, vaultOwnerDid: 'did:plc:a' }, 'did:plc:a')
    ).toBe(false);
    expect(
      isDifferentAccount({ ...DEFAULT_SETTINGS, vaultOwnerDid: 'did:plc:a' }, 'did:plc:b')
    ).toBe(true);
    expect(isDifferentAccount({ ...DEFAULT_SETTINGS, authDid: 'did:plc:a' }, 'did:plc:b')).toBe(
      true
    );
  });
});
