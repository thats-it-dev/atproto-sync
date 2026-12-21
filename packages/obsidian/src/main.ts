import { Notice, Plugin, TFile, TFolder } from 'obsidian';
import { Agent } from '@atproto/api';
import { CONFLICTS_FOLDER, SyncEngine } from '@atproto-sync/core/sync/engine';
import { isIgnored } from '@atproto-sync/core/sync/ignore';
import { fromB64 } from '@atproto-sync/core/crypto/box';
import { AtprotoOAuth, OAuthStateMismatchError } from './oauth';
import { IndexedDbStore } from './store';
import { ObsidianVaultAdapter } from './vault-adapter';
import { RealPdsClient } from '@atproto-sync/core/atproto/pds-client';
import { login } from './login';
import { setIconWithFallback } from './ui';
import { AtprotoSyncSettingTab } from './settings';
import { SetupWizard } from './setup-wizard';
import { registerPublishCommands } from './publish';
import {
  AtprotoSyncSettings,
  DEFAULT_SETTINGS,
  hasAuth,
  isDifferentAccount,
  resolveSettings,
  sanitizeSyncIntervalMinutes,
} from './auth-settings';
import { SecretStorageLike, VaultSecrets } from './secrets';

export type { AtprotoSyncSettings } from './auth-settings';

/** Quiet window after edits before syncing (avoids syncing on every 2s Obsidian auto-save). */
const DEBOUNCE_MS = 10_000;
/** Cap on continuous-typing debounce so active sessions still flush periodically. */
const MAX_DEBOUNCE_MS = 30_000;
/** Minimum gap before running a foreground catch-up sync after returning from background. */
const RESUME_SYNC_MIN_GAP_MS = 60_000;

export type AuthPhase = 'pending' | 'complete' | 'failed';

export default class AtprotoSyncPlugin extends Plugin {
  settings: AtprotoSyncSettings = { ...DEFAULT_SETTINGS };
  store!: IndexedDbStore;
  secrets!: VaultSecrets;
  pdsClient: RealPdsClient | null = null;
  oauth!: AtprotoOAuth;
  private authListeners = new Set<(phase: AuthPhase) => void>();

  /**
   * Subscribe to OAuth protocol-handler progress: 'pending' when the browser
   * returns and the token exchange starts, then 'complete' or 'failed'.
   */
  onAuthChanged(listener: (phase: AuthPhase) => void): () => void {
    this.authListeners.add(listener);
    return () => this.authListeners.delete(listener);
  }

  private notifyAuth(phase: AuthPhase): void {
    this.authListeners.forEach((listener) => listener(phase));
  }

  /** The open setup wizard, if any — so auth callbacks don't open a second one. */
  activeWizard: SetupWizard | null = null;

  /**
   * Roll back a half-finished setup: auth without a passphrase must not
   * persist, or the user believes syncing works when nothing ever leaves
   * the device.
   */
  async wipeAuth(): Promise<void> {
    this.settings.setupIncomplete = true;
    await this.signOut();
  }

  /**
   * Revoke the active session (OAuth or app-password) and clear stored
   * credentials. The chosen sign-in method and vaultOwnerDid are kept so
   * signing back in with the same account resumes cleanly while switching to a
   * different account triggers a full vault reset.
   */
  async signOut(): Promise<void> {
    const s = this.settings;
    // Backfill vaultOwnerDid for legacy installs before clearing authDid/pdsClient
    // so signing into a different account later still triggers a full reset.
    if (!s.vaultOwnerDid && (s.vaultRkey || s.masterKeyB64)) {
      const owner = s.authDid || this.pdsClient?.did;
      if (owner) s.vaultOwnerDid = owner;
    }
    if (s.authMode === 'app-password' && this.pdsClient) {
      await this.pdsClient.deleteSession().catch(() => {});
    }
    if (s.authDid) {
      await this.oauth.logout(s.authDid).catch(() => {});
    }
    s.appPassword = '';
    s.authDid = '';
    await this.saveSettings();
    this.disconnectEngine();
  }

  /**
   * If `newDid` differs from the account that owns this vault's binding/index,
   * clear vaultRkey, masterKeyB64, vaultOwnerDid, and wipe the sync index so
   * records and keys never bleed across accounts.
   */
  async resetIfDifferentAccount(newDid: string): Promise<boolean> {
    if (!isDifferentAccount(this.settings, newDid)) return false;
    this.settings.vaultRkey = '';
    this.settings.masterKeyB64 = '';
    this.settings.vaultOwnerDid = '';
    await this.store.save([]);
    this.disconnectEngine();
    return true;
  }

