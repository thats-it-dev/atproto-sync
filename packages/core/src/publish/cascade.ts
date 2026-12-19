import type { LocalFile } from '../sync/reconcile';
import { extractEmbedTargets, isPublicNote } from './frontmatter';

function resolveRelativePath(notePath: string, target: string): string | null {
  const baseParts = notePath.normalize('NFC').split('/').slice(0, -1);
  const parts = target.startsWith('/') ? [] : [...baseParts];
  for (const seg of target.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null; // escapes vault root
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.length > 0 ? parts.join('/') : null;
}

/**
 * An attachment is public iff some public local note embeds it — derived
 * state, nothing stored. Embed targets resolve Obsidian-style:
 * - Explicit paths (containing '/') match exact vault path (or note-relative
 *   for './' / '../') and NEVER fall back to an unrelated folder's basename.
 * - Bare filenames (no '/') match exact root path first, then unique basename.
 */
export function resolvePublicAttachments(
  localNotes: LocalFile[],
  attachmentPaths: string[]
): Set<string> {
  const byBasename = new Map<string, string[]>();
  const pathByNfc = new Map<string, string>();
  for (const rawPath of attachmentPaths) {
    const nfc = rawPath.normalize('NFC');
    pathByNfc.set(nfc, rawPath);
    const base = nfc.split('/').pop()!;
    const group = byBasename.get(base);
    if (group) group.push(rawPath);
    else byBasename.set(base, [rawPath]);
  }

  const result = new Set<string>();
  for (const note of localNotes) {
    if (!isPublicNote(note.content)) continue;
    for (const target of extractEmbedTargets(note.content)) {
      const normalized = target.normalize('NFC');
      if (normalized.startsWith('./') || normalized.startsWith('../')) {
        const resolved = resolveRelativePath(note.path, normalized);
        if (resolved && pathByNfc.has(resolved)) {
          result.add(pathByNfc.get(resolved)!);
        }
        continue;
      }
      const stripped = normalized.replace(/^\/+/, '');
      if (pathByNfc.has(stripped)) {
        result.add(pathByNfc.get(stripped)!);
        continue;
      }
      if (!stripped.includes('/')) {
        const candidates = byBasename.get(stripped);
        if (candidates?.length === 1) result.add(candidates[0]);
      }
    }
  }
  return result;
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
  pdf: 'application/pdf',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
};

export function mimeFromPath(path: string): string {
  const base = path.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return 'application/octet-stream';
  const ext = base.slice(dot + 1).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}
