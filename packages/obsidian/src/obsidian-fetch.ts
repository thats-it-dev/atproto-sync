import { requestUrl } from 'obsidian';
import type { RequestUrlParam, RequestUrlResponse } from 'obsidian';

type RequestUrlFn = (request: RequestUrlParam | string) => Promise<RequestUrlResponse>;

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function toArrayBuffer(view: ArrayBufferView): ArrayBuffer {
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
}

async function normalizeBody(
  rawBody: BodyInit | null | undefined,
  headers: Headers
): Promise<string | ArrayBuffer | undefined> {
  if (rawBody === undefined || rawBody === null) return undefined;
  if (typeof rawBody === 'string') return rawBody;
  if (rawBody instanceof ArrayBuffer) return rawBody;
  if (ArrayBuffer.isView(rawBody)) return toArrayBuffer(rawBody);
  if (rawBody instanceof URLSearchParams) {
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    }
    return rawBody.toString();
  }
  if (typeof Blob !== 'undefined' && rawBody instanceof Blob) {
    if (!headers.has('content-type') && rawBody.type) {
      headers.set('content-type', rawBody.type);
    }
    return rawBody.arrayBuffer();
  }
  return new Response(rawBody).arrayBuffer();
}

function throwIfAborted(signal?: AbortSignal | null): void {
  if (!signal?.aborted) return;
  if (signal.reason !== undefined) throw signal.reason;
  throw new DOMException('The operation was aborted.', 'AbortError');
}

/**
 * Create a standard `fetch`-compatible adapter backed by Obsidian's `requestUrl`
 * (which bypasses browser/WebView CORS restrictions on desktop and mobile).
 * Falls back to `globalThis.fetch` when `requestUrl` is unavailable (e.g. unit tests).
 */
export function createObsidianFetch(
  reqUrl: RequestUrlFn | undefined = typeof requestUrl === 'function' ? requestUrl : undefined
): typeof globalThis.fetch {
  if (typeof reqUrl !== 'function') {
    return globalThis.fetch.bind(globalThis);
  }

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const isRequest = typeof Request !== 'undefined' && input instanceof Request;
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const signal = init?.signal ?? (isRequest ? input.signal : undefined);
    throwIfAborted(signal);

    const method = (init?.method ?? (isRequest ? input.method : 'GET')).toUpperCase();
    const headers = new Headers(isRequest ? input.headers : undefined);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers.set(key, value);
      });
    }

    let body: string | ArrayBuffer | undefined;
    if (init?.body !== undefined) {
      body = await normalizeBody(init.body, headers);
    } else if (isRequest && method !== 'GET' && method !== 'HEAD' && input.body !== null) {
      const buf = await input.arrayBuffer();
      if (buf.byteLength > 0) body = buf;
    }

    const headerRecord: Record<string, string> = {};
    let contentType: string | undefined;
    headers.forEach((value, key) => {
      if (key.toLowerCase() === 'content-type') {
        contentType = value;
      } else {
        headerRecord[key] = value;
      }
    });

    const params: RequestUrlParam = {
      url,
      method,
      headers: headerRecord,
      ...(contentType !== undefined ? { contentType } : {}),
      ...(body !== undefined ? { body } : {}),
      throw: false,
    };

    const res = await reqUrl(params);
    throwIfAborted(signal);

    const responseHeaders = new Headers();
    if (res.headers) {
      for (const [key, value] of Object.entries(res.headers)) {
        if (typeof value === 'string') {
          try {
            responseHeaders.append(key, value);
          } catch {
            // Skip any malformed header name returned by an intermediary.
          }
        }
      }
    }

    const responseBody = NULL_BODY_STATUSES.has(res.status) ? null : res.arrayBuffer;
    return new Response(responseBody, {
      status: res.status,
      headers: responseHeaders,
    });
  };
}

export const obsidianFetch: typeof globalThis.fetch = createObsidianFetch();
