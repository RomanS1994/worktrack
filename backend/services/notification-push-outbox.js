import { randomUUID } from 'node:crypto';

import { deliverNotificationPush } from './notifications.js';

const MAX_ATTEMPTS = 5;
const BATCH_SIZE = 8;
const LEASE_SECONDS = 60;
const POLL_INTERVAL_MS = 10_000;

async function claimDeliveries(client, leaseToken) {
  return client.$queryRaw`
    WITH due AS (
      SELECT "notificationId", "endpointHash"
      FROM notification_push_deliveries
      WHERE "availableAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      ORDER BY "availableAt", "notificationId", "endpointHash"
      LIMIT ${BATCH_SIZE}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE notification_push_deliveries AS job
    SET "leaseToken" = ${leaseToken}, "attempts" = job."attempts" + 1,
        "availableAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + (${LEASE_SECONDS} * INTERVAL '1 second')
    FROM due
    WHERE job."notificationId" = due."notificationId" AND job."endpointHash" = due."endpointHash"
    RETURNING job."notificationId", job."endpointHash", job."attempts"
  `;
}

export async function processNotificationPushBatch(client, {
  deliver = deliverNotificationPush,
  onError = () => console.warn('Web Push delivery reached its retry limit'),
} = {}) {
  const leaseToken = randomUUID();
  const deliveries = await claimDeliveries(client, leaseToken);
  const outcomes = await Promise.allSettled(deliveries.map(async job => {
    const where = {
      notificationId: job.notificationId,
      endpointHash: job.endpointHash,
      leaseToken,
    };
    let retry = job.attempts > MAX_ATTEMPTS;
    if (!retry) {
      try {
        const notification = await client.notification.findUnique({ where: { id: job.notificationId } });
        retry = notification ? await deliver(client, notification, job.endpointHash) === 'retry' : false;
      } catch {
        retry = true;
      }
    }

    if (retry && job.attempts < MAX_ATTEMPTS) {
      const delayMs = 5_000 * (2 ** (job.attempts - 1));
      await client.notificationPushDelivery.updateMany({
        where,
        data: { leaseToken: null, availableAt: new Date(Date.now() + delayMs) },
      });
    } else {
      const removed = await client.notificationPushDelivery.deleteMany({ where });
      if (retry && removed.count) onError();
    }
  }));
  const failure = outcomes.find(outcome => outcome.status === 'rejected');
  if (failure) throw failure.reason;
  return deliveries.length;
}

export function startNotificationPushWorker(client) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      for (let batch = 0; batch < 4; batch += 1) {
        const processed = await processNotificationPushBatch(client);
        if (processed < BATCH_SIZE) break;
      }
    } catch {
      console.warn('Web Push queue processing failed; pending jobs will retry');
    } finally {
      running = false;
    }
  }, POLL_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
