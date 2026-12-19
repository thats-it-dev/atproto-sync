import { requestUrl } from 'obsidian';
import type { RequestUrlParam, RequestUrlResponse } from 'obsidian';
import { LoginOptions, RealPdsClient, login as pdsLogin } from '@atproto-sync/core/atproto/pds-client';
import { obsidianFetch } from './obsidian-fetch';

const DID_PLC_RE = /^did:plc:[a-z2-7]{24}$/;
const DID_WEB_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** Validate DID syntax and return the authoritative DID document URL. */
export function resolveDidDocUrl(did: unknown): string {
  if (typeof did !== 'string' || did.length === 0) {
    throw new Error('Handle resolution did not return a valid DID');
  }
  if (did.startsWith('did:plc:')) {
    if (!DID_PLC_RE.test(did)) {
      throw new Error(`Invalid did:plc identifier: ${did}`);
    }
    return `https://plc.directory/${did}`;
  }
  if (did.startsWith('did:web:')) {
    const rawHost = did.slice('did:web:'.length);
    if (
      !rawHost ||
      /[/?#@:%\s]/.test(rawHost) ||
      !DID_WEB_HOST_RE.test(rawHost)
    ) {
      throw new Error(`Invalid did:web identifier: ${did}`);
    }
    return `https://${rawHost}/.well-known/did.json`;
  }
  throw new Error(`Unsupported DID method: ${did}`);
}

/** Validate a PDS serviceEndpoint URL from a DID document (must be https:). */
export function validateHttpsPdsEndpoint(endpoint: unknown, did: string): string {
  if (typeof endpoint !== 'string' || endpoint.length === 0) {
    throw new Error(`Invalid PDS endpoint in DID document for ${did}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error(`Malformed PDS endpoint URL in DID document for ${did}`);
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
    throw new Error(`PDS endpoint for ${did} must be an https:// URL`);
  }
  return endpoint;
}

type RequestUrlFn = (request: RequestUrlParam | string) => Promise<RequestUrlResponse>;

/**
 * Handle → DID → PDS endpoint resolution using Obsidian's requestUrl (the
 * platform-blessed network API). Lives here, not in pds-client, so the
 * pds-client module stays importable from plain Node for the test suite.
 */
export async function resolvePdsUrl(
  handle: string,
  reqUrl: RequestUrlFn = requestUrl
): Promise<{ did: string; pdsUrl: string }> {
  let didJson: unknown;
  try {
    const res = await reqUrl({
      url: `https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`,
    });
    didJson = res.json;
  } catch {
    throw new Error(`Could not resolve handle ${handle}`);
  }

  const did =
    typeof didJson === 'object' && didJson !== null
      ? (didJson as { did?: unknown }).did
      : undefined;
  const didDocUrl = resolveDidDocUrl(did);
  const validDid = did as string;

  let doc: unknown;
  try {
    const docRes = await reqUrl({ url: didDocUrl });
    doc = docRes.json;
  } catch {
    throw new Error(`Could not fetch DID document for ${validDid}`);
  }

  if (typeof doc !== 'object' || doc === null || (doc as { id?: unknown }).id !== validDid) {
    throw new Error(`DID document id mismatch for ${validDid}`);
  }

  const services = (doc as { service?: unknown }).service;
  const pds = Array.isArray(services)
    ? services.find(
        (s): s is { id: string; type?: string; serviceEndpoint?: unknown } =>
          typeof s === 'object' &&
          s !== null &&
          typeof (s as { id?: unknown }).id === 'string' &&
          ((s as { id: string }).id === '#atproto_pds' ||
            (s as { id: string }).id.endsWith('#atproto_pds'))
      )
    : undefined;
  if (!pds) throw new Error(`No PDS endpoint in DID document for ${validDid}`);

  const pdsUrl = validateHttpsPdsEndpoint(pds.serviceEndpoint, validDid);
  return { did: validDid, pdsUrl };
}

/** App-password login with automatic handle resolution and Obsidian fetch adapter. */
export async function login(options: LoginOptions): Promise<RealPdsClient> {
  return pdsLogin({ ...options, fetch: options.fetch ?? obsidianFetch }, resolvePdsUrl);
}
