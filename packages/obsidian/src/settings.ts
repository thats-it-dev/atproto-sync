import {
  App,
  Modal,
  Notice,
  Platform,
  PluginSettingTab,
  Setting,
  SettingDefinitionItem,
} from 'obsidian';
import { login } from './login';
import {
  WrongPassphraseError,
  createVault,
  listVaults,
  unlockVault,
} from './onboarding';
import { SetupWizard } from './setup-wizard';
import { createLinkButton, openExternalUrl } from './ui';
import type AtprotoSyncPlugin from './main';
import {
  AuthMode,
  hasAuth,
  sanitizeSyncIntervalMinutes,
  validatePdsUrlOverride,
} from './auth-settings';

/** Mobile sign-in: the user must tap the link themselves for Safari/Chrome to open. */
class OpenBrowserModal extends Modal {
  constructor(
    app: App,
    private readonly url: string
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl('h2', { text: 'Continue in your browser' });
    contentEl.createEl('p', {
      text: 'Tap below to open your PDS login page. Obsidian will reopen automatically once you approve.',
    });
    const link = createLinkButton(contentEl, this.url, 'Open login page');
    link.addEventListener('click', () => this.close());
    new Setting(contentEl).addButton((b) =>
      b.setButtonText('Copy link instead').onClick(async () => {
        try {
          await navigator.clipboard.writeText(this.url);
          new Notice('ATProto Sync: link copied — paste it into your browser.');
        } catch {
          new Notice('ATProto Sync: could not copy link to clipboard.');
        }
      })
    );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export const PASSPHRASE_WARNING =
  'If you lose this passphrase, encrypted notes on the server cannot be recovered by anyone — including us.';

export class AtprotoSyncSettingTab extends PluginSettingTab {
  private passphrase = '';
  private confirmPassphrase = '';
  private appPassword = '';
  private offAuthChanged: (() => void) | null = null;

  constructor(
    app: App,
    private readonly plugin: AtprotoSyncPlugin
  ) {
    super(app, plugin);
  }

  hide(): void {
    this.offAuthChanged?.();
    this.offAuthChanged = null;
    this.passphrase = '';
    this.confirmPassphrase = '';
    this.appPassword = '';
    super.hide();
  }

  getControlValue(key: string): unknown {
    const s = this.plugin.settings;
    if (key === 'ignorePatterns') return s.ignorePatterns.join('\n');
    return (s as unknown as Record<string, unknown>)[key];
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    const s = this.plugin.settings as unknown as Record<string, unknown>;
    if (key === 'ignorePatterns') {
      const prev = new Set(this.plugin.settings.ignorePatterns);
      const next = String(value)
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const added = next.some((p) => !prev.has(p));
      s.ignorePatterns = next;
      if (added) {
        new Notice(
          'ATProto Sync: ignore patterns apply to future syncs; files already synced to your PDS remain there until deleted.'
        );
      }
    } else if (key === 'syncIntervalMinutes') {
      s.syncIntervalMinutes = sanitizeSyncIntervalMinutes(value);
    } else if (key === 'pdsUrlOverride') {
      try {
        s.pdsUrlOverride = validatePdsUrlOverride(String(value ?? ''));
      } catch (err) {
        new Notice(`ATProto Sync: ${err instanceof Error ? err.message : err}`);
        this.update();
        return;
      }
    } else {
      s[key] = typeof value === 'string' ? value.trim() : value;
    }
    await this.plugin.saveSettings();
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    if (!this.offAuthChanged) {
      this.offAuthChanged = this.plugin.onAuthChanged(() => {
        this.update();
      });
    }

    const plugin = this.plugin;
    const configured = () => Boolean(plugin.settings.masterKeyB64 && plugin.settings.vaultRkey);

    return [
      {
        name: 'Guided setup',
        desc: 'Sign in and set your passphrase in two steps.',
        visible: () => !configured(),
        action: () => new SetupWizard(this.app, plugin).open(),
      },
      {
        type: 'group',
        heading: 'Account',
        items: [
          {
            name: 'Handle',
            desc: 'Your ATProto handle, e.g. you.bsky.social',
            control: { type: 'text', key: 'identifier', defaultValue: '' },
          },
          {
            name: 'Sign-in method',
            desc: 'Sign in with Bluesky opens your PDS login page in the browser. An app password is created in your PDS account settings — not your main password.',
            aliases: ['oauth', 'login', 'app password'],
            render: (setting: Setting) => {
              setting.addDropdown((d) =>
                d
                  .addOption('oauth', 'Sign in with Bluesky')
                  .addOption('app-password', 'App password')
                  .setValue(plugin.settings.authMode)
                  .onChange(async (v) => {
                    // Never leave one method's credentials live under the other.
                    await plugin.signOut();
                    plugin.settings.authMode = v as AuthMode;
                    await plugin.saveSettings();
                    this.update();
                  })
              );
            },
          },
          {
            name: 'Sign in with Bluesky',
            visible: () => plugin.settings.authMode === 'oauth',
            render: (setting: Setting) => {
              const s = plugin.settings;
              setting
                .setDesc(s.authDid ? `Signed in as ${s.authDid}` : 'Not signed in.')
                .addButton((b) =>
                  b
                    .setButtonText(s.authDid ? 'Sign in again' : 'Sign in')
                    .setCta()
                    .onClick(() => void this.startSignIn())
                );
            },
          },
          {
            name: 'App password',
            visible: () => plugin.settings.authMode === 'app-password',
            render: (setting: Setting) => {
              const s = plugin.settings;
              setting
                .setDesc(s.appPassword ? `Signed in as ${s.identifier}` : 'Not signed in.')
                .addText((t) => {
                  t.inputEl.type = 'password';
                  t.setPlaceholder('xxxx-xxxx-xxxx-xxxx').onChange(
                    (v) => (this.appPassword = v.trim())
                  );
                })
                .addButton((b) =>
                  b
                    .setButtonText('Log in')
                    .setCta()
                    .onClick(() => void this.loginWithAppPassword())
                );
            },
          },
          {
            name: 'Log out',
            visible: () => hasAuth(plugin.settings),
            render: (setting: Setting) => {
              setting.addButton((b) =>
                b.setButtonText('Log out').onClick(async () => {
                  await plugin.signOut();
                  this.update();
                })
              );
            },
          },
        ],
      },
      {
        type: 'group',
        heading: 'Encryption',
        items: [
          {
            name: 'Syncing stays off until you set a passphrase — nothing leaves this device unencrypted.',
            visible: () => !plugin.settings.masterKeyB64,
            searchable: false,
          },
          {
            name: PASSPHRASE_WARNING,
            searchable: false,
          },
          {
            name: 'Vault passphrase',
            aliases: ['encryption', 'password'],
            render: (setting: Setting) => {
              const hasKey = Boolean(plugin.settings.masterKeyB64);
              setting
                .setDesc(
                  hasKey
                    ? 'Encryption is set up on this device.'
                    : 'First device: sets up encryption. Later devices: enter the same passphrase.'
                )
                .addText((t) => {
                  t.inputEl.type = 'password';
                  t.setPlaceholder('passphrase').onChange((v) => (this.passphrase = v));
                })
                .addButton((b) =>
                  b
                    .setButtonText(hasKey ? 'Re-enter' : 'Set up')
                    .setCta()
                    .onClick(() => void this.setupEncryption())
                );
            },
          },
          {
            name: 'Confirm passphrase',
            desc: 'Required when creating a new vault.',
            visible: () => !plugin.settings.masterKeyB64,
            render: (setting: Setting) => {
              setting.addText((t) => {
                t.inputEl.type = 'password';
                t.setPlaceholder('confirm passphrase').onChange(
                  (v) => (this.confirmPassphrase = v)
                );
              });
            },
          },
        ],
      },
      {
        type: 'group',
        heading: 'Sync',
        items: [
          {
            name: 'Sync interval (minutes)',
            control: { type: 'number', key: 'syncIntervalMinutes', defaultValue: 5, min: 1 },
          },
          {
            name: 'Ignore patterns',
            desc: 'One per line. Folders, exact paths, or globs (drafts/**, **/tmp-*.md). Already-synced files remain on your PDS until deleted.',
            control: { type: 'textarea', key: 'ignorePatterns' },
          },
        ],
      },
      {
        type: 'group',
        heading: 'Advanced',
        items: [
          {
            name: 'PDS URL',
            desc: 'Leave empty to auto-detect from your handle. Must use https:// (or http://localhost for local testing).',
            control: { type: 'text', key: 'pdsUrlOverride', defaultValue: '' },
          },
        ],
      },
      {
        type: 'group',
        heading: 'Skipped files',
        visible: () => this.plugin.skippedPaths.length > 0,
        items: [
          {
            name: 'Too large for your PDS to store — these stay on this device only.',
            searchable: false,
            render: (setting: Setting) => {
              const list = setting.descEl.createEl('ul');
              for (const path of this.plugin.skippedPaths) list.createEl('li', { text: path });
            },
          },
        ],
      },
      {
        type: 'group',
        heading: 'Danger zone',
        items: [
          {
            name: 'Full re-scan',
            desc: 'Forget local sync state and reconcile everything from scratch. Safe, but slow.',
            render: (setting: Setting) => {
              setting.addButton((b) =>
                b
                  .setButtonText('Re-scan')
                  .setDestructive()
                  .onClick(async () => {
                    await plugin.store.save([]);
                    new Notice('ATProto Sync: sync state cleared; next sync re-scans everything.');
                    await plugin.runSync(true);
                  })
              );
            },
          },
          {
            name: 'Disconnect',
            desc: 'Remove credentials and cached keys from this device. Notes stay on the PDS.',
            render: (setting: Setting) => {
              setting.addButton((b) =>
                b
                  .setButtonText('Disconnect')
                  .setDestructive()
                  .onClick(async () => {
                    await plugin.disconnectAccount();
                    new Notice(
                      'ATProto Sync: disconnected. Credentials and keys removed from this device.'
                    );
                    this.update();
                  })
              );
            },
          },
        ],
      },
    ];
  }

  private async startSignIn(): Promise<void> {
    const s = this.plugin.settings;
    if (!s.identifier) {
      new Notice('ATProto Sync: enter your handle first.');
      return;
    }
    try {
      const url = await this.plugin.oauth.createAuthUrl(s.identifier);
      if (Platform.isMobileApp) {
        // Mobile WebViews ignore programmatic window.open; a real tap on a
        // real anchor rides Obsidian's external-link handling.
        new OpenBrowserModal(this.app, url).open();
      } else {
        openExternalUrl(url);
        new Notice('ATProto Sync: continue in your browser; Obsidian will reopen when done.');
      }
    } catch (err) {
      new Notice(`ATProto Sync: sign-in failed — ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Log in with the typed app password; only a successful login replaces the stored one. */
  private async loginWithAppPassword(): Promise<void> {
    const s = this.plugin.settings;
    if (!s.identifier || !this.appPassword) {
      new Notice('ATProto Sync: enter your handle and app password.');
      return;
    }
    const password = this.appPassword;
    try {
      const client = await login({
        identifier: s.identifier,
        password,
        pdsUrl: s.pdsUrlOverride || undefined,
      });
      await this.plugin.signOut();
      const switchedAccount = await this.plugin.resetIfDifferentAccount(client.did);
      s.authMode = 'app-password';
      s.appPassword = password;
      this.appPassword = '';
      this.plugin.pdsClient = client;
      await this.plugin.saveSettings();
      new Notice(
        switchedAccount
          ? 'ATProto Sync: signed into a different account — enter your vault passphrase to continue.'
          : 'ATProto Sync: logged in.'
      );
      await this.plugin.initEngine();
    } catch (err) {
      new Notice(`ATProto Sync: login failed — ${err instanceof Error ? err.message : err}`);
    }
    this.update();
  }

  /** First device creates the vault record (with confirmation); later devices verify against it. */
  private async setupEncryption(): Promise<void> {
    if (!this.passphrase) {
      new Notice('ATProto Sync: enter a passphrase first.');
      return;
    }
    try {
      const name = this.plugin.app.vault.getName();
      const match = (await listVaults(this.plugin)).find((v) => v.name === name);
      if (match) {
        if (this.confirmPassphrase && this.confirmPassphrase !== this.passphrase) {
          new Notice('ATProto Sync: passphrases do not match.');
          return;
        }
        await unlockVault(this.plugin, match.rkey, this.passphrase);
        new Notice('ATProto Sync: passphrase verified. This device is now syncing.');
      } else {
        if (this.passphrase !== this.confirmPassphrase) {
          new Notice('ATProto Sync: passphrases do not match — confirm your passphrase to create a new vault.');
          return;
        }
        await createVault(this.plugin, name, this.passphrase);
        new Notice('ATProto Sync: encryption set up. This vault is now syncing.');
      }
    } catch (err) {
      if (err instanceof WrongPassphraseError) {
        new Notice('ATProto Sync: wrong passphrase for this vault.');
      } else {
        new Notice(`ATProto Sync: ${err instanceof Error ? err.message : err}`);
      }
      return;
    }
    this.passphrase = '';
    this.confirmPassphrase = '';
    await this.plugin.initEngine();
    this.update();
  }
}
