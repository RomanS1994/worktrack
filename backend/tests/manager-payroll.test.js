import test from 'node:test';
import assert from 'node:assert/strict';

import { getManagerPayroll } from '../services/manager-payroll.js';

function createManagerContext() {
  return {
    activeMembership: {
      id: 'manager-membership-1',
      userId: 'manager-1',
      companyId: 'company-1',
      role: 'MANAGER',
      status: 'ACTIVE',
      company: { id: 'company-1', name: 'Acme' },
    },
    activeCompany: { id: 'company-1', name: 'Acme' },
  };
}

function createClient({ onFindMany, memberships, advances = [], breakMinutes = 0 } = {}) {
  return {
    company: {
      async findUnique() {
        return { breakMinutes, standardDailyHours: 8 };
      },
    },
    salaryAdvance: {
      async groupBy(query) {
        assert.deepEqual(query.by, ['employeeMembershipId']);
        assert.deepEqual(query._sum, { amountCzk: true });
        const sums = new Map();
        for (const row of advances) {
          sums.set(row.employeeMembershipId, (sums.get(row.employeeMembershipId) || 0) + Number(row.amountCzk));
        }
        return [...sums].map(([employeeMembershipId, amountCzk]) => ({ employeeMembershipId, _sum: { amountCzk } }));
      },
    },
    companyMembership: {
      async findMany(query) {
        onFindMany?.(query);
        return memberships || [
          {
            id: 'membership-1',
            userId: 'employee-1',
            companyId: 'company-1',
            role: 'EMPLOYEE',
            status: 'ACTIVE',
            deletedAt: null,
            hourlyRateCzk: '200.00',
            user: {
              id: 'employee-1',
              firstName: 'Anna',
              lastName: 'Novak',
              email: 'anna@example.com',
              deletedAt: null,
            },
            workEntries: [
              { id: 'a1', employeeMembershipId: 'membership-1', workDate: new Date('2026-08-17T00:00:00.000Z'), status: 'APPROVED', hours: '8.00' },
              { id: 'a2', employeeMembershipId: 'membership-1', workDate: new Date('2026-08-18T00:00:00.000Z'), status: 'SUBMITTED', hours: '4.00' },
            ],
          },
          {
            id: 'membership-2',
            userId: 'employee-2',
            companyId: 'company-1',
            role: 'EMPLOYEE',
            status: 'INACTIVE',
            deletedAt: null,
            hourlyRateCzk: '300.00',
            user: {
              id: 'employee-2',
              firstName: 'Boris',
              lastName: 'Worker',
              email: 'boris@example.com',
              deletedAt: null,
            },
            workEntries: [{ id: 'b1', employeeMembershipId: 'membership-2', workDate: new Date('2026-08-17T00:00:00.000Z'), status: 'APPROVED', hours: '5.00' }],
          },
        ];
      },
    },
  };
}

