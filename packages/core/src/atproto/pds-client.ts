import {
  Agent,
  AtpAgent,
  ComAtprotoRepoApplyWrites,
  ComAtprotoRepoDeleteRecord,
  ComAtprotoRepoGetRecord,
  ComAtprotoRepoPutRecord,
  XRPCError,
} from '@atproto/api';
import { BlobTooLargeError, CasError, PdsClient } from '../sync/pds';

const DEFAULT_BLOB_LIMIT = 5 * 1024 * 1024; // reference PDS default
const BLOB_LIMIT_TTL_MS = 5 * 60_000;

export class PdsTransportError extends Error {
  readonly status?: number;
  readonly errorCode?: string;
  constructor(message: string, opts?: { cause?: unknown; status?: number; errorCode?: string }) {
    super(message, { cause: opts?.cause });
    this.name = 'PdsTransportError';
    this.status = opts?.status;
    this.errorCode = opts?.errorCode;
  }
}

/** Translate PDS transport errors into messages a user can act on while preserving metadata. */
function mapPdsError(err: unknown): unknown {
  if (err instanceof XRPCError) {
    const status = Number(err.status);
    if (status === 429 || err.error === 'RateLimitExceeded') {
      return new PdsTransportError(
        'Your PDS is rate-limiting requests; sync will retry on the next interval.',
        { cause: err, status, errorCode: err.error }
      );
    }
    if (status === 507 || /quota|storage/i.test(err.error ?? '')) {
      return new PdsTransportError(
        'Your PDS reports it is out of storage; free space or contact your host.',
        { cause: err, status, errorCode: err.error }
      );
    }
  }
  return err;
}

function isInvalidSwapError(err: unknown): boolean {
  return (
    err instanceof ComAtprotoRepoPutRecord.InvalidSwapError ||
    err instanceof ComAtprotoRepoApplyWrites.InvalidSwapError ||
    err instanceof ComAtprotoRepoDeleteRecord.InvalidSwapError ||
    (err instanceof XRPCError && err.error === 'InvalidSwap')
  );
}

function isRecordNotFoundError(err: unknown): boolean {
  return (
    err instanceof ComAtprotoRepoGetRecord.RecordNotFoundError ||
    (err instanceof XRPCError && err.error === 'RecordNotFound')
  );
}

function isBlobTooLargeError(err: unknown): boolean {
  return (
    err instanceof XRPCError &&
    (Number(err.status) === 413 ||
      err.error === 'BlobTooLarge' ||
      /too large|blob.*size|payload/i.test(err.message))
  );
}

/** PdsClient over a logged-in Agent (app-password AtpAgent or OAuth session), scoped to the account's own repo. */
export class RealPdsClient implements PdsClient {
  private cachedBlobLimit: { limit: number; expiresAt: number } | null = null;

  constructor(
    private readonly agent: Agent,
    readonly did: string
  ) {}

  async putRecord(
    collection: string,
    rkey: string,
    value: unknown,
    swapCid?: string | null
  ): Promise<{ cid: string }> {
    // swapCid === null means must-not-exist. The reference PDS does not
    // enforce that through putRecord (the null swap never takes effect), so
    // creates go through createRecord, which does reject duplicates.
    if (swapCid === null) {
      try {
        const res = await this.agent.com.atproto.repo.createRecord({
          repo: this.did,
          collection,
          rkey,
          record: value as Record<string, unknown>,
          validate: false,
        });
        return { cid: res.data.cid };
      } catch (err) {
        throw await this.mapCreateError(err, [{ collection, rkey }]);
      }
    }
    try {
      const res = await this.agent.com.atproto.repo.putRecord({
        repo: this.did,
        collection,
        rkey,
        record: value as Record<string, unknown>,
        // Custom lexicon: the PDS can't validate app.notesky.* schemas.
        validate: false,
        ...(swapCid !== undefined ? { swapRecord: swapCid } : {}),
      });
      return { cid: res.data.cid };
    } catch (err) {
      if (isInvalidSwapError(err)) {
        throw new CasError(err instanceof Error ? err.message : String(err));
      }
      throw mapPdsError(err);
    }
  }

  /**
   * The PDS reports a duplicate create as an untyped 400/500, so on failure we
   * check whether any of the target records exists to tell a CAS collision
   * apart from a genuine server error — skipping errors that cannot be
   * duplicate-create (auth, rate limit, payload/quota).
   */
  private async mapCreateError(
    err: unknown,
    targets: Array<{ collection: string; rkey: string }>
  ): Promise<unknown> {
    if (err instanceof XRPCError) {
      const status = Number(err.status);
      const nonDuplicate =
        status === 401 ||
        status === 403 ||
        status === 413 ||
        status === 429 ||
        status === 507 ||
        err.error === 'RateLimitExceeded' ||
        err.error === 'ExpiredToken' ||
        err.error === 'InvalidToken' ||
        err.error === 'AuthenticationRequired';
      if (!nonDuplicate) {
        for (const { collection, rkey } of targets) {
          try {
            if (await this.getRecord(collection, rkey)) {
              return new CasError(`record ${collection}/${rkey} already exists`);
            }
          } catch {
            break; // can't verify; fall through to the original error
          }
        }
      }
    }
    return mapPdsError(err);
  }

