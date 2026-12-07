import { randomUUID } from 'node:crypto';
import { getChatReactions } from './chat-reactions.js';
import { avatarUrl, avatarUrlFromRecord } from './avatars.js';
import { attachChatFilesToMessage, listChatAttachments } from './chat-attachments.js';
import { requireChatRoom } from './chat-rooms.js';

function getMembership(context) {
  const membership = context?.activeMembership;
  if (!membership?.id || !membership?.companyId || membership.status === 'INACTIVE') {
    throw new Error('Company access is required');
  }
  return membership;
}

function serializeRow(row) {
  return {
    id: row.id,
    companyId: row.companyId,
    roomId: row.roomId || '',
    authorMembershipId: row.authorMembershipId,
    clientMessageId: row.clientMessageId || '',
    body: row.body,
    createdAt: new Date(row.createdAt).toISOString(),
    editedAt: row.editedAt ? new Date(row.editedAt).toISOString() : '',
    deletedAt: row.deletedAt ? new Date(row.deletedAt).toISOString() : '',
    author: {
      membershipId: row.authorMembershipId,
      name: row.authorName || row.authorEmail || 'User',
      role: row.authorRole || '',
      avatarDataUrl: avatarUrlFromRecord(row.authorUserId, { hash: row.authorAvatarHash }) ||
        avatarUrl(row.authorUserId, row.authorAvatarDataUrl),
    },
    replyTo: row.replyToMessageId ? {
      id: row.replyToMessageId,
      body: row.replyDeletedAt ? '' : (row.replyBody || ''),
      deleted: Boolean(row.replyDeletedAt),
      author: {
        name: row.replyAuthorName || row.replyAuthorEmail || 'User',
      },
    } : null,
  };
}

const messageSelect = `
  m.id,
  m.company_id AS "companyId",
  m.room_id AS "roomId",
  m.author_membership_id AS "authorMembershipId",
  m.client_message_id AS "clientMessageId",
  m.body,
  m.created_at AS "createdAt",
  m.edited_at AS "editedAt",
  m.deleted_at AS "deletedAt",
  m.reply_to_message_id AS "replyToMessageId",
  u.name AS "authorName",
  u.id AS "authorUserId",
  u.email AS "authorEmail",
  u.profile ->> 'avatarDataUrl' AS "authorAvatarDataUrl",
  ua.hash AS "authorAvatarHash",
  cm.role::text AS "authorRole",
  rm.body AS "replyBody",
  rm.deleted_at AS "replyDeletedAt",
  ru.name AS "replyAuthorName",
  ru.email AS "replyAuthorEmail"
`;

const messageJoins = `
  FROM chat_messages m
  JOIN company_memberships cm ON cm.id = m.author_membership_id
  JOIN users u ON u.id = cm."userId"
  LEFT JOIN user_avatars ua ON ua."userId" = u.id
  LEFT JOIN chat_messages rm ON rm.id = m.reply_to_message_id
  LEFT JOIN company_memberships rcm ON rcm.id = rm.author_membership_id
  LEFT JOIN users ru ON ru.id = rcm."userId"
`;

async function findMessage(client, companyId, id, roomId = '') {
  const rows = await client.$queryRawUnsafe(
    `SELECT ${messageSelect}
       ${messageJoins}
      WHERE m.company_id = $1
        AND m.id = $2
        AND ($3 = '' OR m.room_id = $3)
      LIMIT 1`,
    companyId,
    id,
    roomId,
  );
  return rows[0] || null;
}

async function attachReactions(client, context, rows) {
  const ordered = rows.map(serializeRow);
  if (!ordered.length) return [];
  const reactionPayload = await getChatReactions(client, context, ordered.map(item => item.id));
  const attachmentsByMessage = await listChatAttachments(client, context.activeMembership.companyId, ordered.map(item => item.id));
  return ordered.map(item => ({
    ...item,
    reactions: reactionPayload.byMessage[item.id] || [],
    attachments: attachmentsByMessage[item.id] || [],
  }));
}