test('manager payroll calculates a selected week and employee breakdown', async () => {
  let query = null;
  const client = createClient({ onFindMany: value => (query = value) });

  const payload = await getManagerPayroll(client, createManagerContext(), {
    period: 'week',
    anchor: '2026-08-18',
  });

  assert.deepEqual(payload.period, {
    type: 'week',
    anchor: '2026-08-18',
    start: '2026-08-17',
    end: '2026-08-23',
  });
  assert.equal(query.where.companyId, 'company-1');
  assert.equal(query.where.role, undefined);
  assert.equal(query.select.workEntries.where.workDate.gte.toISOString(), '2026-08-17T00:00:00.000Z');
  assert.equal(query.select.workEntries.where.workDate.lt.toISOString(), '2026-08-24T00:00:00.000Z');
  assert.deepEqual(query.select.workEntries.where.status.in, ['SUBMITTED', 'APPROVED']);
  assert.equal(query.select.employeeManagerTimesheetEntries.where.workDate.gte.toISOString(), '2026-08-17T00:00:00.000Z');
  assert.equal(query.select.employeeManagerTimesheetEntries.where.workDate.lt.toISOString(), '2026-08-24T00:00:00.000Z');

  assert.equal(payload.employees[0].name, 'Anna Novak');
  assert.equal(payload.employees[0].summary.totalHours, '12.00');
  assert.equal(payload.employees[0].summary.approvedHours, '8.00');
  assert.equal(payload.employees[0].summary.pendingHours, '4.00');
  assert.equal(payload.employees[0].summary.confirmedSalaryCzk, '1600.00');
  assert.equal(payload.employees[0].summary.predictedSalaryCzk, '800.00');
  assert.equal(payload.employees[0].summary.accruedSalaryCzk, '1600.00');
  assert.equal(payload.employees[0].summary.advancesCzk, '0.00');
  assert.equal(payload.employees[0].summary.netPayCzk, '1600.00');
  assert.equal(payload.employees[0].summary.laborMarginCzk, '-1600.00');
  assert.equal(payload.employees[1].name, 'Boris Worker');
  assert.equal(payload.summary.employeeCount, 2);
  assert.equal(payload.summary.employeesWithHours, 2);
  assert.equal(payload.summary.approvedHours, '13.00');
  assert.equal(payload.summary.pendingHours, '4.00');
  assert.equal(payload.summary.confirmedSalaryCzk, '3100.00');
  assert.equal(payload.summary.predictedSalaryCzk, '800.00');
});

test('manager payroll deducts lunch once per employee work day', async () => {
  const client = createClient({
    breakMinutes: 60,
    memberships: [
      {
        id: 'membership-1',
        userId: 'employee-1',
        companyId: 'company-1',
        role: 'EMPLOYEE',
        status: 'ACTIVE',
        deletedAt: null,
        hourlyRateCzk: '200.00',
        user: { firstName: 'Anna', lastName: 'Novak', email: 'anna@example.com', deletedAt: null },
        workEntries: [
          { id: 'a1', employeeMembershipId: 'membership-1', projectId: 'p1', workDate: new Date('2026-08-17T00:00:00.000Z'), status: 'APPROVED', hours: '5.00' },
          { id: 'a2', employeeMembershipId: 'membership-1', projectId: 'p2', workDate: new Date('2026-08-17T00:00:00.000Z'), status: 'APPROVED', hours: '4.00' },
        ],
      },
    ],
  });

  const payload = await getManagerPayroll(client, createManagerContext(), { period: 'week', anchor: '2026-08-17' });
  assert.equal(payload.employees[0].summary.totalHours, '8.00');
  assert.equal(payload.employees[0].summary.confirmedSalaryCzk, '1600.00');
});

test('manager payroll excludes draft hours that have not been submitted', async () => {
  let query = null;
  const client = createClient({
    onFindMany: value => (query = value),
    memberships: [
      {
        id: 'membership-1', userId: 'employee-1', companyId: 'company-1', role: 'EMPLOYEE', status: 'ACTIVE', deletedAt: null,
        hourlyRateCzk: '200.00', user: { firstName: 'Anna', email: 'anna@example.com', deletedAt: null }, workEntries: [],
      },
    ],
  });
  const payload = await getManagerPayroll(client, createManagerContext(), { period: 'week', anchor: '2026-08-17' });
  assert.deepEqual(query.select.workEntries.where.status.in, ['SUBMITTED', 'APPROVED']);
  assert.equal(payload.summary.pendingHours, '0.00');
});

test('manager payroll uses the rate snapshot stored on each work entry', async () => {
  const client = createClient({
    memberships: [{
      id: 'membership-1', userId: 'employee-1', companyId: 'company-1', role: 'EMPLOYEE', status: 'ACTIVE', deletedAt: null,
      hourlyRateCzk: '300.00', user: { firstName: 'Anna', email: 'anna@example.com', deletedAt: null },
      workEntries: [{ id: 'a1', employeeMembershipId: 'membership-1', workDate: new Date('2026-08-17T00:00:00.000Z'), status: 'APPROVED', hours: '8.00', hourlyRateCzk: '200.00' }],
    }],
  });
  const payload = await getManagerPayroll(client, createManagerContext(), { period: 'week', anchor: '2026-08-17' });
  assert.equal(payload.employees[0].summary.confirmedSalaryCzk, '1600.00');
});

