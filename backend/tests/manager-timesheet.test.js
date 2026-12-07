import assert from 'node:assert/strict';
import test from 'node:test';

import { getApprovalTimesheetDays, getManagerTimesheet, upsertManagerTimesheetCell } from '../services/manager-timesheet.js';

function context() {
  return {
    activeMembership: {
      id: 'manager-1',
      companyId: 'company-1',
      role: 'MANAGER',
      status: 'ACTIVE',
    },
  };
}

function employee(overrides = {}) {
  return {
    id: 'employee-1',
    companyId: 'company-1',
    role: 'EMPLOYEE',
    status: 'ACTIVE',
    deletedAt: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    user: { name: 'Dima Worker', email: 'dima@example.com', deletedAt: null },
    ...overrides,
  };
}

function readClient({ workEntries = [], managerEntries = [], breakMinutes = 0, employees = [employee()] } = {}) {
  return {
    companyMembership: {
      findMany: async ({ where } = {}) => employees.filter(item => {
        if (where?.companyId && item.companyId !== where.companyId) return false;
        if (where?.role && item.role !== where.role) return false;
        if (where?.status && item.status !== where.status) return false;
        if (where?.deletedAt === null && item.deletedAt != null) return false;
        if (where?.user?.is?.deletedAt === null && item.user?.deletedAt != null) return false;
        return true;
      }),
    },
    workEntry: {
      findMany: async ({ where } = {}) => workEntries.filter(item => {
        if (where?.companyId && item.companyId && item.companyId !== where.companyId) return false;
        if (where?.status?.in && !where.status.in.includes(item.status)) return false;
        if (where?.workDate?.gte && item.workDate < where.workDate.gte) return false;
        if (where?.workDate?.lt && item.workDate >= where.workDate.lt) return false;
        return true;
      }),
    },
    project: {
      findMany: async () => [
        { id: 'project-a', name: 'Praha 5' },
        { id: 'project-b', name: 'Brno' },
      ],
    },
    managerTimesheetEntry: { findMany: async () => managerEntries },
    company: { findUnique: async () => ({ breakMinutes }) },
  };
}

function workEntry(overrides = {}) {
  return {
    id: 'work-1',
    companyId: 'company-1',
    employeeMembershipId: 'employee-1',
    weeklySubmissionId: 'submission-1',
    workDate: new Date('2026-08-10T00:00:00.000Z'),
    hours: '8.00',
    grossHours: null,
    breakMinutes: 0,
    projectId: 'project-a',
    project: { name: 'Praha 5' },
    status: 'SUBMITTED',
    ...overrides,
  };
}

function managerEntry(overrides = {}) {
  return {
    id: 'manager-entry-1',
    employeeMembershipId: 'employee-1',
    workDate: new Date('2026-08-10T00:00:00.000Z'),
    hours: '8.00',
    breakMinutes: 0,
    projectId: 'project-a',
    note: null,
    ...overrides,
  };
}

function dayFor(payload, date = '2026-08-10') {
  return payload.rows[0]?.days.find(day => day.date === date);
}

test('approval comparison matches compact monthly results across a month boundary', async () => {
  const firstDay = new Date('2026-08-31T00:00:00.000Z');
  const secondDay = new Date('2026-09-01T00:00:00.000Z');
  const lastDay = new Date('2026-09-02T00:00:00.000Z');
  const managerEntries = [
    managerEntry({ workDate: firstDay, breakMinutes: 0 }),
    managerEntry({ workDate: lastDay, hours: 0 }),
  ];
  const client = readClient({
    breakMinutes: 30,
    workEntries: [
      workEntry({ workDate: firstDay, breakMinutes: null, hours: 6 }),
      workEntry({ id: 'legacy', workDate: firstDay, weeklySubmissionId: null, hours: 9, status: 'APPROVED' }),
      workEntry({ id: 'another-project', workDate: firstDay, projectId: 'project-b', hours: 1 }),
      workEntry({ id: 'second-day', workDate: secondDay }),
    ],
    managerEntries,
  });
  const months = await Promise.all(['2026-08', '2026-09'].map(month =>
    getManagerTimesheet(client, context(), { month, compact: true })
  ));
  const expected = months.flatMap(month => month.rows[0].days);
  client.companyMembership.findFirst = async ({ where }) => {
    assert.equal(where.id, 'employee-1');
    assert.equal(where.companyId, 'company-1');
    assert.equal(where.status, 'ACTIVE');
    return { id: where.id };
  };
  const scopedRead = read => async args => {
    assert.equal(args.where.employeeMembershipId, 'employee-1');
    assert.equal(args.where.companyId, 'company-1');
    assert.deepEqual(args.where.workDate, { gte: firstDay, lt: new Date('2026-09-03T00:00:00.000Z') });
    return read(args);
  };
  client.workEntry.findMany = scopedRead(client.workEntry.findMany);

  const days = await getApprovalTimesheetDays(client, context(), {
    employeeMembershipId: 'employee-1', weekStart: '2026-08-31', weekEnd: '2026-09-02',
  }, { breakMinutes: 30, managerEntries });

  assert.deepEqual(days, expected);
  assert.deepEqual(days.map(day => day.status), ['MISMATCH', 'MISSING_MANAGER', 'MISSING_EMPLOYEE']);
  assert.deepEqual(days[0].reasons, ['hours', 'break', 'project']);
  assert.equal(days[2].managerHours, 0);
});

