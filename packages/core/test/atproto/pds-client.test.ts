import { describe, it, expect, vi } from 'vitest';
import { XRPCError, type Agent } from '@atproto/api';
import { RealPdsClient } from '../../src/atproto/pds-client';
import { BlobTooLargeError, CasError } from '../../src/sync/pds';

function makeMockAgent(overrides: Record<string, unknown> = {}) {
  const repo = {
    createRecord: vi.fn(),
    putRecord: vi.fn(),
    applyWrites: vi.fn(),
    getRecord: vi.fn(),
    listRecords: vi.fn(),
    deleteRecord: vi.fn(),
    ...(overrides.repo as Record<string, unknown> | undefined),
  };
  const sync = {
    getBlob: vi.fn(),
    ...(overrides.sync as Record<string, unknown> | undefined),
  };
  const server = {
    describeServer: vi.fn().mockResolvedValue({ data: { blobUploadLimit: 2_000_000 } }),
    deleteSession: vi.fn().mockResolvedValue({}),
    ...(overrides.server as Record<string, unknown> | undefined),
  };
  const agent = {
    com: { atproto: { repo, sync, server } },
    uploadBlob: vi.fn(),
    ...overrides,
  } as unknown as Agent;
  return { agent, repo, sync, server };
}

describe('RealPdsClient unit tests', () => {
  it('listRecords maps 429 errors and stops on repeated cursors', async () => {
    const { agent, repo } = makeMockAgent();
    repo.listRecords
      .mockResolvedValueOnce({
        data: {
          records: [{ uri: 'at://did:plc:x/app.notesky.note/r1', cid: 'c1', value: { a: 1 } }],
          cursor: 'stuck-cursor',
        },
      })
      .mockResolvedValueOnce({
        data: {
          records: [{ uri: 'at://did:plc:x/app.notesky.note/r1', cid: 'c1', value: { a: 1 } }],
          cursor: 'stuck-cursor',
        },
      });
    const client = new RealPdsClient(agent, 'did:plc:x');
    const recs = await client.listRecords('app.notesky.note');
    expect(recs).toHaveLength(1);
    expect(repo.listRecords).toHaveBeenCalledTimes(2);

    repo.listRecords.mockRejectedValueOnce(new XRPCError(429, 'RateLimitExceeded', 'slow down'));
    await expect(client.listRecords('app.notesky.note')).rejects.toThrow(/rate-limiting/i);
  });

  it('applyCreates does not probe getRecord on 429 rate-limit errors', async () => {
    const { agent, repo } = makeMockAgent();
    repo.applyWrites.mockRejectedValueOnce(new XRPCError(429, 'RateLimitExceeded', 'slow down'));
    const client = new RealPdsClient(agent, 'did:plc:x');
    await expect(
      client.applyCreates([{ collection: 'app.notesky.note', rkey: 'r1', value: {} }])
    ).rejects.toThrow(/rate-limiting/i);
    expect(repo.getRecord).not.toHaveBeenCalled();
  });

  it('maps plain XRPCError InvalidSwap, RecordNotFound, and BlobTooLarge codes', async () => {
    const { agent, repo } = makeMockAgent();
    const client = new RealPdsClient(agent, 'did:plc:x');

    repo.putRecord.mockRejectedValueOnce(new XRPCError(400, 'InvalidSwap', 'bad swap'));
    await expect(client.putRecord('app.notesky.note', 'r1', {}, 'oldcid')).rejects.toBeInstanceOf(CasError);

    repo.getRecord.mockRejectedValueOnce(new XRPCError(400, 'RecordNotFound', 'missing'));
    expect(await client.getRecord('app.notesky.note', 'r1')).toBeNull();

    (agent.uploadBlob as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new XRPCError(400, 'BlobTooLarge', 'too big')
    );
    await expect(client.uploadBlob(new Uint8Array([1]), 'image/png')).rejects.toBeInstanceOf(
      BlobTooLargeError
    );
  });

  it('caches getBlobLimit across calls and supports deleteSession', async () => {
    const { agent, server } = makeMockAgent();
    const client = new RealPdsClient(agent, 'did:plc:x');
    expect(await client.getBlobLimit()).toBe(2_000_000);
    expect(await client.getBlobLimit()).toBe(2_000_000);
    expect(server.describeServer).toHaveBeenCalledTimes(1);

    await client.deleteSession();
    expect(server.deleteSession).toHaveBeenCalledTimes(1);
  });
});