test('manager payroll calculates labor margin from customer and pay rates', async () => {
  const client = createClient({
    memberships: [{
      id: 'membership-1', userId: 'employee-1', companyId: 'company-1', role: 'EMPLOYEE', status: 'ACTIVE', deletedAt: null,
      hourlyRateCzk: '220.00', customerRateCzk: '300.00', user: { firstName: 'Anna', email: 'anna@example.com', deletedAt: null },
      workEntries: [{ id: 'a1', employeeMembershipId: 'membership-1', workDate: new Date('2026-08-17T00:00:00.000Z'), status: 'APPROVED', hours: '51.00' }],
      employeeManagerTimesheetEntries: [{ id: 'm1', employeeMembershipId: 'membership-1', workDate: new Date('2026-08-17T00:00:00.000Z'), hours: '51.00', hourlyRateCzk: '220.00', customerRateCzk: '300.00' }],
    }],
  });
  const payload = await getManagerPayroll(client, createManagerContext(), { period: 'week', anchor: '2026-08-17' });
  assert.equal(payload.employees[0].summary.confirmedSalaryCzk, '11220.00');
  assert.equal(payload.employees[0].summary.laborMarginCzk, '4080.00');
  assert.equal(payload.employees[0].summary.confirmedLaborMarginCzk, '4080.00');
  assert.equal(payload.employees[0].effectiveRateCzk, '220.00');
  assert.equal(payload.employees[0].effectiveCustomerRateCzk, '300.00');
  assert.equal(payload.summary.laborMarginCzk, '4080.00');
});

test('manager payroll calculates labor margin from manager timesheet hours instead of employee work entries', async () => {
  const client = createClient({
    memberships: [{
      id: 'membership-1', userId: 'employee-1', companyId: 'company-1', role: 'EMPLOYEE', status: 'ACTIVE', deletedAt: null,
      hourlyRateCzk: '250.00', customerRateCzk: '300.00', user: { firstName: 'Anna', email: 'anna@example.com', deletedAt: null },
      workEntries: [{ id: 'a1', employeeMembershipId: 'membership-1', workDate: new Date('2026-09-17T00:00:00.000Z'), status: 'APPROVED', hours: '100.00' }],
      employeeManagerTimesheetEntries: [{ id: 'm1', employeeMembershipId: 'membership-1', workDate: new Date('2026-09-17T00:00:00.000Z'), hours: '10.00', hourlyRateCzk: '250.00', customerRateCzk: '300.00' }],
    }],
  });
  const payload = await getManagerPayroll(client, createManagerContext(), { period: 'month', anchor: '2026-09-17' });
  assert.equal(payload.employees[0].summary.confirmedSalaryCzk, '25000.00');
  assert.equal(payload.employees[0].summary.laborMarginCzk, '-22000.00');
});

test('manager payroll does not deduct lunch again from manager timesheet labor margin', async () => {
  const client = createClient({
    breakMinutes: 60,
    memberships: [{
      id: 'membership-1', userId: 'employee-1', companyId: 'company-1', role: 'EMPLOYEE', status: 'ACTIVE', deletedAt: null,
      hourlyRateCzk: '250.00', customerRateCzk: '300.00', user: { firstName: 'Anna', email: 'anna@example.com', deletedAt: null },
      workEntries: [],
      employeeManagerTimesheetEntries: [{ id: 'm1', employeeMembershipId: 'membership-1', workDate: new Date('2026-09-17T00:00:00.000Z'), hours: '10.00', breakMinutes: 60, hourlyRateCzk: '250.00', customerRateCzk: '300.00' }],
    }],
  });
  const payload = await getManagerPayroll(client, createManagerContext(), { period: 'month', anchor: '2026-09-17' });
  assert.equal(payload.employees[0].summary.laborMarginCzk, '3000.00');
});