  private engine: SyncEngine | null = null;
  private vaultAdapter!: ObsidianVaultAdapter;
  private initGeneration = 0;
  private initPromise: Promise<boolean> | null = null;
  private progressNotice: Notice | null = null;
  private unloaded = false;

  /** Files the last sync skipped as too large for the PDS (shown in settings). */
  get skippedPaths(): string[] {
    return this.engine?.lastSkippedPaths ?? [];
  }
  private statusBar!: HTMLElement;
  private syncing = false;
  private pendingSync = false;
  private pendingManual = false;
  private queuedSyncPromise: Promise<boolean> | null = null;
  private resolveQueuedSync: ((ok: boolean) => void) | null = null;
  private lastSyncAt: Date | null = null;
  private debounceTimer: number | null = null;
  private firstDebounceAt: number | null = null;
  private pendingFlush = false;
  private intervalHandle: number | null = null;

  private hideProgressNotice(): void {
    if (this.progressNotice) {
      this.progressNotice.hide();
      this.progressNotice = null;
    }
  }

  private shouldIgnoreVaultEvent(path: string): boolean {
    const normalized = path.normalize('NFC');
    if (normalized === CONFLICTS_FOLDER || normalized.startsWith(`${CONFLICTS_FOLDER}/`)) {
      return true;
    }
    if (isIgnored(normalized, this.settings.ignorePatterns)) {
      return true;
    }
    if (this.vaultAdapter.isOwnChange(normalized)) {
      return true;
    }
    return false;
  }

