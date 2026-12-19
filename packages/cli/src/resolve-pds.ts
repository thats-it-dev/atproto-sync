/**
 * Handle -> DID -> PDS endpoint resolution for plain Node (port of
 * packages/obsidian/src/login.ts, which uses Obsidian's requestUrl; here we use fetch).
 */

const FETCH_TIMEOUT_MS = 15_000;
const DID_PLC_RE = /^did:plc:[a-z2-7]{24}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function isValidDidWebHost(host: string): boolean {
  if (!host || host.length > 253) return false;
  // Strict hostname only: no path, query, fragment, userinfo, port, percent-encoding, or brackets.
  if (/[^a-zA-Z0-9.-]/.test(host)) return false;
  const lower = host.toLowerCase();
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return false;
  }
  const labels = lower.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((l) => DNS_LABEL_RE.test(l))) return false;
  // Reject IPv4 literals (all-numeric TLD or purely numeric labels).
  if (!/[a-z]/.test(labels[labels.length - 1])) return false;
  return true;
}

export async function resolvePdsUrl(handle: string): Promise<{ did: string; pdsUrl: string }> {
  let didJson: unknown;
  try {
    const res = await fetch(
      `https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`,
      { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }
    );
    if (!res.ok) throw new Error(`resolveHandle returned ${res.status}`);
    didJson = await res.json();
  } catch (err) {
    throw new Error(`Could not resolve handle ${handle}: ${String((err as Error).message)}`);
  }
  const did =
    typeof didJson === 'object' && didJson !== null && typeof (didJson as { did?: unknown }).did === 'string'
      ? (didJson as { did: string }).did
      : '';
  if (!did) throw new Error(`Could not resolve handle ${handle}`);

  let didDocUrl: string;
  if (did.startsWith('did:plc:')) {
    if (!DID_PLC_RE.test(did)) {
      throw new Error(`Invalid did:plc identifier: ${did}`);
    }
    didDocUrl = `https://plc.directory/${did}`;
  } else if (did.startsWith('did:web:')) {
    const host = did.slice('did:web:'.length);
    if (!isValidDidWebHost(host)) {
      throw new Error(`Invalid did:web hostname: ${did}`);
    }
    didDocUrl = `https://${host}/.well-known/did.json`;
  } else {
    throw new Error(`Unsupported DID method: ${did}`);
  }

  let doc: unknown;
  try {
    const docRes = await fetch(didDocUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!docRes.ok) throw new Error(`DID document request returned ${docRes.status}`);
    doc = await docRes.json();
  } catch (err) {
    throw new Error(`Could not fetch DID document for ${did}: ${String((err as Error).message)}`);
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw new Error(`Invalid DID document for ${did}`);
  }
  const docObj = doc as { id?: unknown; service?: unknown };
  if (docObj.id !== did) {
    throw new Error(`DID document id mismatch for ${did}`);
  }
  const services = Array.isArray(docObj.service) ? docObj.service : [];
  const pds = services.find(
    (s): s is { id: string; serviceEndpoint: unknown } =>
      typeof s === 'object' &&
      s !== null &&
      typeof (s as { id?: unknown }).id === 'string' &&
      ((s as { id: string }).id === '#atproto_pds' || (s as { id: string }).id.endsWith('#atproto_pds'))
  );
  if (!pds || typeof pds.serviceEndpoint !== 'string') {
    throw new Error(`No PDS endpoint in DID document for ${did}`);
  }
  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(pds.serviceEndpoint);
  } catch {
    throw new Error(`Invalid PDS serviceEndpoint URL for ${did}`);
  }
  if (parsedEndpoint.protocol !== 'https:' || parsedEndpoint.username || parsedEndpoint.password) {
    throw new Error(`Insecure or invalid PDS serviceEndpoint for ${did}: must be https:// without credentials`);
  }
  return { did, pdsUrl: pds.serviceEndpoint };
}
