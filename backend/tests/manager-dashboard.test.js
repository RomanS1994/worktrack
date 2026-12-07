import assert from 'node:assert/strict';
import test from 'node:test';

import { getManagerDashboard } from '../services/manager-dashboard.js';

function context() {
  return {
    activeMembership: {
      id: 'manager-1',
      userId: 'manager-user-1',
      companyId: 'company-1',
      role: 'MANAGER',
      status: 'ACTIVE',
      hourlyRateCzk: '250.50',
    },
    activeCompany: { id: 'company-1', name: 'Acme' },
  };
}

function client() {
  const hourQueries = [];
  return {
    hourQueries,
    company: {
      findUnique: async () => ({ breakMinutes: 0, standardDailyHours: '8.00' }),
    },
    project: {
      count: async query => {
        assert.deepEqual(query.where, { companyId: 'company-1', isActive: true });
        return 3;
      },
    },
    weeklySubmission: {
      count: async query => {
        assert.equal(query.where.companyId, 'company-1');
        assert.equal(query.where.status, 'SUBMITTED');
        assert.deepEqual(query.where.employeeMembershipId, { not: 'manager-1' });
        return 1;
      },
    },
    workEntry: {
      findMany: async query => {
        hourQueries.push(query);
        assert.equal(query.where.companyId, 'company-1');
        assert.deepEqual(query.where.workDate, {
          gte: new Date('2026-08-01T00:00:00.000Z'),
          lt: new Date('2026-09-01T00:00:00.000Z'),
        });
        assert.deepEqual(query.where.OR[0].status.in, ['SUBMITTED', 'APPROVED']);
        assert.deepEqual(query.where.OR[1], {
          employeeMembershipId: 'manager-1', status: { in: ['DRAFT', 'SUBMITTED', 'APPROVED'] },
        });
        const date = new Date('2026-08-17T00:00:00.000Z');
        const worker = { hourlyRateCzk: '200', user: { deletedAt: null } };
        return [
          { id: 'e1', employeeMembershipId: 'employee-1', workDate: date, status: 'APPROVED', hours: '8.00', employeeMembership: worker },
          { id: 'e2', employeeMembershipId: 'archive', workDate: date, status: 'APPROVED', hours: '4.00', hourlyRateCzk: '220.01', employeeMembership: worker },
          { id: 'e3', employeeMembershipId: 'manager-1', workDate: date, status: 'DRAFT', hours: '2.50', employeeMembership: worker },
        ];
      },
    },
    companyMembership: {
      findMany: async query => {
        assert.equal(query.select.weeklySubmissions.where.weekStart.toISOString(), '2026-08-17T00:00:00.000Z');
        return [
          {
            id: 'employee-1',
            user: { firstName: 'Anna', lastName: 'Novak', email: 'anna@example.com' },
            weeklySubmissions: [{ status: 'APPROVED', submittedAt: new Date('2026-08-18T10:00:00.000Z'), rejectionReason: null }],
          },
          {
            id: 'employee-2',
            user: { firstName: 'Petr', lastName: 'Dvorak', email: 'petr@example.com' },
            weeklySubmissions: [],
          },
          {
            id: 'employee-3',
            user: { firstName: 'Eva', lastName: 'Mala', email: 'eva@example.com' },
            weeklySubmissions: [{ status: 'REJECTED', submittedAt: new Date('2026-08-18T11:00:00.000Z'), rejectionReason: 'Fix Friday' }],
          },
        ];
      },
    },
  };
}

test('manager dashboard is scoped to current week and categorizes employees', async () => {
  const testClient = client();
  const payload = await getManagerDashboard(testClient, context(), new Date('2026-08-19T12:00:00.000Z'));

  assert.equal(payload.week.weekStart, '2026-08-17');
  assert.equal(payload.week.weekEnd, '2026-08-23');
  assert.equal(payload.period.type, 'month');
  assert.equal(payload.period.start, '2026-08-01');
  assert.equal(payload.period.end, '2026-08-31');
  assert.equal(payload.summary.employeeCount, 3);
  assert.equal(payload.summary.activeProjectCount, 3);
  assert.equal(payload.summary.pendingSubmissions, 1);
  assert.equal(payload.summary.notSubmittedCount, 1);
  assert.equal(payload.summary.needsChangesCount, 1);
  assert.equal(payload.summary.confirmedSalaryCzk, '2480.04');
  assert.equal(payload.summary.pendingHours, '0.00');
  assert.equal(payload.self.pendingHours, '2.50');
  assert.equal(payload.self.salaryCzk, '626.25');
  assert.equal(testClient.hourQueries.length, 1);
  assert.equal(payload.team.notSubmitted[0].name, 'Petr Dvorak');
  assert.equal(payload.team.needsChanges[0].rejectionReason, 'Fix Friday');
});
