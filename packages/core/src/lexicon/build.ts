import type {
  AttachmentRecord,
  EncryptedAttachmentMeta,
  EncryptedContent,
  EncryptedFolderMeta,
  FolderRecord,
  NoteRecord,
  PlaintextContent,
} from './types';

export const NOTE_COLLECTION = 'app.notesky.note';
export const VAULT_COLLECTION = 'app.notesky.vault';
export const TOMBSTONE_COLLECTION = 'app.notesky.tombstone';
export const ATTACHMENT_COLLECTION = 'app.notesky.attachment';
export const FOLDER_COLLECTION = 'app.notesky.folder';

export const FORMAT_VERSION = 1;

const S32_CHAR = '234567abcdefghijklmnopqrstuvwxyz';
let lastTidTimestamp = 0n;
const tidClockId = BigInt(Math.floor(Math.random() * 1024));

function s32Encode(i: bigint, length: number): string {
  let out = '';
  let n = i;
  for (let k = 0; k < length; k++) {
    out = S32_CHAR[Number(n & 31n)] + out;
    n >>= 5n;
  }
  return out;
}

/**
 * Strict 13-character ATProto TID (base32-sortable, monotonically increasing).
 * Layout: 53-bit microsecond timestamp (top bit 0) + 10-bit random clock id = 63 bits.
 */
export function generateTid(): string {
  let nowUs = BigInt(Date.now()) * 1000n;
  if (nowUs <= lastTidTimestamp) nowUs = lastTidTimestamp + 1n;
  lastTidTimestamp = nowUs;
  const tidInt = ((nowUs & ((1n << 53n) - 1n)) << 10n) | tidClockId;
  return s32Encode(tidInt, 13);
}

export function isEncrypted(
  content: EncryptedContent | PlaintextContent
): content is EncryptedContent {
  if (typeof content !== 'object' || content === null) return false;
  if (content.$type === 'app.notesky.note#encrypted') return true;
  if (content.$type === 'app.notesky.note#plaintext') return false;
  return 'ciphertext' in content;
}

export function slugify(title: string): string {
  return title
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Title = basename of the path without the .md extension. */
export function titleFromPath(path: string): string {
  const base = path.split('/').pop() ?? path;
  return base.replace(/\.md$/i, '');
}

export interface PlaintextNoteInput {
  vault: string;
  path: string;
  text: string;
  createdAt: string;
  updatedAt: string;
  description?: string;
  tags?: string[];
  slug?: string;
}

export async function buildPlaintextNote(input: PlaintextNoteInput): Promise<NoteRecord> {
  const path = input.path.normalize('NFC');
  const title = titleFromPath(path);
  const derivedSlug = slugify(title) || 'untitled';
  const content: PlaintextContent = {
    $type: 'app.notesky.note#plaintext',
    path,
    title,
    slug: input.slug ?? derivedSlug,
    text: input.text,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.tags !== undefined ? { tags: input.tags } : {}),
  };
  return {
    $type: 'app.notesky.note',
    vault: input.vault,
    formatVersion: FORMAT_VERSION,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
    contentHash: await sha256Hex(input.text),
    content,
  };
}

export interface EncryptedAttachmentInput {
  vault: string;
  meta: EncryptedAttachmentMeta;
  /** Opaque BlobRef returned by uploadBlob, embedded verbatim. */
  blob: unknown;
  /** sha256 hex of the encrypted blob bytes (falls back to meta ciphertext hash if omitted). */
  contentHash?: string;
  createdAt?: string;
  updatedAt: string;
}

export async function buildEncryptedAttachment(
  input: EncryptedAttachmentInput
): Promise<AttachmentRecord> {
  const meta: EncryptedAttachmentMeta = {
    $type: 'app.notesky.attachment#encrypted',
    ...input.meta,
  };
  return {
    $type: 'app.notesky.attachment',
    vault: input.vault,
    formatVersion: FORMAT_VERSION,
    ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
    updatedAt: input.updatedAt,
    contentHash: input.contentHash ?? (await sha256Hex(meta.ciphertext)),
    blob: input.blob,
    meta,
  };
}

export interface PlaintextAttachmentInput {
  vault: string;
  path: string;
  mimeType: string;
  /** Opaque BlobRef returned by uploadBlob, embedded verbatim. */
  blob: unknown;
  /** sha256 hex of the (unencrypted) stored bytes. */
  contentHash: string;
  createdAt?: string;
  updatedAt: string;
}

export async function buildPlaintextAttachment(
  input: PlaintextAttachmentInput
): Promise<AttachmentRecord> {
  return {
    $type: 'app.notesky.attachment',
    vault: input.vault,
    formatVersion: FORMAT_VERSION,
    ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
    updatedAt: input.updatedAt,
    contentHash: input.contentHash,
    blob: input.blob,
    meta: {
      $type: 'app.notesky.attachment#plaintext',
      path: input.path.normalize('NFC'),
      mimeType: input.mimeType,
    },
  };
}

export interface EncryptedNoteInput {
  vault: string;
  content: EncryptedContent;
  createdAt?: string;
  updatedAt: string;
}

export async function buildEncryptedNote(input: EncryptedNoteInput): Promise<NoteRecord> {
  const content: EncryptedContent = {
    $type: 'app.notesky.note#encrypted',
    ...input.content,
  };
  return {
    $type: 'app.notesky.note',
    vault: input.vault,
    formatVersion: FORMAT_VERSION,
    ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
    updatedAt: input.updatedAt,
    contentHash: await sha256Hex(content.ciphertext),
    content,
  };
}

export interface EncryptedFolderInput {
  vault: string;
  meta: EncryptedFolderMeta;
  createdAt?: string;
  updatedAt: string;
}

export function buildEncryptedFolder(input: EncryptedFolderInput): FolderRecord {
  const meta: EncryptedFolderMeta = {
    $type: 'app.notesky.folder#encrypted',
    ...input.meta,
  };
  return {
    $type: 'app.notesky.folder',
    vault: input.vault,
    formatVersion: FORMAT_VERSION,
    ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
    updatedAt: input.updatedAt,
    meta,
  };
}

export interface PlaintextFolderInput {
  vault: string;
  path: string;
  createdAt?: string;
  updatedAt: string;
}

export function buildPlaintextFolder(input: PlaintextFolderInput): FolderRecord {
  return {
    $type: 'app.notesky.folder',
    vault: input.vault,
    formatVersion: FORMAT_VERSION,
    ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
    updatedAt: input.updatedAt,
    meta: {
      $type: 'app.notesky.folder#plaintext',
      path: input.path.normalize('NFC'),
    },
  };
}
