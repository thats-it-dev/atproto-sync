import type { OAuthSession } from '@atproto/oauth-client';
import { BrowserOAuthClient } from '@atproto/oauth-client-browser';
import { obsidianFetch } from './obsidian-fetch';

/**
 * Must stay in sync with site/oauth/client-metadata.json — the authorization
 * server fetches that hosted copy; this local copy shapes our requests.
 */
const CLIENT_METADATA = {
  client_id: 'https://notesky.app/oauth/client-metadata.json',
  client_name: 'ATProto Sync',
  client_uri: 'https://notesky.app',
  redirect_uris: ['https://notesky.app/oauth/callback'] as ['https://notesky.app/oauth/callback'],
  scope:
    'atproto repo:app.notesky.note repo:app.notesky.attachment repo:app.notesky.tombstone repo:app.notesky.vault blob:*/*',
  grant_types: ['authorization_code', 'refresh_token'] as ['authorization_code', 'refresh_token'],
  response_types: ['code'] as ['code'],
  token_endpoint_auth_method: 'none' as const,
  application_type: 'web' as const,
  dpop_bound_access_tokens: true,
};

function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Raised when an incoming OAuth callback does not belong to this vault window. */
export class OAuthStateMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OAuthStateMismatchError';
  }
}

/**
 * ATProto OAuth for Obsidian: the flow starts in the system browser and
 * returns via the obsidian://atproto-sync-auth protocol handler (bounced through
 * https://notesky.app/oauth/callback). BrowserOAuthClient persists sessions
 * and DPoP keys in IndexedDB and auto-refreshes tokens.
 */
export class AtprotoOAuth {
  private readonly client: BrowserOAuthClient;
  private pendingState: string | null = null;

  constructor(customFetch: typeof globalThis.fetch = obsidianFetch) {
    this.client = new BrowserOAuthClient({
      clientMetadata: CLIENT_METADATA,
      // Kept as 'query' for compatibility with the deployed bounce page at
      // https://notesky.app/oauth/callback, which forwards query parameters to
      // obsidian://atproto-sync-auth.
      responseMode: 'query',
      handleResolver: 'https://public.api.bsky.app',
      fetch: customFetch,
    });
  }

  /** Whether this vault window currently has an in-flight OAuth sign-in. */
  hasPendingSignIn(): boolean {
    return this.pendingState !== null;
  }

  /**
   * Build the authorization URL for the user's PDS login page. The caller
   * decides how to open it: window.open works on desktop, but mobile WebViews
   * need a real user tap on a real anchor.
   */
  async createAuthUrl(handle: string): Promise<string> {
    const nonce = generateNonce();
    this.pendingState = nonce;
    try {
      const url = await this.client.authorize(handle, { state: nonce });
      return url.toString();
    } catch (err) {
      if (this.pendingState === nonce) this.pendingState = null;
      throw err;
    }
  }

  /** Complete the flow with the params delivered to obsidian://atproto-sync-auth. */
  async completeCallback(params: Record<string, string>): Promise<OAuthSession> {
    const expectedState = this.pendingState;
    if (!expectedState) {
      throw new OAuthStateMismatchError('No OAuth sign-in is pending for this vault.');
    }
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (key !== 'action') searchParams.set(key, value);
    }
    // Use client.callback() rather than initCallback() so Obsidian's window.history
    // is never mutated by browser-redirect cleanup logic.
    const result = await this.client.callback(searchParams, {
      redirect_uri: CLIENT_METADATA.redirect_uris[0],
    });
    if (result.state !== expectedState) {
      throw new OAuthStateMismatchError('OAuth callback state does not match this vault.');
    }
    this.pendingState = null;
    return result.session;
  }

  /** Restore a persisted session (refreshing tokens if needed). */
  async restore(did: string): Promise<OAuthSession> {
    return this.client.restore(did);
  }

  async logout(did: string): Promise<void> {
    await this.client.revoke(did);
  }

  async dispose(): Promise<void> {
    this.pendingState = null;
    await this.client.dispose();
  }
}