export async function listChatMessages(client, context, { before = '', beforeId = '', limit = 50, roomId = '' } = {}) {
  const membership = getMembership(context);
  const room = await requireChatRoom(client, context, roomId);
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 50));
  const safeBeforeId = String(beforeId || '').trim().slice(0, 120);
  const beforeDate = before ? new Date(before) : null;
  if (before && Number.isNaN(beforeDate.getTime())) throw new Error('Invalid chat cursor');

  let rows;
  if (safeBeforeId) {
    rows = await client.$queryRawUnsafe(
      `SELECT ${messageSelect}
         ${messageJoins}
        WHERE m.company_id = $1 AND m.room_id = $4
          AND m.deleted_at IS NULL
          AND (m.created_at, m.id) < (
            SELECT cursor.created_at, cursor.id
              FROM chat_messages cursor
             WHERE cursor.id = $2
               AND cursor.company_id = $1 AND cursor.room_id = $4
             LIMIT 1
          )
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT $3`,
      membership.companyId,
      safeBeforeId,
      safeLimit,
      room.id,
    );
  } else if (beforeDate) {
    rows = await client.$queryRawUnsafe(
      `SELECT ${messageSelect}
         ${messageJoins}
        WHERE m.company_id = $1 AND m.room_id = $4
          AND m.deleted_at IS NULL
          AND m.created_at < $2
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT $3`,
      membership.companyId,
      beforeDate,
      safeLimit,
      room.id,
    );
  } else {
    rows = await client.$queryRawUnsafe(
      `SELECT ${messageSelect}
         ${messageJoins}
        WHERE m.company_id = $1 AND m.room_id = $3
          AND m.deleted_at IS NULL
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT $2`,
      membership.companyId,
      safeLimit,
      room.id,
    );
  }

  const messages = await attachReactions(client, context, [...rows].reverse());
  return { messages, hasMore: rows.length === safeLimit };
}

export async function getChatMessageContext(client, context, messageId, { radius = 20, roomId = '' } = {}) {
  const membership = getMembership(context);
  const room = await requireChatRoom(client, context, roomId);
  const safeMessageId = String(messageId || '').trim().slice(0, 120);
  const safeRadius = Math.max(5, Math.min(40, Number(radius) || 20));
  if (!safeMessageId) throw new Error('Chat message is required');

  const targetRows = await client.$queryRawUnsafe(
    `SELECT ${messageSelect}
       ${messageJoins}
      WHERE m.company_id = $1 AND m.room_id = $3
        AND m.id = $2
        AND m.deleted_at IS NULL
      LIMIT 1`,
    membership.companyId,
    safeMessageId,
    room.id,
  );
  if (!targetRows[0]) throw new Error('Chat message not found');

  const olderRows = await client.$queryRawUnsafe(
    `SELECT ${messageSelect}
       ${messageJoins}
      WHERE m.company_id = $1 AND m.room_id = $4
        AND m.deleted_at IS NULL
        AND (m.created_at, m.id) < (
          SELECT cursor.created_at, cursor.id
            FROM chat_messages cursor
             WHERE cursor.id = $2
               AND cursor.company_id = $1 AND cursor.room_id = $4
           LIMIT 1
        )
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT $3`,
    membership.companyId,
    safeMessageId,
    safeRadius,
    room.id,
  );

  const newerRows = await client.$queryRawUnsafe(
    `SELECT ${messageSelect}
       ${messageJoins}
      WHERE m.company_id = $1 AND m.room_id = $4
        AND m.deleted_at IS NULL
        AND (m.created_at, m.id) > (
          SELECT cursor.created_at, cursor.id
            FROM chat_messages cursor
             WHERE cursor.id = $2
               AND cursor.company_id = $1 AND cursor.room_id = $4
           LIMIT 1
        )
      ORDER BY m.created_at ASC, m.id ASC
      LIMIT $3`,
    membership.companyId,
    safeMessageId,
    safeRadius,
    room.id,
  );

  const combined = [
    ...[...olderRows].reverse(),
    targetRows[0],
    ...newerRows,
  ];
  const messages = await attachReactions(client, context, combined);
  return {
    targetId: safeMessageId,
    messages,
    hasOlder: olderRows.length === safeRadius,
    hasNewer: newerRows.length === safeRadius,
  };
}

