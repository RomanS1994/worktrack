import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { upsertManagerTimesheetBulk } from '../services/manager-timesheet.js';

const companyId = 'company-one';
const context = { activeMembership: { id: 'manager-one', companyId } };
const cells = [
  { employeeId: 'worker-one', date: '2026-08-10', hours: 0, projectId: 'project-one', note: ' employee\'s note ' },
  { employeeId: 'worker-one', date: '2026-08-11', hours: '' },
];

test('bulk timesheet validates and writes in batches while keeping zero distinct from clearing', async () => {
  const operations = [];
  const client = {
    companyMembership: { findMany: async ({ where }) => {
      assert.deepEqual(where, { companyId, status: 'ACTIVE', deletedAt: null, id: { in: ['worker-one'] } });
      operations.push('employees');
      return [{ id: 'worker-one', hourlyRateCzk: '320', customerRateCzk: '410' }];
    } },
    project: { findMany: async ({ where }) => {
      assert.deepEqual(where, { companyId, id: { in: ['project-one'] } });
      operations.push('projects');
      return [{ id: 'project-one' }];
    } },
    $queryRaw: async (strings, keys) => {
      assert.match(strings.join('?'), /FOR UPDATE OF entry/);
      assert.deepEqual(JSON.parse(keys), cells.map(({ employeeId, date }) => ({ employeeId, workDate: date })));
      operations.push('lock');
      return [];
    },
    $executeRaw: async (strings, ...parameters) => {
      const sql = strings.join('?');
      if (sql.includes('INSERT INTO')) {
        assert.doesNotMatch(sql, /employee's note/);
        const [row] = JSON.parse(parameters[2]);
        assert.equal(row.hours, 0);
        assert.equal(row.note, "employee's note");
        assert.equal(row.hourlyRateCzk, '320');
        operations.push('write');
      } else {
        assert.match(sql, /DELETE FROM/);
        assert.deepEqual(JSON.parse(parameters[0]), [{ employeeId: 'worker-one', workDate: '2026-08-11' }]);
        operations.push('delete');
      }
      return 1;
    },
  };
  assert.deepEqual(await upsertManagerTimesheetBulk(client, context, cells), { saved: 2 });
  assert.deepEqual(operations, ['employees', 'projects', 'lock', 'write', 'delete']);
});

test('bulk timesheet rejects duplicate keys, invalid dates and oversize batches before querying', async () => {
  await assert.rejects(upsertManagerTimesheetBulk({}, context, [cells[0], cells[0]]), /duplicate/);
  await assert.rejects(upsertManagerTimesheetBulk({}, context, [{ ...cells[0], date: '2026-02-30' }]), /Invalid date/);
  await assert.rejects(upsertManagerTimesheetBulk({}, context, Array(501).fill(cells[0])), /Invalid bulk/);
});

const testDatabaseUrl = process.env.WORKTRACK_TEST_DATABASE_URL;
test('bulk timesheet exercises PostgreSQL snapshots, rollback, concurrent overlap and query count', {
  skip: !testDatabaseUrl && 'Set WORKTRACK_TEST_DATABASE_URL to a migrated test database',
}, async t => {
  const { PrismaClient } = await import('@prisma/client');
  const db = new PrismaClient({ datasourceUrl: testDatabaseUrl, log: [{ emit: 'event', level: 'query' }] });
  const prefix = randomUUID();
  const companyId = `${prefix}-company`;
  const otherCompanyId = `${prefix}-other`;
  const employeeId = `${prefix}-employee`;
  const managerId = `${prefix}-manager`;
  const workerUser = `${prefix}-worker-user`;
  const managerUser = `${prefix}-manager-user`;
  const projectId = `${prefix}-project`;
  const context = { activeMembership: { id: managerId, companyId } };
  const date = day => new Date(`${day}T00:00:00.000Z`);
  const input = (day, hours, extra = {}) => ({ employeeId, date: day, hours, ...extra });
  const read = day => db.managerTimesheetEntry.findUnique({
    where: { employeeMembershipId_workDate: { employeeMembershipId: employeeId, workDate: date(day) } },
  });
  const save = entries => db.$transaction(client => upsertManagerTimesheetBulk(client, context, entries));
  const queries = [];
  db.$on('query', event => queries.push(event.query));
  t.after(async () => {
    try {
      await db.company.deleteMany({ where: { id: { in: [companyId, otherCompanyId] } } });
      await db.user.deleteMany({ where: { id: { in: [workerUser, managerUser] } } });
    } finally {
      await db.$disconnect();
    }
  });

  await db.company.createMany({ data: [companyId, otherCompanyId].map(id => ({ id, name: id, slug: id })) });
  await db.user.createMany({ data: [workerUser, managerUser].map(id => ({
    id, name: id, email: `${id}@example.invalid`, passwordHash: 'test-fixture', profile: {},
  })) });
  await db.companyMembership.createMany({ data: [
    { id: managerId, companyId, userId: managerUser, role: 'MANAGER' },
    {
      id: employeeId, companyId, userId: workerUser, role: 'EMPLOYEE',
      hourlyRateCzk: '300', customerRateCzk: '400',
      rateHistory: [{ effectiveFrom: '2026-08-01', hourlyRateCzk: '330', customerRateCzk: '440' }],
    },
  ] });
  await db.project.create({ data: { id: projectId, companyId, name: 'Test Project' } });

  const batch = Array.from({ length: 500 }, (_, offset) => {
    const workDate = new Date(Date.UTC(2026, 6, 30 + offset)).toISOString().slice(0, 10);
    return input(workDate, 8, { projectId });
  });
  queries.length = 0;
  assert.deepEqual(await save(batch), { saved: 500 });
  const bulkSql = queries.filter(sql => !/^(?:BEGIN|COMMIT|ROLLBACK)\b/i.test(sql));
  assert.ok(bulkSql.length > 0 && bulkSql.length <= 10, `Expected 1–10 SQL statements, got ${bulkSql.length}`);
  t.diagnostic(`500 cells used ${bulkSql.length} SQL operations, excluding transaction boundaries`);
  const before = await read('2026-08-10');
  assert.equal(String(before.hourlyRateCzk), '330');
  assert.equal(String(before.customerRateCzk), '440');
  await db.companyMembership.update({
    where: { id: employeeId }, data: { rateHistory: [], hourlyRateCzk: '500', customerRateCzk: '600' },
  });
  await save([input('2026-08-10', 0), input('2026-08-11', null)]);
  const updated = await read('2026-08-10');
  assert.equal(updated.id, before.id);
  assert.equal(String(updated.hours), '0');
  assert.equal(String(updated.hourlyRateCzk), '330');
  assert.equal(String(updated.customerRateCzk), '440');
  assert.equal(await read('2026-08-11'), null);

  await db.managerTimesheetEntry.update({
    where: { id: updated.id },
    data: { customerRateCzk: null },
  });
  await save([input('2026-08-10', 0)]);
  const repaired = await read('2026-08-10');
  assert.equal(String(repaired.hourlyRateCzk), '330');
  assert.equal(String(repaired.customerRateCzk), '600');

  const foreignDate = '2030-01-02';
  await db.managerTimesheetEntry.create({ data: {
    id: `${prefix}-foreign-row`, companyId: otherCompanyId, managerMembershipId: managerId,
    employeeMembershipId: employeeId, workDate: date(foreignDate), hours: 12,
  } });
  await assert.rejects(save([input('2030-01-01', 8), input(foreignDate, 1)]), /belongs to another company/);
  assert.equal(await read('2030-01-01'), null);
  await save([input(foreignDate, null)]);
  assert.equal(String((await read(foreignDate)).hours), '12');

  const firstDay = '2026-08-12';
  const secondDay = '2026-08-13';
  await Promise.all([
    save([input(firstDay, 5), input(secondDay, null)]),
    save([input(secondDay, 6), input(firstDay, null)]),
  ]);
  const [first, second] = await Promise.all([read(firstDay), read(secondDay)]);
  assert.ok((first && String(first.hours) === '5' && !second) || (second && String(second.hours) === '6' && !first));
});
