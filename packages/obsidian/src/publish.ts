import { App, Modal, Notice, Setting, TFile } from 'obsidian';
import {
  ATTACHMENT_COLLECTION,
  NOTE_COLLECTION,
  isEncrypted,
  slugify,
} from '@atproto-sync/core/lexicon/build';
import type {
  AttachmentMetaPlaintext,
  AttachmentRecord,
  NoteRecord,
  PlaintextContent,
} from '@atproto-sync/core/lexicon/types';
import {
  extractEmbedTargets,
  isPublicNote,
  removePublicFlag,
  setPublicFlag,
  validateSlug,
} from '@atproto-sync/core/publish/frontmatter';
import type AtprotoSyncPlugin from './main';

function defaultAsciiSlug(basename: string): string {
  const raw = slugify(basename)
    .replace(/[^a-z0-9_-]+/gi, '')
    .replace(/^-+|-+$/g, '');
  return raw || 'note';
}

export function filterPublicNotes(
  records: Array<{ value: unknown }>,
  vaultRkey: string
): PlaintextContent[] {
  const out: PlaintextContent[] = [];
  for (const r of records) {
    if (!r || typeof r.value !== 'object' || r.value === null) continue;
    const v = r.value as Partial<NoteRecord>;
    if (v.vault !== vaultRkey) continue;
    if (!v.content || typeof v.content !== 'object') continue;
    if (isEncrypted(v.content)) continue;
    const c = v.content as Partial<PlaintextContent>;
    if (typeof c.path !== 'string' || typeof c.title !== 'string' || typeof c.slug !== 'string') {
      continue;
    }
    out.push(c as PlaintextContent);
  }
  return out;
}

export function filterPublicAttachments(
  records: Array<{ value: unknown }>,
  vaultRkey: string
): AttachmentMetaPlaintext[] {
  const out: AttachmentMetaPlaintext[] = [];
  for (const r of records) {
    if (!r || typeof r.value !== 'object' || r.value === null) continue;
    const v = r.value as Partial<AttachmentRecord>;
    if (v.vault !== vaultRkey) continue;
    if (!v.meta || typeof v.meta !== 'object') continue;
    if (
      'ciphertext' in v.meta ||
      (v.meta as { $type?: unknown }).$type === 'app.notesky.attachment#encrypted'
    ) {
      continue;
    }
    const m = v.meta as Partial<AttachmentMetaPlaintext>;
    if (typeof m.path !== 'string' || typeof m.mimeType !== 'string') continue;
    out.push(m as AttachmentMetaPlaintext);
  }
  return out;
}

export function registerPublishCommands(plugin: AtprotoSyncPlugin): void {
  plugin.addCommand({
    id: 'make-note-public',
    name: 'Make note public',
    checkCallback: (checking) => {
      const file = plugin.app.workspace.getActiveFile();
      if (!file || file.extension.toLowerCase() !== 'md') return false;
      if (!checking) void promptMakePublic(plugin, file);
      return true;
    },
  });

  plugin.addCommand({
    id: 'make-note-private',
    name: 'Make note private',
    checkCallback: (checking) => {
      const file = plugin.app.workspace.getActiveFile();
      if (!file || file.extension.toLowerCase() !== 'md') return false;
      if (!checking) void makePrivate(plugin, file);
      return true;
    },
  });

  plugin.addCommand({
    id: 'review-public-notes',
    name: 'Review public notes',
    callback: () => void reviewPublicNotes(plugin),
  });

  plugin.registerEvent(
    plugin.app.workspace.on('file-menu', (menu, file) => {
      if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') return;
      menu.addItem((item) =>
        item
          .setTitle('ATProto Sync: toggle public')
          .setIcon('globe')
          .onClick(async () => {
            try {
              const content = await plugin.app.vault.read(file);
              if (isPublicNote(content)) await makePrivate(plugin, file);
              else await promptMakePublic(plugin, file);
            } catch (err) {
              new Notice(
                `ATProto Sync: could not update note visibility — ${err instanceof Error ? err.message : err}`
              );
            }
          })
      );
    })
  );
}

export async function promptMakePublic(plugin: AtprotoSyncPlugin, file: TFile): Promise<void> {
  try {
    const previewContent = await plugin.app.vault.read(file);
    new MakePublicModal(plugin.app, file, previewContent, async (slug) => {
      const validSlug = validateSlug(slug);
      await plugin.app.vault.process(file, (latest) => setPublicFlag(latest, validSlug));
      const synced = await plugin.runSync(true);
      if (synced) {
        new Notice(`ATProto Sync: "${file.basename}" is now public.`);
      } else {
        new Notice(
          `ATProto Sync: "${file.basename}" was marked public locally, but sync did not complete — it remains local-only until sync succeeds.`
        );
      }
    }).open();
  } catch (err) {
    new Notice(`ATProto Sync: could not open publish dialog — ${err instanceof Error ? err.message : err}`);
  }
}

