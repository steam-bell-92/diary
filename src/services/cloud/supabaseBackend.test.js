import { describe, it, expect } from 'vitest';
import { SupabaseCloudBackend } from './supabaseBackend';

function createFakeClient({ pullResult, accountRow = null }) {
  const calls = [];
  const accountQueries = [];

  const client = {
    async rpc(fn, params) {
      calls.push({ fn, params });
      if (fn === 'sync_pull') return { data: pullResult, error: null };
      throw new Error(`Unexpected RPC ${fn}`);
    },
    from(table) {
      const chain = {
        _table: table,
        select() {
          return chain;
        },
        eq() {
          return chain;
        },
        async maybeSingle() {
          accountQueries.push(table);
          return { data: accountRow, error: null };
        },
      };
      return chain;
    },
  };

  return { client, calls, accountQueries };
}

const sqlRow = {
  id: 'rev-1',
  record_id: 'rec-1',
  parent_revision_id: null,
  device_id: 'dev-other',
  key_epoch: 2,
  ciphertext: 'ciphertext',
  iv: 'iv-value',
  seq: '7',
  client_created_at: '2026-01-01T00:00:00.000Z',
};

describe('SupabaseCloudBackend.syncPull', () => {
  it('combines the SQL row set with the current account key epoch from RLS', async () => {
    const { client, calls, accountQueries } = createFakeClient({
      pullResult: [sqlRow],
      accountRow: {
        key_epoch: 3,
        recovery_envelope: {},
        updated_at: '2026-01-02T00:00:00.000Z',
      },
    });
    const backend = new SupabaseCloudBackend({ client, userId: 'user-1' });

    const result = await backend.syncPull({
      deviceId: 'dev-1',
      afterSeq: 4,
      limit: 50,
    });

    expect(calls).toEqual([
      {
        fn: 'sync_pull',
        params: { p_device_id: 'dev-1', p_after_seq: 4, p_limit: 50 },
      },
    ]);
    expect(accountQueries).toEqual(['diary_accounts']);
    expect(result.keyEpoch).toBe(3);
    expect(result.revisions).toEqual([
      {
        id: 'rev-1',
        recordId: 'rec-1',
        parentRevisionId: null,
        deviceId: 'dev-other',
        keyEpoch: 2,
        ciphertext: 'ciphertext',
        iv: 'iv-value',
        seq: 7,
        clientCreatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
  });

  it('leaves keyEpoch undefined when the account is not initialized yet', async () => {
    const { client } = createFakeClient({
      pullResult: [],
      accountRow: null,
    });
    const backend = new SupabaseCloudBackend({ client, userId: 'user-1' });

    const result = await backend.syncPull({ deviceId: 'dev-1' });

    expect(result.keyEpoch).toBeUndefined();
    expect(result.revisions).toEqual([]);
  });

  it('prefers an object-shaped response with keyEpoch without an extra read', async () => {
    const { client, accountQueries } = createFakeClient({
      pullResult: { keyEpoch: 4, revisions: [sqlRow] },
      accountRow: { key_epoch: 999 },
    });
    const backend = new SupabaseCloudBackend({ client, userId: 'user-1' });

    const result = await backend.syncPull({ deviceId: 'dev-1' });

    expect(result.keyEpoch).toBe(4);
    expect(result.revisions).toHaveLength(1);
    expect(accountQueries).toEqual([]);
  });
});