  /** Atomic batch create via com.atproto.repo.applyWrites. */
  async applyCreates(
    writes: Array<{ collection: string; rkey: string; value: unknown }>
  ): Promise<Array<{ cid: string }>> {
    try {
      const res = await this.agent.com.atproto.repo.applyWrites({
        repo: this.did,
        validate: false,
        writes: writes.map((w) => ({
          $type: 'com.atproto.repo.applyWrites#create' as const,
          collection: w.collection,
          rkey: w.rkey,
          value: w.value as Record<string, unknown>,
        })),
      });
      const results = res.data.results ?? [];
      return writes.map((_, i) => {
        const r = results[i];
        if (!r || !('cid' in r) || typeof r.cid !== 'string') {
          throw new Error('applyWrites returned no cid for a create');
        }
        return { cid: r.cid };
      });
    } catch (err) {
      if (isInvalidSwapError(err)) {
        throw new CasError(err instanceof Error ? err.message : String(err));
      }
      throw await this.mapCreateError(
        err,
        writes.map((w) => ({ collection: w.collection, rkey: w.rkey }))
      );
    }
  }

  async uploadBlob(bytes: Uint8Array, mimeType: string): Promise<{ blob: unknown; ref: string }> {
    try {
      const res = await this.agent.uploadBlob(bytes, { encoding: mimeType });
      return { blob: res.data.blob, ref: res.data.blob.ref.toString() };
    } catch (err) {
      if (isBlobTooLargeError(err)) {
        throw new BlobTooLargeError(err instanceof Error ? err.message : String(err));
      }
      throw mapPdsError(err);
    }
  }

  async getBlob(ref: string): Promise<Uint8Array> {
    try {
      const res = await this.agent.com.atproto.sync.getBlob({ did: this.did, cid: ref });
      return new Uint8Array(res.data);
    } catch (err) {
      throw mapPdsError(err);
    }
  }

  async getBlobLimit(): Promise<number> {
    const now = Date.now();
    if (this.cachedBlobLimit && now < this.cachedBlobLimit.expiresAt) {
      return this.cachedBlobLimit.limit;
    }
    let limit = DEFAULT_BLOB_LIMIT;
    try {
      const res = await this.agent.com.atproto.server.describeServer();
      // Not part of the published schema today; honor it if a host reports it.
      const reported = (res.data as { blobUploadLimit?: unknown }).blobUploadLimit;
      if (typeof reported === 'number' && reported > 0) limit = reported;
    } catch {
      // fall through to the default
    }
    this.cachedBlobLimit = { limit, expiresAt: now + BLOB_LIMIT_TTL_MS };
    return limit;
  }

  async getRecord(
    collection: string,
    rkey: string
  ): Promise<{ cid: string; value: unknown } | null> {
    try {
      const res = await this.agent.com.atproto.repo.getRecord({
        repo: this.did,
        collection,
        rkey,
      });
      if (!res.data.cid) {
        throw new Error(`getRecord ${collection}/${rkey} returned no cid`);
      }
      return { cid: res.data.cid, value: res.data.value };
    } catch (err) {
      if (isRecordNotFoundError(err)) {
        return null;
      }
      throw mapPdsError(err);
    }
  }

  async listRecords(
    collection: string
  ): Promise<Array<{ rkey: string; cid: string; value: unknown }>> {
    const byRkey = new Map<string, { rkey: string; cid: string; value: unknown }>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    try {
      do {
        const res = await this.agent.com.atproto.repo.listRecords({
          repo: this.did,
          collection,
          limit: 100,
          cursor,
        });
        for (const rec of res.data.records) {
          const rkey = rec.uri.split('/').pop()!;
          byRkey.set(rkey, { rkey, cid: rec.cid, value: rec.value });
        }
        const next = res.data.cursor;
        if (!next || res.data.records.length === 0 || seenCursors.has(next)) {
          break;
        }
        seenCursors.add(next);
        cursor = next;
      } while (cursor);
    } catch (err) {
      throw mapPdsError(err);
    }
    return [...byRkey.values()];
  }

  async deleteRecord(collection: string, rkey: string, swapCid?: string): Promise<void> {
    try {
      await this.agent.com.atproto.repo.deleteRecord({
        repo: this.did,
        collection,
        rkey,
        ...(swapCid !== undefined ? { swapRecord: swapCid } : {}),
      });
    } catch (err) {
      if (isInvalidSwapError(err)) {
        throw new CasError(err instanceof Error ? err.message : String(err));
      }
      throw mapPdsError(err);
    }
  }

  /** Lightweight repo head check (~100 bytes) to avoid full listRecords on idle polls. */
  async getLatestCommit(): Promise<string> {
    try {
      const res = await this.agent.com.atproto.sync.getLatestCommit({ did: this.did });
      return res.data.rev || res.data.cid;
    } catch (err) {
      throw mapPdsError(err);
    }
  }

  /** Best-effort server-side session revocation (for app-password AtpAgent sessions). */
  async deleteSession(): Promise<void> {
    try {
      await this.agent.com.atproto.server.deleteSession();
    } catch {
      // Ignore if session already expired or unsupported on OAuth session.
    }
  }
}

export interface LoginOptions {
  identifier: string;
  password: string;
  /** Skip handle resolution and talk to this PDS directly (tests, self-hosted). */
  pdsUrl?: string;
  /** Custom fetch implementation (e.g. Obsidian requestUrl adapter). */
  fetch?: typeof globalThis.fetch;
}

/**
 * App-password login. When no pdsUrl is given, a resolver (handle -> PDS
 * endpoint) must be supplied; the Obsidian layer provides one in login.ts.
 */
export async function login(
  options: LoginOptions,
  resolvePds?: (handle: string) => Promise<{ did: string; pdsUrl: string }>
): Promise<RealPdsClient> {
  if (!options.pdsUrl && !resolvePds) {
    throw new Error('login requires either pdsUrl or a resolver');
  }
  const service = options.pdsUrl ?? (await resolvePds!(options.identifier)).pdsUrl;
  const agent = new AtpAgent({ service, ...(options.fetch ? { fetch: options.fetch } : {}) });
  const res = await agent.login({
    identifier: options.identifier,
    password: options.password,
  });
  return new RealPdsClient(agent, res.data.did);
}