test('manager timesheet preserves submitted net hours instead of deducting lunch again', async () => {
  const payload = await getManagerTimesheet(
    readClient({
      workEntries: [workEntry({ hours: '8.00', grossHours: '8.50', breakMinutes: 30 })],
      managerEntries: [managerEntry({ hours: '8.00', breakMinutes: 30 })],
    }),
    context(),
    { month: '2026-08' }
  );

  const day = dayFor(payload);
  assert.equal(day.employeeHours, 8);
  assert.equal(day.employeeNetHours, 8);
  assert.equal(day.managerHours, 8);
  assert.equal(day.managerNetHours, 8);
  assert.equal(day.netDifference, 0);
  assert.equal(day.status, 'MATCH');
  assert.deepEqual(day.reasons, []);
  assert.deepEqual(day.employeeEntries, [{
    id: 'work-1',
    hours: 8,
    breakMinutes: 30,
    projectId: 'project-a',
    projectName: 'Praha 5',
    status: 'SUBMITTED',
  }]);
  assert.equal(payload.rows[0].managerTotal, 8);
  assert.equal(payload.rows[0].managerNetTotal, 8);
  assert.equal(payload.summary.matched, 1);
  assert.equal(payload.summary.problems, 0);
});

test('manager can correct their own employee entries', async () => {
  const self = employee({ id: 'manager-1', role: 'MANAGER', user: { name: 'Manager' } });
  const payload = await getManagerTimesheet(readClient({ employees: [self] }), context(), { month: '2026-08' });

  assert.equal(payload.rows[0].employeeId, 'manager-1');
  assert.equal(payload.rows[0].canEdit, true);
  assert.equal(payload.rows[0].canCorrectEmployee, true);
});

test('manager timesheet does not add a quarter hour when a submitted entry has a 15 minute break snapshot', async () => {
  const payload = await getManagerTimesheet(
    readClient({
      workEntries: [workEntry({ hours: '10.25', grossHours: '10.50', breakMinutes: 15 })],
      managerEntries: [managerEntry({ hours: '10.25', breakMinutes: 15 })],
    }),
    context(),
    { month: '2026-08' }
  );

  const day = dayFor(payload);
  assert.equal(day.employeeHours, 10.25);
  assert.equal(day.managerHours, 10.25);
  assert.equal(day.managerNetHours, 10.25);
  assert.equal(day.netDifference, 0);
  assert.equal(day.status, 'MATCH');
});

test('manager timesheet ignores draft entries when comparing submitted worker hours', async () => {
  const payload = await getManagerTimesheet(
    readClient({
      workEntries: [
        workEntry({ id: 'submitted-entry', hours: '10.50', grossHours: '11.00', breakMinutes: 30, status: 'SUBMITTED' }),
        workEntry({ id: 'draft-entry', projectId: 'project-b', project: { name: 'Brno' }, hours: '0.24', grossHours: '0.24', breakMinutes: 0, status: 'DRAFT' }),
      ],
      managerEntries: [managerEntry({ hours: '10.50', breakMinutes: 30 })],
    }),
    context(),
    { month: '2026-08' }
  );

  const day = dayFor(payload);
  assert.equal(day.employeeHours, 10.5);
  assert.equal(day.managerNetHours, 10.5);
  assert.equal(day.status, 'MATCH');
  assert.deepEqual(day.reasons, []);
});

