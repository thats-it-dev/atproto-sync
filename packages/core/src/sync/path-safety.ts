/**
 * Shared vault path validation for both core sync and platform adapters.
 * Rejects traversal, absolute/UNC/backslash paths, control chars, and
 * reserved internal directories (.atpsync, .git, .obsidian, etc.).
 */

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

/** Top-level directories that remote sync must never write to or delete from. */
export const RESERVED_DIRS = ['.atpsync', '.git', '.obsidian'] as const;

export interface ValidatePathOptions {
  /** Extra top-level directory names (without slashes) to reject, e.g. 'Sync Conflicts' or custom Obsidian configDir. */
  forbiddenPrefixes?: string[];
}

/**
 * Validate and NFC-normalize a relative POSIX vault path. Throws if unsafe.
 */
export function validateVaultPath(rawPath: string, opts: ValidatePathOptions = {}): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new Error('Unsafe vault path: empty path');
  }
  const normalized = rawPath.normalize('NFC');
  if (CONTROL_CHARS_RE.test(normalized)) {
    throw new Error(`Unsafe vault path (control characters): ${rawPath}`);
  }
  if (normalized.includes('\\')) {
    throw new Error(`Unsafe vault path (backslash): ${rawPath}`);
  }
  if (normalized.startsWith('/') || normalized.endsWith('/')) {
    throw new Error(`Unsafe vault path (leading/trailing slash): ${rawPath}`);
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new Error(`Unsafe vault path (invalid segment): ${rawPath}`);
    }
  }
  const top = segments[0];
  if ((RESERVED_DIRS as readonly string[]).includes(top)) {
    throw new Error(`Unsafe vault path (reserved directory): ${rawPath}`);
  }
  if (opts.forbiddenPrefixes) {
    for (const prefix of opts.forbiddenPrefixes) {
      const clean = prefix.replace(/^\/+|\/+$/g, '').normalize('NFC');
      if (!clean) continue;
      if (normalized === clean || normalized.startsWith(`${clean}/`)) {
        throw new Error(`Unsafe vault path (forbidden prefix "${clean}"): ${rawPath}`);
      }
    }
  }
  return normalized;
}

export function isSafeVaultPath(rawPath: string, opts: ValidatePathOptions = {}): boolean {
  try {
    validateVaultPath(rawPath, opts);
    return true;
  } catch {
    return false;
  }
}