export async function makePrivate(plugin: AtprotoSyncPlugin, file: TFile): Promise<void> {
  try {
    let wasPublic = false;
    // Engine encryption always generates a fresh note key, so republishing
    // after this edit rotates the key as required.
    await plugin.app.vault.process(file, (latest) => {
      if (!isPublicNote(latest)) return latest;
      wasPublic = true;
      return removePublicFlag(latest);
    });
    if (!wasPublic) {
      new Notice('ATProto Sync: this note is not public.');
      return;
    }
    const synced = await plugin.runSync(true);
    if (synced) {
      new Notice(`ATProto Sync: "${file.basename}" is private again.`);
    } else {
      new Notice(
        `ATProto Sync: "${file.basename}" was marked private locally, but sync did not complete — it may still be public on your PDS until sync succeeds.`
      );
    }
  } catch (err) {
    new Notice(`ATProto Sync: could not make note private — ${err instanceof Error ? err.message : err}`);
  }
}

class MakePublicModal extends Modal {
  private slug: string;

  constructor(
    app: App,
    private readonly file: TFile,
    private readonly previewContent: string,
    private readonly onConfirm: (slug: string) => Promise<void>
  ) {
    super(app);
    this.slug = defaultAsciiSlug(file.basename);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl('h2', { text: `Make "${this.file.basename}" public?` });
    contentEl.createEl('p', {
      text: 'The following will be readable by anyone, unencrypted, on your PDS:',
    });
    const ul = contentEl.createEl('ul');
    ul.createEl('li', { text: `Title: ${this.file.basename}` });
    ul.createEl('li', { text: 'The full note text' });
    const embeds = extractEmbedTargets(this.previewContent);
    if (embeds.length > 0) {
      ul.createEl('li', {
        text: `Embedded attachments published unencrypted with it: ${embeds.join(', ')}`,
      });
    }

    new Setting(contentEl)
      .setName('Public slug')
      .setDesc('Used in public URLs (ASCII letters, numbers, hyphens, or underscores).')
      .addText((t) => t.setValue(this.slug).onChange((v) => (this.slug = v)));

    new Setting(contentEl)
      .addButton((b) =>
        b
          .setButtonText('Make public')
          .setCta()
          .onClick(async () => {
            const candidate = this.slug.trim() || defaultAsciiSlug(this.file.basename);
            let validSlug: string;
            try {
              validSlug = validateSlug(candidate);
            } catch (err) {
              new Notice(`ATProto Sync: ${err instanceof Error ? err.message : err}`);
              return;
            }
            this.close();
            try {
              await this.onConfirm(validSlug);
            } catch (err) {
              new Notice(
                `ATProto Sync: could not make note public — ${err instanceof Error ? err.message : err}`
              );
            }
          })
      )
      .addButton((b) => b.setButtonText('Cancel').onClick(() => this.close()));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export async function reviewPublicNotes(plugin: AtprotoSyncPlugin): Promise<void> {
  if (!plugin.pdsClient) {
    new Notice('ATProto Sync: connect to your PDS first.');
    return;
  }
  const vaultRkey = plugin.settings.vaultRkey;
  if (!vaultRkey) {
    new Notice('ATProto Sync: finish vault setup before reviewing public notes.');
    return;
  }
  try {
    const records = await plugin.pdsClient.listRecords(NOTE_COLLECTION);
    const publicNotes = filterPublicNotes(records, vaultRkey);
    const attachmentRecords = await plugin.pdsClient.listRecords(ATTACHMENT_COLLECTION);
    const publicAttachments = filterPublicAttachments(attachmentRecords, vaultRkey);
    new ReviewPublicModal(plugin, publicNotes, publicAttachments).open();
  } catch (err) {
    new Notice(
      `ATProto Sync: could not load public notes — ${err instanceof Error ? err.message : err}`
    );
  }
}

class ReviewPublicModal extends Modal {
  constructor(
    private readonly plugin: AtprotoSyncPlugin,
    private readonly notes: PlaintextContent[],
    private readonly attachments: AttachmentMetaPlaintext[]
  ) {
    super(plugin.app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl('h2', { text: 'Public notes' });
    if (this.notes.length === 0 && this.attachments.length === 0) {
      contentEl.createEl('p', { text: 'No public notes. Everything is encrypted.' });
      return;
    }
    for (const note of this.notes) {
      new Setting(contentEl)
        .setName(note.title)
        .setDesc(`${note.path} · /${note.slug}`)
        .addButton((b) =>
          b
            .setButtonText('Make private')
            .setDestructive()
            .onClick(async () => {
              try {
                const file = this.plugin.app.vault.getAbstractFileByPath(note.path);
                if (file instanceof TFile) {
                  await makePrivate(this.plugin, file);
                  this.close();
                } else {
                  new Notice(`ATProto Sync: local file not found for ${note.path}; sync first.`);
                }
              } catch (err) {
                new Notice(
                  `ATProto Sync: could not make note private — ${err instanceof Error ? err.message : err}`
                );
              }
            })
        );
    }
    if (this.attachments.length > 0) {
      contentEl.createEl('h3', { text: 'Public attachments' });
      contentEl.createEl('p', {
        text: 'Public because a public note embeds them; they re-encrypt automatically when those notes go private.',
      });
      for (const att of this.attachments) {
        new Setting(contentEl).setName(att.path).setDesc(att.mimeType);
      }
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
