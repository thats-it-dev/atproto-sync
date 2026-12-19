import sodium from 'libsodium-wrappers-sumo';

export interface KdfParams {
  opsLimit: number;
  memLimit: number;
}

export const KDF_LIMITS = {
  minOpsLimit: 1,
  maxOpsLimit: 20,
  minMemLimit: 8 * 1024 * 1024,
  maxMemLimit: 512 * 1024 * 1024,
} as const;

// Tuned down from INTERACTIVE for mobile; revisit in the hardening perf pass.
export const DEFAULT_KDF_PARAMS: KdfParams = { opsLimit: 2, memLimit: 32 * 1024 * 1024 };

export function validateKdfParams(
  p: KdfParams & { alg?: string },
  salt?: Uint8Array
): void {
  if (p.alg !== undefined && p.alg !== 'argon2id13') {
    throw new Error(`Unsupported KDF algorithm: ${String(p.alg)}`);
  }
  if (
    !Number.isInteger(p.opsLimit) ||
    p.opsLimit < KDF_LIMITS.minOpsLimit ||
    p.opsLimit > KDF_LIMITS.maxOpsLimit
  ) {
    throw new Error(`Invalid KDF opsLimit: ${String(p.opsLimit)}`);
  }
  if (
    !Number.isInteger(p.memLimit) ||
    p.memLimit < KDF_LIMITS.minMemLimit ||
    p.memLimit > KDF_LIMITS.maxMemLimit
  ) {
    throw new Error(`Invalid KDF memLimit: ${String(p.memLimit)}`);
  }
  if (salt !== undefined && salt.length !== 16) {
    throw new Error(`Invalid KDF salt length: ${salt.length}`);
  }
}

export async function generateSalt(): Promise<Uint8Array> {
  await sodium.ready;
  return sodium.randombytes_buf(sodium.crypto_pwhash_SALTBYTES);
}

export async function deriveMasterKey(
  passphrase: string,
  salt: Uint8Array,
  p: KdfParams
): Promise<Uint8Array> {
  await sodium.ready;
  validateKdfParams(p, salt);
  return sodium.crypto_pwhash(
    32,
    passphrase.normalize('NFC'),
    salt,
    p.opsLimit,
    p.memLimit,
    sodium.crypto_pwhash_ALG_ARGON2ID13
  );
}
