/** Pure ignore-pattern matching (no Obsidian imports so it stays unit-testable). */

function globToRegExp(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          // "**/foo" matches both "foo" at root and "a/b/foo"
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i++;
        }
      } else {
        re += '[^/]*';
      }
    } else if ('\\^$.|?+()[]{}'.includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  return new RegExp(`^${re}$`);
}

export function isIgnored(path: string, patterns: string[]): boolean {
  const normPath = path.normalize('NFC');
  for (const raw of patterns) {
    const pat = raw.trim().replace(/^\/+/, '');
    if (!pat) continue;
    if (pat.includes('*')) {
      if (globToRegExp(pat).test(normPath)) return true;
    } else {
      const prefix = pat.endsWith('/') ? pat.slice(0, -1) : pat;
      if (normPath === prefix || normPath.startsWith(`${prefix}/`)) return true;
    }
  }
  return false;
}
