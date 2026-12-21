import sodium from 'libsodium-wrappers-sumo';
import type { EncryptedFolderMeta } from '../lexicon/types';
import { decrypt, encrypt, fromB64, generateNoteKey, toB64, unwrapKey, wrapKey } from './box';

export interface FolderPayload {
  path: string;
}

export async function encryptFolder(
  payload: FolderPayload,
  masterKey: Uint8Array
): Promise<EncryptedFolderMeta> {
  await sodium.ready;
  const folderKey = await generateNoteKey();
  try {
    const plaintext = JSON.stringify({ path: payload.path.normalize('NFC') });
    const contentBox = await encrypt(new TextEncoder().encode(plaintext), folderKey);
    const wrapped = await wrapKey(folderKey, masterKey);
    return {
      $type: 'app.notesky.folder#encrypted',
      keyId: sodium.to_hex(sodium.randombytes_buf(8)),
      wrappedKey: await toB64(wrapped.ciphertext),
      keyNonce: await toB64(wrapped.nonce),
      contentNonce: await toB64(contentBox.nonce),
      ciphertext: await toB64(contentBox.ciphertext),
    };
  } finally {
    sodium.memzero(folderKey);
  }
}

export async function decryptFolder(
  enc: EncryptedFolderMeta,
  masterKey: Uint8Array
): Promise<FolderPayload> {
  await sodium.ready;
  const folderKey = await unwrapKey(
    { nonce: await fromB64(enc.keyNonce), ciphertext: await fromB64(enc.wrappedKey) },
    masterKey
  );
  try {
    const plain = await decrypt(
      { nonce: await fromB64(enc.contentNonce), ciphertext: await fromB64(enc.ciphertext) },
      folderKey
    );
    const parsed: unknown = JSON.parse(new TextDecoder().decode(plain));
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as Record<string, unknown>).path !== 'string'
    ) {
      throw new Error('Invalid decrypted folder payload');
    }
    return parsed as FolderPayload;
  } finally {
    sodium.memzero(folderKey);
  }
}