export async function getChatSummary(client, context, { roomId = '' } = {}) {
  const membership = getMembership(context);
  const room = await requireChatRoom(client, context, roomId);
  const rows = await client.$queryRaw`
    WITH read_state AS (
      SELECT last_read_at
        FROM chat_read_states
       WHERE membership_id = ${membership.id} AND room_id = ${room.id}
       LIMIT 1
    ),
    latest_message AS (
      SELECT created_at
        FROM chat_messages
       WHERE company_id = ${membership.companyId} AND room_id = ${room.id}
         AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC
       LIMIT 1
    )
    SELECT
      (
        SELECT COUNT(*)::int
          FROM chat_messages m
         WHERE m.company_id = ${membership.companyId} AND m.room_id = ${room.id}
           AND m.author_membership_id <> ${membership.id}
           AND m.deleted_at IS NULL
           AND m.created_at > COALESCE(
             (SELECT last_read_at FROM read_state),
             TIMESTAMP 'epoch'
           )
      ) AS "unreadCount",
      (SELECT created_at FROM latest_message) AS "lastMessageAt",
      (SELECT last_read_at FROM read_state) AS "lastReadAt"
  `;
  const row = rows[0] || {};
  return {
    unreadCount: Number(row.unreadCount || 0),
    lastMessageAt: row.lastMessageAt ? new Date(row.lastMessageAt).toISOString() : '',
    lastReadAt: row.lastReadAt ? new Date(row.lastReadAt).toISOString() : '',
  };
}

export async function getChatReadStates(client, context, { roomId = '' } = {}) {
  const membership = getMembership(context);
  const room = await requireChatRoom(client, context, roomId);
  const rows = await client.$queryRaw`
    SELECT s.membership_id AS "membershipId",
           s.last_read_at AS "lastReadAt",
           u.name AS "name",
           u.email AS "email"
      FROM chat_read_states s
      JOIN company_memberships cm ON cm.id = s.membership_id
      JOIN users u ON u.id = cm."userId"
     WHERE s.company_id = ${membership.companyId} AND s.room_id = ${room.id}
       AND s.membership_id <> ${membership.id}
       AND cm.status = 'ACTIVE'
       AND cm."deletedAt" IS NULL
       AND u."deletedAt" IS NULL
  `;
  return {
    states: rows.map(row => ({
      membershipId: row.membershipId,
      lastReadAt: new Date(row.lastReadAt).toISOString(),
      name: row.name || row.email || 'User',
    })),
  };
}

export async function createChatMessage(client, context, body = {}) {
  const membership = getMembership(context);
  const room = await requireChatRoom(client, context, body.roomId || '');
  const messageBody = String(body.body || '').trim();
  const attachmentIds = [...new Set((Array.isArray(body.attachmentIds) ? body.attachmentIds : [])
    .map(id => String(id || '').trim()).filter(Boolean))];
  if (attachmentIds.length > 5) throw new Error('Too many chat attachments');
  if (!messageBody && !attachmentIds.length) throw new Error('Message is required');
  if (messageBody.length > 4000) throw new Error('Message is too long');
  const clientMessageId = String(body.clientMessageId || '').trim().slice(0, 120) || null;
  const requestedReplyId = String(body.replyToMessageId || '').trim().slice(0, 120) || null;
  let replyToMessageId = null;

  if (requestedReplyId) {
    const replyRows = await client.$queryRaw`
      SELECT id
        FROM chat_messages
       WHERE id = ${requestedReplyId}
         AND company_id = ${membership.companyId} AND room_id = ${room.id}
         AND deleted_at IS NULL
       LIMIT 1
    `;
    if (!replyRows[0]?.id) throw new Error('Reply message not found');
    replyToMessageId = replyRows[0].id;
  }

  if (clientMessageId) {
    const existing = await client.$queryRaw`
      SELECT id FROM chat_messages
       WHERE author_membership_id = ${membership.id}
         AND room_id = ${room.id}
         AND client_message_id = ${clientMessageId}
       LIMIT 1
    `;
    if (existing[0]?.id) {
      const row = await findMessage(client, membership.companyId, existing[0].id, room.id);
      return { message: serializeRow(row), duplicate: true };
    }
  }

  const id = randomUUID();
  await client.$executeRaw`
    INSERT INTO chat_messages (id, company_id, room_id, author_membership_id, client_message_id, body, reply_to_message_id)
    VALUES (${id}, ${membership.companyId}, ${room.id}, ${membership.id}, ${clientMessageId}, ${messageBody}, ${replyToMessageId})
  `;
  await client.$executeRaw`UPDATE chat_rooms SET updated_at = CURRENT_TIMESTAMP WHERE id = ${room.id}`;
  await attachChatFilesToMessage(client, context, id, attachmentIds);
  const row = await findMessage(client, membership.companyId, id, room.id);
  const [message] = await attachReactions(client, context, [row]);
  return { message, duplicate: false };
}