  async onload() {
    this.unloaded = false;
    const vaultName = this.app.vault.getName();
    const appId = (this.app as { appId?: string }).appId;
    const vaultId = appId || vaultName;

    this.oauth = new AtprotoOAuth();
    this.vaultAdapter = new ObsidianVaultAdapter(this.app, () => this.settings.ignorePatterns);
    this.store = new IndexedDbStore(vaultId);
    if (appId && appId !== vaultName) {
      await this.store.migrateFrom(vaultName);
    }

    const secretStorage = (this.app as { secretStorage?: SecretStorageLike }).secretStorage;
    this.secrets = new VaultSecrets(secretStorage, vaultId);

    const saved = await this.store.loadSettings();
    this.settings = resolveSettings(saved as Partial<AtprotoSyncSettings> | null);
    const migratedSecrets = this.secrets.hydrateAndMigrate(this.settings, saved);
    if (migratedSecrets) {
      await this.saveSettings();
    }

    this.statusBar = this.addStatusBarItem();
    this.statusBar.addClass('mod-clickable', 'atproto-sync-status');
    this.statusBar.addEventListener('click', () => {
      if (this.currentStatus === 'setup') new SetupWizard(this.app, this).open();
      else void this.runSync(true);
    });
    this.setStatus('idle');
    this.addSettingTab(new AtprotoSyncSettingTab(this.app, this));

    this.addCommand({
      id: 'sync-now',
      name: 'Sync now',
      callback: () => void this.runSync(true),
    });
    this.addCommand({
      id: 'setup',
      name: 'Set up sync',
      callback: () => new SetupWizard(this.app, this).open(),
    });
    registerPublishCommands(this);

    this.registerObsidianProtocolHandler('atproto-sync-auth', (params) => {
      // Ignore callbacks that were not initiated by this vault window.
      if (!this.oauth.hasPendingSignIn()) return;
      void (async () => {
        this.notifyAuth('pending');
        try {
          const session = await this.oauth.completeCallback(params);
          await this.resetIfDifferentAccount(session.did);
          this.settings.authMode = 'oauth';
          this.settings.authDid = session.did;
          this.settings.appPassword = '';
          // Ready for onboarding (vault record setup) even before the engine can start.
          this.pdsClient = new RealPdsClient(new Agent(session), session.did);
          await this.saveSettings();
          new Notice(`ATProto Sync: signed in as ${session.did}`);
          this.notifyAuth('complete');
          if (!this.settings.masterKeyB64 || !this.settings.vaultRkey) {
            // Setup isn't done until the passphrase exists: put the wizard
            // (at its passphrase step) in front of the user. The Settings
            // dialog outranks modals in z-order, so close it first or the
            // wizard opens invisibly behind it.
            (this.app as unknown as { setting?: { close?: () => void } }).setting?.close?.();
            if (!this.activeWizard) new SetupWizard(this.app, this).open();
          } else {
            await this.initEngine();
          }
        } catch (err) {
          if (err instanceof OAuthStateMismatchError) {
            // Belonged to another vault window; ignore cleanly.
            return;
          }
          this.notifyAuth('failed');
          new Notice(`ATProto Sync: sign-in failed — ${err instanceof Error ? err.message : err}`);
        }
      })();
    });

    this.registerDomEvent(window, 'online', () => {
      const s = this.settings;
      if (!this.engine && hasAuth(s) && s.masterKeyB64 && s.vaultRkey) {
        void this.initEngine();
      }
    });

    if (typeof document !== 'undefined') {
      this.registerDomEvent(document, 'visibilitychange', () => {
        if (document.hidden) {
          // Flush pending local edits/deletes before the OS suspends/backgrounds Obsidian.
          // Keep pendingFlush=true until runSync succeeds so an interrupted flush retries on resume.
          if (this.debounceTimer !== null) {
            window.clearTimeout(this.debounceTimer);
            this.debounceTimer = null;
            this.firstDebounceAt = null;
            this.pendingFlush = true;
            void this.runSync();
          }
        } else {
          // Catch up immediately if a background flush did not finish, or after returning from background.
          const s = this.settings;
          if (!hasAuth(s) || !s.masterKeyB64 || !s.vaultRkey) return;
          const elapsed = this.lastSyncAt ? Date.now() - this.lastSyncAt.getTime() : Infinity;
          if (this.pendingFlush || elapsed >= RESUME_SYNC_MIN_GAP_MS) {
            void this.runSync();
          }
        }
      });
    }

    this.app.workspace.onLayoutReady(() =>
      void (async () => {
        if (this.unloaded) return;
        const s = this.settings;
        if (hasAuth(s) && (!s.masterKeyB64 || !s.vaultRkey)) {
          // A half-finished setup survived a restart: roll it back.
          await this.wipeAuth();
          new Notice(
            'ATProto Sync: setup was never finished, so you were signed out. Nothing has synced.'
          );
          return;
        }
        await this.initEngine();
        // Fresh install (no auth, no key): open the guided setup once.
        if (!s.masterKeyB64 && !s.authDid && !s.appPassword && !s.setupIncomplete) {
          new SetupWizard(this.app, this).open();
        }
      })()
    );

    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (file instanceof TFile && !this.shouldIgnoreVaultEvent(file.path)) {
          this.scheduleSync();
        }
      })
    );
    this.registerEvent(
      this.app.vault.on('create', (file) => {
        if (
          (file instanceof TFile || file instanceof TFolder) &&
          !this.shouldIgnoreVaultEvent(file.path)
        ) {
          this.scheduleSync();
        }
      })
    );
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        if (
          (file instanceof TFile || file instanceof TFolder) &&
          !this.shouldIgnoreVaultEvent(file.path)
        ) {
          this.scheduleSync();
        }
      })
    );
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (
          this.vaultAdapter.isOwnChange(oldPath) ||
          this.vaultAdapter.isOwnChange(file.path)
        ) {
          return;
        }
        if (
          this.shouldIgnoreVaultEvent(oldPath) &&
          this.shouldIgnoreVaultEvent(file.path)
        ) {
          return;
        }
        // Hand the move to the engine so the record keeps its rkey instead of
        // being deleted at the old path and recreated at the new one.
        this.vaultAdapter.noteRename(oldPath, file.path);
        this.scheduleSync();
      })
    );
    this.applySyncInterval();
  }

  onunload() {
    this.unloaded = true;
    this.initGeneration++;
    this.initPromise = null;
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.firstDebounceAt = null;
    if (this.intervalHandle !== null) {
      window.clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    this.hideProgressNotice();
    if (this.resolveQueuedSync) {
      this.resolveQueuedSync(false);
      this.resolveQueuedSync = null;
      this.queuedSyncPromise = null;
      this.pendingSync = false;
    }
    this.authListeners.clear();
    void this.oauth?.dispose();
    void this.store?.close();
  }

  async saveSettings(): Promise<void> {
    this.settings.syncIntervalMinutes = sanitizeSyncIntervalMinutes(
      this.settings.syncIntervalMinutes
    );
    const toPersist = this.secrets.persistAndStrip(this.settings);
    await this.store.saveSettings(toPersist);
    this.applySyncInterval();
  }

  /**
   * Single-flight, generation-guarded engine initialization. Returns true when
   * `this.engine` is ready to sync.
   */
  private async ensureEngine(): Promise<boolean> {
    if (this.engine) return true;
    if (this.initPromise) return this.initPromise;

    const s = this.settings;
    if (!hasAuth(s) || !s.masterKeyB64 || !s.vaultRkey) {
      this.setStatus('setup');
      return false; // not onboarded yet; settings tab drives setup
    }

    const gen = ++this.initGeneration;
    const run = (async (): Promise<boolean> => {
      try {
        let client: RealPdsClient;
        if (s.authMode === 'oauth') {
          const session = await this.oauth.restore(s.authDid);
          client = new RealPdsClient(new Agent(session), s.authDid);
        } else {
          client = await login({
            identifier: s.identifier,
            password: s.appPassword,
            pdsUrl: s.pdsUrlOverride || undefined,
          });
        }
        if (gen !== this.initGeneration || this.unloaded) return false;

        if (s.vaultOwnerDid && s.vaultOwnerDid !== client.did) {
          await this.resetIfDifferentAccount(client.did);
          this.pdsClient = client;
          await this.saveSettings();
          new Notice(
            'ATProto Sync: signed into a different account — enter your passphrase to select or create a vault.'
          );
          return false;
        }
        if (!s.vaultOwnerDid) {
          s.vaultOwnerDid = client.did;
          await this.saveSettings();
        }
        if (gen !== this.initGeneration || this.unloaded) return false;

        const masterKey = await fromB64(s.masterKeyB64);
        if (gen !== this.initGeneration || this.unloaded) return false;

        this.pdsClient = client;
        this.engine = new SyncEngine({
          pds: this.pdsClient,
          vault: this.vaultAdapter,
          index: this.store,
          masterKey,
          vaultRkey: s.vaultRkey,
          interBatchDelayMs: 300,
          onWarning: (msg) => new Notice(`ATProto Sync: ${msg}`, 10_000),
          onProgress: (done, total) => {
            if (total <= 50) return;
            if (!this.progressNotice) this.progressNotice = new Notice('', 0);
            this.progressNotice.setMessage(`ATProto Sync: syncing ${done}/${total}…`);
            if (done >= total) {
              this.hideProgressNotice();
            }
          },
        });
        return true;
      } catch (err) {
        if (gen === this.initGeneration && !this.unloaded) {
          this.engine = null;
          this.setStatus('error');
          new Notice(
            `ATProto Sync: could not connect — ${err instanceof Error ? err.message : err}`
          );
        }
        return false;
      }
    })();

    this.initPromise = run;
    try {
      return await run;
    } finally {
      if (this.initPromise === run) this.initPromise = null;
    }
  }

  /** (Re)build the engine from settings and run a sync; called on load and after onboarding. */
  async initEngine(): Promise<void> {
    this.engine = null;
    this.initGeneration++;
    this.initPromise = null;
    if (await this.ensureEngine()) {
      await this.runSync();
    }
  }

  disconnectEngine(): void {
    this.initGeneration++;
    this.initPromise = null;
    this.engine = null;
    this.pdsClient = null;
    this.setStatus('setup');
  }

  /** Danger-zone disconnect: revoke the session and forget everything device-local. */
  async disconnectAccount(): Promise<void> {
    const s = this.settings;
    s.identifier = '';
    s.masterKeyB64 = '';
    s.vaultRkey = '';
    s.vaultOwnerDid = '';
    s.setupIncomplete = false;
    await this.store.save([]);
    await this.signOut();
  }

  private scheduleSync(): void {
    if (!this.engine) {
      const s = this.settings;
      if (!hasAuth(s) || !s.masterKeyB64 || !s.vaultRkey) return;
    }
    const now = Date.now();
    if (this.firstDebounceAt === null) {
      this.firstDebounceAt = now;
    }
    const maxAt = this.firstDebounceAt + MAX_DEBOUNCE_MS;
    const delay = Math.max(0, Math.min(DEBOUNCE_MS, maxAt - now));
    if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null;
      this.firstDebounceAt = null;
      void this.runSync();
    }, delay);
  }

  private applySyncInterval(): void {
    if (this.intervalHandle !== null) {
      window.clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    const minutes = sanitizeSyncIntervalMinutes(this.settings.syncIntervalMinutes);
    this.intervalHandle = window.setInterval(() => {
      // Avoid background wakeups & radio/CPU drain while Obsidian is hidden/suspended.
      if (typeof document !== 'undefined' && document.hidden) return;
      void this.runSync();
    }, minutes * 60_000);
  }

  /**
   * Run a sync pass. If a sync is already in progress, queues one follow-up
   * pass and returns a promise that resolves after that follow-up completes.
   * Returns `true` if the sync succeeded, `false` otherwise.
   */
  async runSync(manual = false): Promise<boolean> {
    if (this.unloaded) return false;

    if (this.syncing) {
      this.pendingSync = true;
      if (manual) this.pendingManual = true;
      if (!this.queuedSyncPromise) {
        this.queuedSyncPromise = new Promise<boolean>((resolve) => {
          this.resolveQueuedSync = resolve;
        });
      }
      return this.queuedSyncPromise;
    }

    if (!this.engine) {
      const s = this.settings;
      if (hasAuth(s) && s.masterKeyB64 && s.vaultRkey) {
        await this.ensureEngine();
      }
      if (!this.engine) {
        // Background syncs stay silent while unconfigured; only a user-initiated
        // sync explains what is missing.
        if (manual) {
          if (!hasAuth(s)) {
            new Notice('ATProto Sync: connect your account in settings first.');
          } else if (!s.masterKeyB64 || !s.vaultRkey) {
            new Notice(
              'ATProto Sync: set your encryption passphrase in settings — syncing stays off until then.'
            );
          } else {
            new Notice('ATProto Sync: not connected — check settings.');
          }
        }
        return false;
      }
    }

    this.syncing = true;
    this.setStatus('syncing');
    let succeeded = false;
    try {
      await this.engine.sync();
      this.lastSyncAt = new Date();
      this.pendingFlush = false;
      this.setStatus('idle');
      succeeded = true;
    } catch (err) {
      this.setStatus('error');
      new Notice(`ATProto Sync failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      this.hideProgressNotice();
      this.syncing = false;
      if (this.pendingSync) {
        const nextManual = this.pendingManual;
        const resolveQueued = this.resolveQueuedSync;
        this.pendingSync = false;
        this.pendingManual = false;
        this.queuedSyncPromise = null;
        this.resolveQueuedSync = null;
        if (this.unloaded) {
          resolveQueued?.(false);
        } else {
          void this.runSync(nextManual).then((ok) => resolveQueued?.(ok));
        }
      }
    }
    return succeeded;
  }

  private currentStatus: 'idle' | 'syncing' | 'error' | 'setup' = 'idle';

  private setStatus(state: 'idle' | 'syncing' | 'error' | 'setup'): void {
    this.currentStatus = state;
    const time = this.lastSyncAt
      ? ` · ${this.lastSyncAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
      : '';
    const incomplete = state === 'setup' && this.settings.setupIncomplete;
    const config = {
      idle: {
        icon: 'cloud-check',
        fallback: 'cloud',
        tip: `ATProto Sync: synced${time} — click to sync now`,
      },
      syncing: { icon: 'cloud-sync', fallback: 'refresh-cw', tip: 'ATProto Sync: syncing…' },
      error: {
        icon: 'cloud-alert',
        fallback: 'cloud-off',
        tip: 'ATProto Sync: sync error — click to retry',
      },
      setup: incomplete
        ? {
            icon: 'cloud-alert',
            fallback: 'cloud-off',
            tip: 'ATProto Sync: setup incomplete — click to finish',
          }
        : {
            icon: 'cloud-off',
            fallback: 'cloud-off',
            tip: 'ATProto Sync: setup needed — click to begin',
          },
    }[state];
    setIconWithFallback(this.statusBar, config.icon, config.fallback);
    this.statusBar.setAttr('aria-label', config.tip);
    this.statusBar.setAttr('data-sync-status', incomplete ? 'attention' : state);
  }
}