test('manager payroll separates employee approved net hours from manager net hours', async () => {
  const client = createClient({
    breakMinutes: 60,
    memberships: [{
      id: 'membership-1', userId: 'employee-1', companyId: 'company-1', role: 'EMPLOYEE', status: 'ACTIVE', deletedAt: null,
      hourlyRateCzk: '250.00', customerRateCzk: '300.00', user: { firstName: 'Dima', lastName: 'Vasenkov', email: 'dima@example.com', deletedAt: null },
      workEntries: [{ id: 'a1', employeeMembershipId: 'membership-1', workDate: new Date('2026-09-14T00:00:00.000Z'), status: 'APPROVED', hours: '57.00' }],
      employeeManagerTimesheetEntries: [
        { id: 'm1', employeeMembershipId: 'membership-1', workDate: new Date('2026-09-14T00:00:00.000Z'), hours: '18.00', breakMinutes: 60, hourlyRateCzk: '250.00', customerRateCzk: '300.00' },
        { id: 'm2', employeeMembershipId: 'membership-1', workDate: new Date('2026-09-15T00:00:00.000Z'), hours: '18.00', breakMinutes: 60, hourlyRateCzk: '250.00', customerRateCzk: '300.00' },
        { id: 'm3', employeeMembershipId: 'membership-1', workDate: new Date('2026-09-16T00:00:00.000Z'), hours: '18.00', breakMinutes: 60, hourlyRateCzk: '250.00', customerRateCzk: '300.00' },
      ],
    }],
  });
  const payload = await getManagerPayroll(client, createManagerContext(), { period: 'week', anchor: '2026-09-14' });
  assert.equal(payload.employees[0].summary.approvedHours, '56.00');
  assert.equal(payload.employees[0].summary.confirmedSalaryCzk, '14000.00');
  assert.equal(payload.employees[0].summary.laborMarginCzk, '2200.00');
  assert.equal(payload.employees[0].summary.netPayCzk, '14000.00');
});

test('manager payroll keeps historical customer rate snapshots after membership rate changes', async () => {
  const client = createClient({
    memberships: [{
      id: 'membership-1', userId: 'employee-1', companyId: 'company-1', role: 'EMPLOYEE', status: 'ACTIVE', deletedAt: null,
      hourlyRateCzk: '260.00', customerRateCzk: '360.00', user: { firstName: 'Anna', email: 'anna@example.com', deletedAt: null },
      workEntries: [{ id: 'a1', employeeMembershipId: 'membership-1', workDate: new Date('2026-08-17T00:00:00.000Z'), status: 'APPROVED', hours: '10.00', hourlyRateCzk: '220.00', customerRateCzk: '300.00' }],
      employeeManagerTimesheetEntries: [{ id: 'm1', employeeMembershipId: 'membership-1', workDate: new Date('2026-08-17T00:00:00.000Z'), hours: '10.00', hourlyRateCzk: '220.00', customerRateCzk: '300.00' }],
    }],
  });
  const payload = await getManagerPayroll(client, createManagerContext(), { period: 'week', anchor: '2026-08-17' });
  assert.equal(payload.employees[0].summary.confirmedSalaryCzk, '2200.00');
  assert.equal(payload.employees[0].summary.laborMarginCzk, '800.00');
  assert.equal(payload.employees[0].effectiveRateCzk, '220.00');
  assert.equal(payload.employees[0].effectiveCustomerRateCzk, '300.00');
});