export async function markChatRead(client, context, body = {}) {
  const membership = getMembership(context);
  const room = await requireChatRoom(client, context, body.roomId || '');
  const messageId = String(body.messageId || '').trim().slice(0, 120);

  if (messageId) {
    const rows = await client.$queryRaw`
    INSERT INTO chat_read_states (membership_id, company_id, room_id, last_read_at, updated_at)
      SELECT ${membership.id}, ${membership.companyId}, ${room.id}, m.created_at, CURRENT_TIMESTAMP
        FROM chat_messages m
       WHERE m.id = ${messageId}
         AND m.company_id = ${membership.companyId}
         AND m.room_id = ${room.id}
         AND m.deleted_at IS NULL
      ON CONFLICT (room_id, membership_id)
      DO UPDATE SET
        company_id = EXCLUDED.company_id,
        last_read_at = GREATEST(chat_read_states.last_read_at, EXCLUDED.last_read_at),
        updated_at = CURRENT_TIMESTAMP
      RETURNING last_read_at AS "lastReadAt"
    `;
    if (!rows[0]?.lastReadAt) throw new Error('Chat message not found');
    return { ok: true, roomId: room.id, lastReadAt: new Date(rows[0].lastReadAt).toISOString() };
  }

  const requested = body.readAt ? new Date(body.readAt) : new Date();
  if (Number.isNaN(requested.getTime())) throw new Error('Invalid read timestamp');
  const latestRows = await client.$queryRaw`
    SELECT created_at AS "createdAt"
      FROM chat_messages
       WHERE company_id = ${membership.companyId} AND room_id = ${room.id}
       AND deleted_at IS NULL
     ORDER BY created_at DESC, id DESC
     LIMIT 1
  `;
  if (!latestRows[0]?.createdAt) return { ok: true, roomId: room.id, lastReadAt: '' };
  const latestAt = new Date(latestRows[0].createdAt);
  const readAt = requested.getTime() > latestAt.getTime() ? latestAt : requested;

  const rows = await client.$queryRaw`
    INSERT INTO chat_read_states (membership_id, company_id, room_id, last_read_at, updated_at)
    VALUES (${membership.id}, ${membership.companyId}, ${room.id}, ${readAt}, CURRENT_TIMESTAMP)
    ON CONFLICT (room_id, membership_id)
    DO UPDATE SET
      company_id = EXCLUDED.company_id,
      last_read_at = GREATEST(chat_read_states.last_read_at, EXCLUDED.last_read_at),
      updated_at = CURRENT_TIMESTAMP
    RETURNING last_read_at AS "lastReadAt"
  `;
  return { ok: true, roomId: room.id, lastReadAt: new Date(rows[0].lastReadAt).toISOString() };
}

export async function deleteChatMessage(client, context, messageId, requestedRoomId = '') {
  const membership = getMembership(context);
  const room = await requireChatRoom(client, context, requestedRoomId);
  const row = await findMessage(client, membership.companyId, messageId, room.id);
  if (!row || row.deletedAt) throw new Error('Chat message not found');
  const canDelete = row.authorMembershipId === membership.id || membership.role === 'MANAGER';
  if (!canDelete) throw new Error('Cannot delete this message');
  const deletedAt = new Date();
  await client.$executeRaw`
    UPDATE chat_messages
       SET deleted_at = ${deletedAt}
     WHERE id = ${row.id}
       AND company_id = ${membership.companyId}
       AND room_id = ${room.id}
  `;
  return { ok: true, roomId: room.id, id: row.id, deletedAt: deletedAt.toISOString() };
}

export async function editChatMessage(client, context, messageId, requestedRoomId = '', body = '') {
  const membership = getMembership(context);
  const room = await requireChatRoom(client, context, requestedRoomId);
  const messageBody = String(body || '').trim();
  if (!messageBody || messageBody.length > 4000) throw new Error('Message must contain 1 to 4000 characters');
  const row = await findMessage(client, membership.companyId, messageId, room.id);
  if (!row || row.deletedAt) throw new Error('Chat message not found');
  if (row.authorMembershipId !== membership.id) throw new Error('Cannot edit this message');
  await client.$executeRaw`
    UPDATE chat_messages SET body = ${messageBody}, edited_at = CURRENT_TIMESTAMP
     WHERE id = ${row.id} AND company_id = ${membership.companyId} AND room_id = ${room.id}
  `;
  const updated = await findMessage(client, membership.companyId, row.id, room.id);
  const [message] = await attachReactions(client, context, [updated]);
  return { ok: true, message };
}
