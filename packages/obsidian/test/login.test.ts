import { describe, it, expect, vi } from 'vitest';
import { resolveDidDocUrl, resolvePdsUrl, validateHttpsPdsEndpoint } from '../src/login';
import { createObsidianFetch } from '../src/obsidian-fetch';

describe('login DID and PDS URL validation', () => {
  it('accepts valid did:plc and hostname-only did:web identifiers', () => {
    expect(resolveDidDocUrl('did:plc:abcdefghijklmnopqrstuvwx')).toBe(
      'https://plc.directory/did:plc:abcdefghijklmnopqrstuvwx'
    );
    expect(resolveDidDocUrl('did:web:alice.example.com')).toBe(
      'https://alice.example.com/.well-known/did.json'
    );
  });

  it('rejects non-string, malformed did:plc, and unsafe did:web identifiers', () => {
    expect(() => resolveDidDocUrl(null)).toThrow(/valid DID/);
    expect(() => resolveDidDocUrl(123)).toThrow(/valid DID/);
    expect(() => resolveDidDocUrl('did:plc:short')).toThrow(/Invalid did:plc/);
    expect(() => resolveDidDocUrl('did:plc:ABCDEFGHIJKLMNOPQRSTUVWX')).toThrow(/Invalid did:plc/);
    expect(() => resolveDidDocUrl('did:plc:abcdefghijklmnopqrstuvw1')).toThrow(/Invalid did:plc/);
    expect(() => resolveDidDocUrl('did:web:evil.com/path')).toThrow(/Invalid did:web/);
    expect(() => resolveDidDocUrl('did:web:evil.com?x=1')).toThrow(/Invalid did:web/);
    expect(() => resolveDidDocUrl('did:web:evil.com#frag')).toThrow(/Invalid did:web/);
    expect(() => resolveDidDocUrl('did:web:user@evil.com')).toThrow(/Invalid did:web/);
    expect(() => resolveDidDocUrl('did:web:evil.com:8443')).toThrow(/Invalid did:web/);
    expect(() => resolveDidDocUrl('did:web:evil.com%2F..')).toThrow(/Invalid did:web/);
    expect(() => resolveDidDocUrl('did:key:z123')).toThrow(/Unsupported DID/);
  });

  it('rejects non-HTTPS or malformed PDS service endpoints', () => {
    const did = 'did:plc:abcdefghijklmnopqrstuvwx';
    expect(validateHttpsPdsEndpoint('https://pds.example.com', did)).toBe(
      'https://pds.example.com'
    );
    expect(() => validateHttpsPdsEndpoint('http://pds.example.com', did)).toThrow(/https:\/\//);
    expect(() => validateHttpsPdsEndpoint('javascript:alert(1)', did)).toThrow(/https:\/\//);
    expect(() => validateHttpsPdsEndpoint('https://user:pass@pds.example.com', did)).toThrow(
      /https:\/\//
    );
    expect(() => validateHttpsPdsEndpoint('not-a-url', did)).toThrow(/Malformed/);
    expect(() => validateHttpsPdsEndpoint(42, did)).toThrow(/Invalid PDS endpoint/);
  });

  it('verifies doc.id === did and https serviceEndpoint in resolvePdsUrl', async () => {
    const validDid = 'did:plc:abcdefghijklmnopqrstuvwx';
    const okReq = vi.fn(async (req: { url: string } | string) => {
      const url = typeof req === 'string' ? req : req.url;
      if (url.includes('resolveHandle')) return { json: { did: validDid } };
      return {
        json: {
          id: validDid,
          service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.com' }],
        },
      };
    });
    expect(await resolvePdsUrl('alice.bsky.social', okReq as never)).toEqual({
      did: validDid,
      pdsUrl: 'https://pds.example.com',
    });

    // Mismatched doc.id must throw.
    const mismatchReq = vi.fn(async (req: { url: string } | string) => {
      const url = typeof req === 'string' ? req : req.url;
      if (url.includes('resolveHandle')) return { json: { did: validDid } };
      return {
        json: {
          id: 'did:plc:zzzzzzzzzzzzzzzzzzzzzzzz',
          service: [{ id: '#atproto_pds', serviceEndpoint: 'https://pds.example.com' }],
        },
      };
    });
    await expect(resolvePdsUrl('alice.bsky.social', mismatchReq as never)).rejects.toThrow(
      /DID document id mismatch/
    );

    // Non-HTTPS serviceEndpoint must throw.
    const httpPdsReq = vi.fn(async (req: { url: string } | string) => {
      const url = typeof req === 'string' ? req : req.url;
      if (url.includes('resolveHandle')) return { json: { did: validDid } };
      return {
        json: {
          id: validDid,
          service: [{ id: '#atproto_pds', serviceEndpoint: 'http://insecure.example.com' }],
        },
      };
    });
    await expect(resolvePdsUrl('alice.bsky.social', httpPdsReq as never)).rejects.toThrow(
      /https:\/\//
    );
  });
});

describe('createObsidianFetch', () => {
  it('adapts URL/Request/string inputs, Uint8Array body, headers, and 204 null-body responses', async () => {
    const calls: unknown[] = [];
    const mockReqUrl = vi.fn(async (param: Record<string, unknown>) => {
      calls.push(param);
      if (String(param.url).endsWith('/empty')) {
        return { status: 204, headers: { 'x-test': 'ok' }, arrayBuffer: new ArrayBuffer(0), json: null, text: '' };
      }
      const bytes = new TextEncoder().encode(JSON.stringify({ hello: 'world' }));
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        arrayBuffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        json: { hello: 'world' },
        text: '{"hello":"world"}',
      };
    });

    const f = createObsidianFetch(mockReqUrl as never);

    // POST with Uint8Array body and Headers
    const res1 = await f(new URL('https://pds.example.com/xrpc/test'), {
      method: 'POST',
      headers: new Headers({ 'Content-Type': 'application/octet-stream', Authorization: 'Bearer tok' }),
      body: new Uint8Array([10, 20, 30]),
    });
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ hello: 'world' });
    expect(calls[0]).toMatchObject({
      url: 'https://pds.example.com/xrpc/test',
      method: 'POST',
      contentType: 'application/octet-stream',
      headers: { authorization: 'Bearer tok' },
      throw: false,
    });
    expect(new Uint8Array((calls[0] as { body: ArrayBuffer }).body)).toEqual(
      new Uint8Array([10, 20, 30])
    );

    // 204 No Content must not throw on Response construction
    const res2 = await f(new Request('https://pds.example.com/empty', { method: 'DELETE' }));
    expect(res2.status).toBe(204);
    expect(res2.headers.get('x-test')).toBe('ok');
  });

  it('falls back to globalThis.fetch when requestUrl is unavailable', () => {
    const f = createObsidianFetch(undefined);
    expect(typeof f).toBe('function');
  });
});
