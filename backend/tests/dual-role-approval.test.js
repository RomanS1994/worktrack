import assert from 'node:assert/strict';
import test from 'node:test';

import {
  listManagerSubmissions,
  reviewWeeklySubmission,
  updateSubmittedWorkEntryByManager,
} from '../services/manager-workflow.js';
import { upsertManagerTimesheetCell } from '../services/manager-timesheet.js';
import { notifyManagersAboutSubmission } from '../services/notifications.js';

function managerContext() {
  return {
    user: { id: 'manager-user-1', name: 'Roman' },
    activeMembership: {
      id: 'manager-membership-1',
      userId: 'manager-user-1',
      companyId: 'company-1',
      role: 'MANAGER',
      status: 'ACTIVE',
    },
  };
}

function submission(id, employeeMembershipId, userId) {
  return {
    id,
    companyId: 'company-1',
    employeeMembershipId,
    reviewedByMembershipId: null,
    weekStart: new Date('2026-09-01T00:00:00.000Z'),
    weekEnd: new Date('2026-09-06T00:00:00.000Z'),
    status: 'SUBMITTED',
    submittedAt: new Date('2026-09-06T12:00:00.000Z'),
    reviewedAt: null,
    rejectionReason: null,
    createdAt: new Date('2026-09-06T12:00:00.000Z'),
    updatedAt: new Date('2026-09-06T12:00:00.000Z'),
    employeeMembership: {
      id: employeeMembershipId,
      userId,
      companyId: 'company-1',
      role: 'MANAGER',
      status: 'ACTIVE',
      hourlyRateCzk: '250.00',
      user: { id: userId, name: userId, email: `${userId}@example.com` },
    },
    workEntries: [],
  };
}

test('manager approval list excludes the manager own employee submission', async () => {
  let query;
  const client = {
    weeklySubmission: {
      findMany: async args => {
        query = args;
        return [
          submission('own-submission', 'manager-membership-1', 'manager-user-1'),
          submission('other-submission', 'manager-membership-2', 'manager-user-2'),
        ];
      },
    },
  };

  const result = await listManagerSubmissions(client, managerContext(), { status: 'SUBMITTED' });

  assert.equal(query.where.companyId, 'company-1');
  assert.equal(query.where.status, 'SUBMITTED');
  assert.equal(result.submissions.length, 1);
  assert.equal(result.submissions[0].id, 'other-submission');
});

test('compact approval list returns daily net totals without exposing shift details', async () => {
  const firstDay = new Date('2026-09-01T00:00:00.000Z');
  const secondDay = new Date('2026-09-02T00:00:00.000Z');
  const client = {
    weeklySubmission: {
      async findMany(query) {
        assert.equal(query.where.companyId, 'company-1');
        assert.deepEqual(query.where.employeeMembershipId, { not: 'manager-membership-1' });
        assert.equal(query.where.employeeMembership.is.deletedAt, null);
        assert.equal(query.select.workEntries.where.companyId, 'company-1');
        assert.deepEqual(Object.keys(query.select.workEntries.select), ['workDate', 'hours', 'grossHours', 'breakMinutes']);
        return [{
          ...submission('other-submission', 'manager-membership-2', 'worker'),
          workEntries: [
            { workDate: firstDay, hours: '3.50', grossHours: '4.00', breakMinutes: 30 },
            { workDate: firstDay, hours: '4.00', grossHours: null, breakMinutes: 0 },
            { workDate: secondDay, hours: '2.00', grossHours: null, breakMinutes: null },
          ],
        }];
      },
    },
    company: { findUnique: async () => ({ breakMinutes: 60 }) },
  };
  const result = await listManagerSubmissions(client, managerContext(), { status: 'SUBMITTED', compact: true });

  assert.deepEqual(result.submissions, [{
    id: 'other-submission',
    employeeMembershipId: 'manager-membership-2',
    employee: { name: 'worker' },
    weekStart: '2026-09-01',
    weekEnd: '2026-09-06',
    status: 'SUBMITTED',
    summary: { totalHours: '8.50' },
  }]);
});

test('manager cannot approve their own submitted week', async () => {
  let workEntriesUpdated = false;
  let submissionUpdated = false;
  const client = {
    weeklySubmission: {
      findFirst: async () => ({
        id: 'submission-1',
        companyId: 'company-1',
        employeeMembershipId: 'manager-membership-1',
        status: 'SUBMITTED',
        employeeMembership: { userId: 'manager-user-1', user: { id: 'manager-user-1' } },
        workEntries: [],
      }),
      update: async () => {
        submissionUpdated = true;
      },
    },
    workEntry: {
      updateMany: async () => {
        workEntriesUpdated = true;
      },
    },
  };

  await assert.rejects(
    reviewWeeklySubmission(client, managerContext(), 'submission-1', 'approve'),
    /cannot review their own submission/i,
  );
  assert.equal(workEntriesUpdated, false);
  assert.equal(submissionUpdated, false);
});

test('manager cannot edit their own submitted entry through approval tools', async () => {
  let updated = false;
  const client = {
    workEntry: {
      findUnique: async () => ({
        id: 'entry-1',
        companyId: 'company-1',
        employeeMembershipId: 'manager-membership-1',
        status: 'SUBMITTED',
        weeklySubmission: { id: 'submission-1', status: 'SUBMITTED' },
        employeeMembership: { userId: 'manager-user-1' },
      }),
      update: async () => {
        updated = true;
      },
    },
  };

  await assert.rejects(
    updateSubmittedWorkEntryByManager(client, managerContext(), 'entry-1', { hours: '8.00' }),
    /cannot review their own submission/i,
  );
  assert.equal(updated, false);
});

test('manager can write the control timesheet for their own employee row', async () => {
  let createdData = null;
  const client = {
    companyMembership: {
      findFirst: async () => ({ id: 'manager-membership-1' }),
    },
    managerTimesheetEntry: {
      findUnique: async () => null,
      create: async ({ data }) => {
        createdData = data;
        return {
          ...data,
          hours: 8,
        };
      },
    },
  };

  const result = await upsertManagerTimesheetCell(
    client,
    managerContext(),
    'manager-membership-1',
    {
      date: '2026-09-03',
      hours: '8',
    },
  );

  assert.equal(createdData.employeeMembershipId, 'manager-membership-1');
  assert.equal(createdData.managerMembershipId, 'manager-membership-1');
  assert.equal(result.entry.hours, 8);
});

test('manager submitter is excluded from manager submission notifications', async () => {
  let managerQuery;
  const createdRecipients = [];
  const client = {
    companyMembership: {
      findMany: async args => {
        managerQuery = args;
        return [{ id: 'manager-membership-2' }];
      },
      findUnique: async () => null,
    },
    notification: {
      create: async ({ data }) => {
        createdRecipients.push(data.recipientMembershipId);
        return { ...data, createdAt: new Date(), readAt: null };
      },
    },
  };

  await notifyManagersAboutSubmission(client, managerContext(), {
    weekStart: '2026-09-01',
    weekEnd: '2026-09-06',
    employee: { name: 'Roman' },
  });

  assert.deepEqual(managerQuery.where.id, { not: 'manager-membership-1' });
  assert.deepEqual(createdRecipients, ['manager-membership-2']);
});
