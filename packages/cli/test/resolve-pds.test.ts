import { describe, it, expect, afterEach, vi } from 'vitest';
import { resolvePdsUrl } from '../src/resolve-pds';

afterEach(() => {
  vi.restoreAllMocks();
});

function mockFetch(responses: Array<{ ok?: boolean; status?: number; json: unknown }>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let idx = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    calls.push({ url: String(input), init });
    const spec = responses[idx++];
    if (!spec) throw new Error(`unexpected fetch #${idx}: ${String(input)}`);
    return {
      ok: spec.ok ?? true,
      status: spec.status ?? 200,
      json: async () => spec.json,
    } as Response;
  });
  return calls;
}

const VALID_PLC = 'did:plc:abcdefghijklmnopqrstuvwx';

describe('resolvePdsUrl', () => {
  it('resolves valid did:plc handles with timeout signals on both fetches', async () => {
    const calls = mockFetch([
      { json: { did: VALID_PLC } },
      {
        json: {
          id: VALID_PLC,
          service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.com' }],
        },
      },
    ]);
    const res = await resolvePdsUrl('alice.bsky.social');
    expect(res).toEqual({ did: VALID_PLC, pdsUrl: 'https://pds.example.com' });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain('resolveHandle?handle=alice.bsky.social');
    expect(calls[1].url).toBe(`https://plc.directory/${VALID_PLC}`);
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
    expect(calls[1].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('resolves valid did:web handles', async () => {
    const did = 'did:web:pds.example.org';
    const calls = mockFetch([
      { json: { did } },
      {
        json: {
          id: did,
          service: [{ id: `${did}#atproto_pds`, type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.org' }],
        },
      },
    ]);
    expect(await resolvePdsUrl('alice.example.org')).toEqual({ did, pdsUrl: 'https://pds.example.org' });
    expect(calls[1].url).toBe('https://pds.example.org/.well-known/did.json');
  });

  it.each([
    'did:plc:short',
    'did:plc:UPPERCASE123456789012345',
    'did:plc:../../etc/passwd',
    'did:plc:abcdefghijklmnopqrstuv19', // 1 and 9 are not base32
  ])('rejects invalid did:plc identifier: %s', async (badDid) => {
    const calls = mockFetch([{ json: { did: badDid } }]);
    await expect(resolvePdsUrl('bad.test')).rejects.toThrow(/Invalid did:plc/);
    expect(calls).toHaveLength(1);
  });

  it.each([
    'did:web:evil.com/path',
    'did:web:evil.com?x=1',
    'did:web:evil.com#frag',
    'did:web:user@evil.com',
    'did:web:evil.com:8443',
    'did:web:evil.com%2F..',
    'did:web:127.0.0.1',
    'did:web:169.254.169.254',
    'did:web:localhost',
    'did:web:sub.localhost',
    'did:web:host.local',
    'did:web:metadata.internal',
    'did:web:singlelabel',
  ])('rejects SSRF / invalid did:web identifier: %s', async (badDid) => {
    const calls = mockFetch([{ json: { did: badDid } }]);
    await expect(resolvePdsUrl('ssrf.test')).rejects.toThrow(/Invalid did:web/);
    expect(calls).toHaveLength(1);
  });

  it('rejects DID document whose id does not match resolved DID', async () => {
    mockFetch([
      { json: { did: VALID_PLC } },
      {
        json: {
          id: 'did:plc:other2345672345672345672',
          service: [{ id: '#atproto_pds', serviceEndpoint: 'https://pds.example.com' }],
        },
      },
    ]);
    await expect(resolvePdsUrl('mismatch.test')).rejects.toThrow(/id mismatch/);
  });

  it('ignores malformed service entries without crashing', async () => {
    mockFetch([
      { json: { did: VALID_PLC } },
      {
        json: {
          id: VALID_PLC,
          service: [null, { id: 123 }, {}, { id: '#atproto_pds', serviceEndpoint: 'https://ok.example.com' }],
        },
      },
    ]);
    expect(await resolvePdsUrl('ok.test')).toEqual({ did: VALID_PLC, pdsUrl: 'https://ok.example.com' });
  });

  it('rejects http:// and credentialed serviceEndpoint URLs', async () => {
    mockFetch([
      { json: { did: VALID_PLC } },
      {
        json: {
          id: VALID_PLC,
          service: [{ id: '#atproto_pds', serviceEndpoint: 'http://downgrade.example.com' }],
        },
      },
    ]);
    await expect(resolvePdsUrl('http.test')).rejects.toThrow(/https:\/\//);

    mockFetch([
      { json: { did: VALID_PLC } },
      {
        json: {
          id: VALID_PLC,
          service: [{ id: '#atproto_pds', serviceEndpoint: 'https://user:pass@pds.example.com' }],
        },
      },
    ]);
    await expect(resolvePdsUrl('creds.test')).rejects.toThrow(/without credentials/);
  });
});