test('manager timesheet prefers weekly submitted entries over orphan approved imports for the same day', async () => {
  const payload = await getManagerTimesheet(
    readClient({
      workEntries: [
        workEntry({ id: 'live-submitted-entry', weeklySubmissionId: 'submission-1', hours: '10.50', grossHours: '11.00', breakMinutes: 30, status: 'SUBMITTED' }),
        workEntry({ id: 'orphan-import-entry', weeklySubmissionId: null, projectId: 'project-b', project: { name: 'Brno' }, hours: '0.24', grossHours: '0.24', breakMinutes: 0, status: 'APPROVED' }),
      ],
      managerEntries: [managerEntry({ hours: '10.50', breakMinutes: 30 })],
    }),
    context(),
    { month: '2026-08' }
  );

  const day = dayFor(payload);
  assert.equal(day.employeeHours, 10.5);
  assert.equal(day.managerNetHours, 10.5);
  assert.equal(day.status, 'MATCH');
  assert.deepEqual(day.employeeProjects, ['Praha 5']);
});

test('manager timesheet pinpoints a half-hour mismatch', async () => {
  const payload = await getManagerTimesheet(
    readClient({ workEntries: [workEntry()], managerEntries: [managerEntry({ hours: '7.50' })] }),
    context(),
    { month: '2026-08' }
  );

  const day = dayFor(payload);
  assert.equal(day.status, 'MISMATCH');
  assert.deepEqual(day.reasons, ['hours']);
  assert.equal(day.difference, -0.5);
  assert.equal(day.netDifference, -0.5);
  assert.equal(payload.rows[0].problems, 1);
});

test('manager timesheet reports lunch and project differences separately', async () => {
  const payload = await getManagerTimesheet(
    readClient({
      workEntries: [workEntry({ hours: '8.00', grossHours: '8.50', breakMinutes: 30 })],
      managerEntries: [managerEntry({ hours: '8.00', breakMinutes: 60, projectId: 'project-b' })],
    }),
    context(),
    { month: '2026-08' }
  );

  const day = dayFor(payload);
  assert.equal(day.employeeHours, 8);
  assert.equal(day.managerHours, 8);
  assert.equal(day.managerNetHours, 8);
  assert.equal(day.status, 'MISMATCH');
  assert.deepEqual(day.reasons, ['break', 'project']);
  assert.deepEqual(day.employeeProjects, ['Praha 5']);
});

test('manager timesheet does not reduce manager hours by the company default lunch break', async () => {
  const payload = await getManagerTimesheet(
    readClient({
      breakMinutes: 30,
      workEntries: [workEntry({ hours: '11.00', grossHours: '11.50', breakMinutes: 30 })],
      managerEntries: [managerEntry({ hours: '11.00', breakMinutes: null })],
    }),
    context(),
    { month: '2026-08' }
  );

  const day = dayFor(payload);
  assert.equal(day.managerHours, 11);
  assert.equal(day.managerNetHours, 11);
  assert.equal(day.netDifference, 0);
  assert.equal(day.status, 'MATCH');
  assert.equal(payload.rows[0].managerTotal, 11);
  assert.equal(payload.rows[0].managerNetTotal, 11);
});

test('manager timesheet distinguishes which side is missing', async () => {
  const missingManager = await getManagerTimesheet(readClient({ workEntries: [workEntry()] }), context(), { month: '2026-08' });
  assert.equal(dayFor(missingManager).status, 'MISSING_MANAGER');

  const missingEmployee = await getManagerTimesheet(readClient({ managerEntries: [managerEntry()] }), context(), { month: '2026-08' });
  assert.equal(dayFor(missingEmployee).status, 'MISSING_EMPLOYEE');
});

