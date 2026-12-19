import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TFile } from 'obsidian';
import { notices } from './obsidian-stub';
import {
  filterPublicAttachments,
  filterPublicNotes,
  makePrivate,
  reviewPublicNotes,
} from '../src/publish';

beforeEach(() => {
  notices.length = 0;
});

describe('publish public-record filtering', () => {
  it('filters notes by vaultRkey and skips encrypted or malformed records', () => {
    const records = [
      // Matching public note
      {
        value: {
          vault: 'vaultA',
          content: {
            $type: 'app.notesky.note#plaintext',
            path: 'hello.md',
            title: 'Hello',
            slug: 'hello',
            text: 'hi',
          },
        },
      },
      // Different vault (must be excluded)
      {
        value: {
          vault: 'vaultB',
          content: {
            $type: 'app.notesky.note#plaintext',
            path: 'other.md',
            title: 'Other',
            slug: 'other',
            text: 'hi',
          },
        },
      },
      // Encrypted note in same vault
      {
        value: {
          vault: 'vaultA',
          content: {
            $type: 'app.notesky.note#encrypted',
            ciphertext: 'abc',
          },
        },
      },
      // Malformed records (null value, missing content object, non-string fields)
      { value: null },
      { value: { vault: 'vaultA', content: 'not-an-object' } },
      { value: { vault: 'vaultA', content: { path: 123, title: 'Bad', slug: 'bad' } } },
    ];

    const filtered = filterPublicNotes(records, 'vaultA');
    expect(filtered).toHaveLength(1);
    expect(filtered[0].path).toBe('hello.md');
  });

  it('filters attachments by vaultRkey and skips encrypted or malformed records', () => {
    const records = [
      {
        value: {
          vault: 'vaultA',
          meta: {
            $type: 'app.notesky.attachment#plaintext',
            path: 'img.png',
            mimeType: 'image/png',
          },
        },
      },
      {
        value: {
          vault: 'vaultB',
          meta: {
            $type: 'app.notesky.attachment#plaintext',
            path: 'other.png',
            mimeType: 'image/png',
          },
        },
      },
      {
        value: {
          vault: 'vaultA',
          meta: {
            $type: 'app.notesky.attachment#encrypted',
            ciphertext: 'xyz',
          },
        },
      },
      { value: { vault: 'vaultA', meta: null } },
      { value: { vault: 'vaultA', meta: { path: 'missing-mime.png' } } },
    ];

    const filtered = filterPublicAttachments(records, 'vaultA');
    expect(filtered).toEqual([
      {
        $type: 'app.notesky.attachment#plaintext',
        path: 'img.png',
        mimeType: 'image/png',
      },
    ]);
  });
});

describe('makePrivate & reviewPublicNotes error handling', () => {
  it('uses vault.process and warns when sync does not complete', async () => {
    let fileText = '---\nnotesky_public: true\nnotesky_slug: test\n---\n\nHello';
    const file = Object.assign(new TFile(), { path: 'test.md', basename: 'test', extension: 'md' });
    const processSpy = vi.fn(async (_f: TFile, fn: (data: string) => string) => {
      fileText = fn(fileText);
      return fileText;
    });
    const runSync = vi.fn(async () => false);
    const plugin = {
      app: { vault: { process: processSpy } },
      runSync,
    };

    await makePrivate(plugin as never, file);
    expect(processSpy).toHaveBeenCalledTimes(1);
    expect(runSync).toHaveBeenCalledWith(true);
    expect(fileText).not.toContain('notesky_public');
    expect(notices.some((n) => n.includes('sync did not complete'))).toBe(true);
    expect(notices.some((n) => n.includes('is private again'))).toBe(false);
  });

  it('confirms private only after runSync succeeds', async () => {
    let fileText = '---\nnotesky_public: true\n---\n\nHello';
    const file = Object.assign(new TFile(), { path: 'ok.md', basename: 'ok', extension: 'md' });
    const plugin = {
      app: {
        vault: {
          process: vi.fn(async (_f: TFile, fn: (data: string) => string) => {
            fileText = fn(fileText);
            return fileText;
          }),
        },
      },
      runSync: vi.fn(async () => true),
    };

    await makePrivate(plugin as never, file);
    expect(notices.some((n) => n.includes('"ok" is private again.'))).toBe(true);
  });

  it('catches PDS errors in reviewPublicNotes and surfaces a user-facing Notice', async () => {
    const plugin = {
      app: {},
      settings: { vaultRkey: 'vaultA' },
      pdsClient: {
        listRecords: vi.fn(async () => {
          throw new Error('PDS offline');
        }),
      },
    };
    await reviewPublicNotes(plugin as never);
    expect(notices.some((n) => n.includes('PDS offline'))).toBe(true);
  });
});
