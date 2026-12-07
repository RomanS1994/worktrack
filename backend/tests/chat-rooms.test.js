import assert from 'node:assert/strict';
import test from 'node:test';

import { createChatRoom, listChatRooms } from '../services/chat-rooms.js';

function context(role = 'EMPLOYEE') {
  return {
    activeMembership: {
      id: 'membership-1',
      companyId: 'company-1',
      role,
      status: 'ACTIVE',
    },
  };
}

test('only a manager can create a chat room', async () => {
  let databaseCalls = 0;
  const client = {
    companyMembership: { findMany: async () => { databaseCalls += 1; return []; } },
    $executeRaw: async () => { databaseCalls += 1; },
    $queryRaw: async () => { databaseCalls += 1; return []; },
  };

  await assert.rejects(
    createChatRoom(client, context('EMPLOYEE'), { name: 'Об’єкт Бероун', memberIds: [] }),
    /Manager access is required/,
  );
  assert.equal(databaseCalls, 0);
});

test('chat room listing is restricted to rooms joined by the active membership and company', async () => {
  let query;
  const client = {
    $queryRaw: async (strings, ...values) => {
      query = { sql: strings.join('?'), values };
      return [];
    },
  };

  const result = await listChatRooms(client, context());

  assert.deepEqual(result, { rooms: [] });
  assert.match(query.sql, /JOIN chat_room_members/);
  assert.match(query.sql, /self\.membership_id = \?/);
  assert.match(query.sql, /self\.left_at IS NULL/);
  assert.match(query.sql, /WHERE r\.company_id = \?/);
  assert.deepEqual(query.values, ['membership-1', 'membership-1', 'membership-1', 'membership-1', 'company-1', '', '']);
});

test('room list batches participants and keeps unread counts and ordering', async () => {
  const date = new Date('2026-09-06T08:15:00.000Z');
  const room = { name: 'Group', type: 'GROUP', createdAt: date, updatedAt: date, memberCount: 1 };
  const reads = [];
  const client = {
    async $queryRaw(parts, ...values) {
      reads.push(values);
      if (reads.length === 1) return [
        { ...room, id: 'group-2', unreadCount: 3, lastMessage: { id: 'msg-1', body: 'Hello', createdAt: date } },
        { ...room, id: 'group-1', unreadCount: 0 },
      ];
      return [{ roomId: 'group-1', membershipId: 'member-1', userId: 'user-1', name: 'Anna', role: 'EMPLOYEE' }];
    },
  };
  const { rooms } = await listChatRooms(client, context());
  assert.equal(reads.length, 2);
  assert.deepEqual(reads[1], [['group-2', 'group-1']]);
  assert.deepEqual(rooms.map(room => room.id), ['group-2', 'group-1']);
  assert.equal(rooms[0].unreadCount, 3);
  assert.equal(rooms[0].lastMessage.createdAt, date.toISOString());
  assert.equal(rooms[1].participants[0].name, 'Anna');
});