test('manager payroll repairs legacy fallback customer snapshots for margin only', async () => {
  const client = createClient({
    memberships: [{
      id: 'membership-1', userId: 'employee-1', companyId: 'company-1', role: 'EMPLOYEE', status: 'ACTIVE', deletedAt: null,
      hourlyRateCzk: '250.00', customerRateCzk: '300.00', user: { firstName: 'Anna', email: 'anna@example.com', deletedAt: null },
      workEntries: [{
        id: 'a1',
        employeeMembershipId: 'membership-1',
        workDate: new Date('2026-09-18T00:00:00.000Z'),
        createdAt: new Date('2026-09-18T12:00:00.000Z'),
        status: 'APPROVED',
        hours: '10.00',
        hourlyRateCzk: '250.00',
        customerRateCzk: '250.00',
      }],
      employeeManagerTimesheetEntries: [{
        id: 'm1',
        employeeMembershipId: 'membership-1',
        workDate: new Date('2026-09-18T00:00:00.000Z'),
        createdAt: new Date('2026-09-18T12:00:00.000Z'),
        hours: '10.00',
        hourlyRateCzk: '250.00',
        customerRateCzk: '250.00',
      }],
    }],
  });
  const payload = await getManagerPayroll(client, createManagerContext(), { period: 'month', anchor: '2026-09-18' });
  assert.equal(payload.employees[0].summary.confirmedSalaryCzk, '2500.00');
  assert.equal(payload.employees[0].summary.laborMarginCzk, '500.00');
  assert.equal(payload.employees[0].effectiveRateCzk, '250.00');
  assert.equal(payload.employees[0].effectiveCustomerRateCzk, '300.00');
});

test('manager payroll separates approved and submitted labor margin', async () => {
  const client = createClient({
    memberships: [{
      id: 'membership-1', userId: 'employee-1', companyId: 'company-1', role: 'EMPLOYEE', status: 'ACTIVE', deletedAt: null,
      hourlyRateCzk: '200.00', customerRateCzk: '250.00', user: { firstName: 'Anna', email: 'anna@example.com', deletedAt: null },
      workEntries: [
        { id: 'a1', employeeMembershipId: 'membership-1', workDate: new Date('2026-08-17T00:00:00.000Z'), status: 'APPROVED', hours: '4.00' },
        { id: 'a2', employeeMembershipId: 'membership-1', workDate: new Date('2026-08-18T00:00:00.000Z'), status: 'SUBMITTED', hours: '6.00' },
      ],
      employeeManagerTimesheetEntries: [
        { id: 'm1', employeeMembershipId: 'membership-1', workDate: new Date('2026-08-17T00:00:00.000Z'), hours: '4.00', hourlyRateCzk: '200.00', customerRateCzk: '250.00' },
        { id: 'm2', employeeMembershipId: 'membership-1', workDate: new Date('2026-08-18T00:00:00.000Z'), hours: '6.00', hourlyRateCzk: '200.00', customerRateCzk: '250.00' },
      ],
    }],
  });
  const payload = await getManagerPayroll(client, createManagerContext(), { period: 'week', anchor: '2026-08-17' });
  assert.equal(payload.employees[0].summary.confirmedLaborMarginCzk, '1700.00');
  assert.equal(payload.employees[0].summary.predictedLaborMarginCzk, '0.00');
  assert.equal(payload.employees[0].summary.laborMarginCzk, '1700.00');
});

test('manager payroll keeps approved-only earnings payable', async () => {
  const client = createClient({
    memberships: [{
      id: 'membership-1', userId: 'employee-1', companyId: 'company-1', role: 'EMPLOYEE', status: 'ACTIVE', deletedAt: null,
      hourlyRateCzk: '200.00', user: { firstName: 'Anna', email: 'anna@example.com', deletedAt: null },
      workEntries: [{ id: 'a1', employeeMembershipId: 'membership-1', workDate: new Date('2026-08-17T00:00:00.000Z'), status: 'APPROVED', hours: '8.00' }],
    }],
  });
  const payload = await getManagerPayroll(client, createManagerContext(), { period: 'week', anchor: '2026-08-17' });
  assert.equal(payload.summary.confirmedSalaryCzk, '1600.00');
  assert.equal(payload.summary.netPayCzk, '1600.00');
});