test('manager timesheet pads every month to complete Monday-Sunday calendar weeks', async () => {
  const payload = await getManagerTimesheet(readClient(), context(), { month: '2026-08' });
  const days = payload.rows[0].days;

  assert.equal(days.length % 7, 0);
  assert.equal(days[0].date, '2026-07-27');
  assert.equal(new Date(`${days[0].date}T00:00:00.000Z`).getUTCDay(), 1);
  assert.equal(days.at(-1).date, '2026-09-06');
  assert.equal(new Date(`${days.at(-1).date}T00:00:00.000Z`).getUTCDay(), 0);

  const july31 = dayFor(payload, '2026-07-31');
  const september1 = dayFor(payload, '2026-09-01');
  assert.equal(july31.isCurrentMonth, false);
  assert.equal(july31.status, 'OUTSIDE_MONTH');
  assert.equal(july31.managerHours, null);
  assert.equal(september1.isCurrentMonth, false);
  assert.equal(september1.status, 'OUTSIDE_MONTH');

  const august10 = dayFor(payload, '2026-08-10');
  assert.equal(august10.isCurrentMonth, true);
});

test('manager timesheet summary and totals ignore adjacent-month calendar cells', async () => {
  const payload = await getManagerTimesheet(
    readClient({
      workEntries: [workEntry()],
      managerEntries: [managerEntry()],
    }),
    context(),
    { month: '2026-08' }
  );

  assert.equal(payload.rows[0].employeeTotal, 8);
  assert.equal(payload.rows[0].managerTotal, 8);
  assert.equal(payload.summary.matched, 1);
  assert.equal(payload.summary.mismatches, 0);
  assert.equal(payload.summary.missing, 0);
});

test('manager timesheet compact mode sends calendar once and omits empty row cells', async () => {
  const payload = await getManagerTimesheet(
    readClient({
      workEntries: [workEntry()],
      managerEntries: [managerEntry()],
    }),
    context(),
    { month: '2026-08', compact: true }
  );

  assert.equal(payload.compact, true);
  assert.equal(payload.days.length, 42);
  assert.equal(payload.days[0].date, '2026-07-27');
  assert.equal(payload.rows[0].days.length, 1);
  assert.equal(payload.rows[0].days[0].date, '2026-08-10');
  assert.equal(payload.rows[0].days[0].status, 'MATCH');
});

test('manager timesheet hides an inactive employee even when the selected month has data', async () => {
  const payload = await getManagerTimesheet(
    readClient({ employees: [employee({ status: 'INACTIVE' })], workEntries: [workEntry()], managerEntries: [managerEntry()] }),
    context(),
    { month: '2026-08' }
  );
  assert.equal(payload.rows.length, 0);
  assert.equal(payload.summary.employees, 0);
});

test('manager timesheet hides a soft-deleted employee even when the selected month has data', async () => {
  const payload = await getManagerTimesheet(
    readClient({ employees: [employee({ deletedAt: new Date('2026-08-20T00:00:00.000Z') })], workEntries: [workEntry()] }),
    context(),
    { month: '2026-08' }
  );
  assert.equal(payload.rows.length, 0);
  assert.equal(payload.summary.employees, 0);
});

test('manager timesheet hides an employee whose user account was deleted', async () => {
  const payload = await getManagerTimesheet(
    readClient({ employees: [employee({ user: { name: 'Old Worker', email: 'old@example.com', deletedAt: new Date('2026-08-20T00:00:00.000Z') } })], workEntries: [workEntry()] }),
    context(),
    { month: '2026-08' }
  );
  assert.equal(payload.rows.length, 0);
  assert.equal(payload.summary.employees, 0);
});

test('manager timesheet rejects non-numeric hour input instead of deleting a cell', async () => {
  const client = { companyMembership: { findFirst: async () => ({ id: 'employee-1' }) } };
  await assert.rejects(
    upsertManagerTimesheetCell(client, context(), 'employee-1', { date: '2026-08-10', hours: 'wrong', breakMinutes: '', projectId: '' }),
    /Invalid hours/
  );
});

test('manager timesheet clears an existing manager control entry', async () => {
  let deletedId = null;
  const client = {
    companyMembership: { findFirst: async () => ({ id: 'employee-1' }) },
    managerTimesheetEntry: {
      findUnique: async () => ({ id: 'manager-entry-1', companyId: 'company-1' }),
      delete: async ({ where }) => { deletedId = where.id; },
    },
  };

  const result = await upsertManagerTimesheetCell(client, context(), 'employee-1', {
    date: '2026-08-10', hours: '', breakMinutes: '', projectId: '',
  });

  assert.deepEqual(result, { deleted: true });
  assert.equal(deletedId, 'manager-entry-1');
});
