import assert from 'node:assert/strict';
import test from 'node:test';

import { markChatRead } from '../services/company-chat.js';

function context() {
  return {
    activeMembership: {
      id: 'member-1',
      companyId: 'company-1',
      status: 'ACTIVE',
    },
  };
}

function taggedValues(args) {
  return args.slice(1);
}

test('mark chat read resolves read time from a message in the active company', async () => {
  const messageAt = new Date('2026-09-06T08:15:00.000Z');
  const client = {
    $queryRaw: async (...args) => {
      const sql = args[0].join('');
      if (/SELECT r\.id, r\.type/.test(sql)) return [{ id: 'room-1', type: 'COMPANY' }];
      const values = taggedValues(args);
      assert.equal(values[0], 'member-1');
      assert.equal(values[1], 'company-1');
      assert.equal(values[2], 'room-1');
      assert.equal(values[3], 'message-1');
      assert.equal(values[4], 'company-1');
      assert.equal(values[5], 'room-1');
      return [{ lastReadAt: messageAt }];
    },
  };

  const result = await markChatRead(client, context(), { messageId: 'message-1' });

  assert.equal(result.roomId, 'room-1');
  assert.equal(result.lastReadAt, messageAt.toISOString());
});

test('mark chat read rejects a message outside the active company', async () => {
  const client = {
    $queryRaw: async (...args) => /SELECT r\.id, r\.type/.test(args[0].join(''))
      ? [{ id: 'room-1', type: 'COMPANY' }]
      : [],
  };

  await assert.rejects(
    markChatRead(client, context(), { messageId: 'other-company-message' }),
    /Chat message not found/,
  );
});

test('legacy read timestamp is clamped and reports the persisted, monotonic read state', async () => {
  const latestAt = new Date('2026-09-06T09:00:00.000Z');
  const persistedAt = new Date('2026-09-06T09:05:00.000Z');
  let writtenAt = null;
  const client = {
    $queryRaw: async (...args) => {
      const sql = args[0].join('');
      if (/SELECT r\.id, r\.type/.test(sql)) return [{ id: 'room-1', type: 'COMPANY' }];
      if (/INSERT INTO chat_read_states/.test(sql)) {
        writtenAt = taggedValues(args)[3];
        return [{ lastReadAt: persistedAt }];
      }
      return [{ createdAt: latestAt }];
    },
  };

  const result = await markChatRead(client, context(), { readAt: '2099-01-01T00:00:00.000Z' });

  assert.equal(result.lastReadAt, persistedAt.toISOString());
  assert.equal(new Date(writtenAt).toISOString(), latestAt.toISOString());
});