test('manager payroll excludes inactive employees with no hours in the selected period', async () => {
  const client = createClient({
    memberships: [{
      id: 'membership-1', userId: 'employee-1', companyId: 'company-1', role: 'EMPLOYEE', status: 'INACTIVE', deletedAt: null,
      hourlyRateCzk: '200.00', user: { firstName: 'Anna', email: 'anna@example.com', deletedAt: null }, workEntries: [],
    }],
  });
  const payload = await getManagerPayroll(client, createManagerContext(), { period: 'week', anchor: '2026-08-17' });
  assert.equal(payload.employees.length, 0);
});

test('manager payroll includes advances in the selected period', async () => {
  const client = createClient({
    advances: [
      { employeeMembershipId: 'membership-1', amountCzk: '125.01' },
      { employeeMembershipId: 'membership-1', amountCzk: '374.99' },
    ],
    memberships: [{
      id: 'membership-1', userId: 'employee-1', companyId: 'company-1', role: 'EMPLOYEE', status: 'ACTIVE', deletedAt: null,
      hourlyRateCzk: '200.00', user: { firstName: 'Anna', email: 'anna@example.com', deletedAt: null },
      workEntries: [{ id: 'a1', employeeMembershipId: 'membership-1', workDate: new Date('2026-08-17T00:00:00.000Z'), status: 'APPROVED', hours: '8.00' }],
    }],
  });
  const payload = await getManagerPayroll(client, createManagerContext(), { period: 'week', anchor: '2026-08-17' });
  assert.equal(payload.employees[0].summary.advancesCzk, '500.00');
  assert.equal(payload.employees[0].summary.netPayCzk, '1100.00');
  assert.equal(payload.summary.advancesCzk, '500.00');
});

test('manager payroll resolves a complete calendar month', async () => {
  const client = createClient({ memberships: [] });
  const payload = await getManagerPayroll(client, createManagerContext(), { period: 'month', anchor: '2026-08-18' });
  assert.deepEqual(payload.period, { type: 'month', anchor: '2026-08-18', start: '2026-08-01', end: '2026-08-31' });
});

test('manager payroll rejects an unsupported period', async () => {
  const client = createClient();
  await assert.rejects(() => getManagerPayroll(client, createManagerContext(), { period: 'quarter' }), /Invalid payroll period/);
});


test('payroll calculates Dima salary from approved hours and revenue only from manager table', async () => {
  const employee = {
    id: 'membership-1', status: 'ACTIVE', hourlyRateCzk: '250', customerRateCzk: '300', user: { name: 'Dima' },
    workEntries: [
      { id: 'approved', workDate: new Date('2026-10-01'), hours: '260', status: 'APPROVED' },
      { id: 'pending', workDate: new Date('2026-10-02'), hours: '12.5', status: 'SUBMITTED' },
    ],
    employeeManagerTimesheetEntries: [{ id: 'manager', workDate: new Date('2026-10-01'), hours: '272.5' }],
  };
  const payload = await getManagerPayroll(createClient({ memberships: [employee], advances: [{ employeeMembershipId: 'membership-1', amountCzk: '5000' }] }), createManagerContext(), { period: 'month', anchor: '2026-10-01' });
  assert.equal(payload.summary.revenueCzk, '81750.00');
  assert.equal(payload.summary.accruedSalaryCzk, '65000.00');
  assert.equal(payload.summary.netPayCzk, '60000.00');
  assert.equal(payload.summary.laborMarginCzk, '16750.00');
  assert.equal(payload.summary.managerHours, '272.50');
  assert.equal(payload.summary.approvedHours, '260.00');
  assert.equal(payload.summary.marginIsPreliminary, true);
  employee.employeeManagerTimesheetEntries = [];
  const noTable = await getManagerPayroll(createClient({ memberships: [employee] }), createManagerContext(), { period: 'month', anchor: '2026-10-01' });
  assert.equal(noTable.summary.revenueCzk, '0.00');
  assert.equal(noTable.summary.laborMarginCzk, '-65000.00');
});
