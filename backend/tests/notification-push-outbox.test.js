import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { createNotification, deliverNotificationPush } from '../services/notifications.js';
import { processNotificationPushBatch } from '../services/notification-push-outbox.js';

const databaseUrl = process.env.WORKTRACK_TEST_DATABASE_URL;

test('push jobs commit with notifications, retry per device, and are not claimed twice', {
  skip: !databaseUrl && 'Set WORKTRACK_TEST_DATABASE_URL to an isolated migrated test database',
}, async t => {
  const { PrismaClient } = await import('@prisma/client');
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  const companyId = randomUUID();
  const userId = randomUUID();
  const membershipId = randomUUID();
  t.after(async () => {
    try {
      await db.company.deleteMany({ where: { id: companyId } });
      await db.user.deleteMany({ where: { id: userId } });
    } finally {
      await db.$disconnect();
    }
  });
  await db.company.create({ data: { id: companyId, name: 'Push test', slug: companyId } });
  const endpoints = ['https://push.example.invalid/one', 'https://push.example.invalid/two'];
  await db.user.create({ data: {
    id: userId, email: `${userId}@example.invalid`, passwordHash: 'test-fixture', name: 'Worker',
    profile: { pushSubscriptions: endpoints.map((endpoint, index) => ({
      endpoint, membershipId, companyId, language: index === 0 ? 'uk' : 'en',
    })) },
  } });
  await db.companyMembership.create({ data: { id: membershipId, userId, companyId, role: 'EMPLOYEE' } });

  const payload = {
    companyId, recipientMembershipId: membershipId,
    type: 'weekly_submission.approved', title: 'Week approved', message: '2026-08-03 - 2026-08-09',
  };
  await assert.rejects(db.$transaction(async tx => {
    await createNotification(tx, payload);
    assert.equal(await db.notificationPushDelivery.count({ where: { notification: { companyId } } }), 0);
    throw new Error('test rollback');
  }), /test rollback/);
  assert.equal(await db.notification.count({ where: { companyId } }), 0);
  assert.equal(await db.notificationPushDelivery.count({ where: { notification: { companyId } } }), 0);

  const notification = await db.$transaction(tx => createNotification(tx, payload));
  const where = { notificationId: notification.id };
  assert.equal(await db.notificationPushDelivery.count({ where }), 2);
  const calls = new Map();
  const send = async (subscription, message) => {
    assert.equal(message.id, notification.id);
    const attempt = (calls.get(subscription.endpoint) || 0) + 1;
    calls.set(subscription.endpoint, attempt);
    if (subscription.endpoint === endpoints[1] && attempt === 1) return { ok: false, status: 503 };
    return { ok: true, status: 201 };
  };
  const deliver = (client, value, hash) => deliverNotificationPush(client, value, hash, send);
  await Promise.all([processNotificationPushBatch(db, { deliver }), processNotificationPushBatch(db, { deliver })]);
  assert.deepEqual(endpoints.map(endpoint => calls.get(endpoint)), [1, 1]);
  const unresolved = await db.notificationPushDelivery.findFirst({ where });
  assert.equal(unresolved.attempts, 1);
  assert.ok(unresolved.availableAt > new Date());
  await db.notificationPushDelivery.updateMany({ where, data: { availableAt: new Date(0) } });
  await processNotificationPushBatch(db, { deliver });
  assert.deepEqual(endpoints.map(endpoint => calls.get(endpoint)), [1, 2]);
  assert.equal(await db.notification.count({ where: { companyId } }), 1);
  assert.equal(await db.notificationPushDelivery.count({ where }), 0);

  const interrupted = await db.$transaction(tx => createNotification(tx, payload));
  const interruptedWhere = { notificationId: interrupted.id };
  await db.notificationPushDelivery.updateMany({
    where: interruptedWhere,
    data: { leaseToken: 'stopped-worker', availableAt: new Date(0), attempts: 1 },
  });
  let releaseDelivery;
  const pendingDelivery = new Promise(resolve => { releaseDelivery = resolve; });
  let deliveryStarted;
  const claimed = new Promise(resolve => { deliveryStarted = resolve; });
  const processing = processNotificationPushBatch(db, {
    deliver: async () => {
      deliveryStarted();
      await pendingDelivery;
      return 'complete';
    },
  });
  try {
    await Promise.race([claimed, processing.then(() => assert.fail('Expected a claimed delivery'))]);
    assert.equal(await processNotificationPushBatch(db, { deliver }), 0);
    await db.$transaction(tx => tx.notification.update({ where: { id: interrupted.id }, data: { readAt: new Date() } }));
  } finally {
    releaseDelivery();
    await processing;
  }
  assert.equal(await db.notificationPushDelivery.count({ where: interruptedWhere }), 0);
  assert.equal(await db.notification.count({ where: { companyId } }), 2);
});
