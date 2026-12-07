import { ratesForDate } from './membership-rates.js';
import { randomUUID } from 'node:crypto';

const DAY_MS = 24 * 60 * 60 * 1000;
const USER_SUMMARY_SELECT = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  name: true,
  deletedAt: true,
};

function parseMonth(value) {
  const raw = String(value || '').trim();
  if (!/^\d{4}-\d{2}$/.test(raw)) throw new Error('Invalid month');
  const [year, month] = raw.split('-').map(Number);
  if (month < 1 || month > 12) throw new Error('Invalid month');
  const start = new Date(Date.UTC(year, month - 1, 1));
  const end = new Date(Date.UTC(year, month, 1));
  return { raw, start, end, year, month };
}

function parseDate(value) {
  const raw = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new Error('Invalid date');
  const date = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== raw) throw new Error('Invalid date');
  return { raw, date };
}

function isoDate(value) {
  return new Date(value).toISOString().slice(0, 10);
}

function addDays(value, amount) {
  return new Date(value.getTime() + amount * DAY_MS);
}

function calendarDaysForMonth(period) {
  const firstWeekday = period.start.getUTCDay();
  const daysBackToMonday = firstWeekday === 0 ? 6 : firstWeekday - 1;
  const calendarStart = addDays(period.start, -daysBackToMonday);
  const lastDay = addDays(period.end, -1);
  const lastWeekday = lastDay.getUTCDay();
  const daysForwardToSunday = lastWeekday === 0 ? 0 : 7 - lastWeekday;
  const calendarEnd = addDays(lastDay, daysForwardToSunday);
  const count = Math.round((calendarEnd.getTime() - calendarStart.getTime()) / DAY_MS) + 1;

  return Array.from({ length: count }, (_, index) => {
    const date = addDays(calendarStart, index);
    return {
      date,
      dateKey: isoDate(date),
      day: date.getUTCDate(),
      isCurrentMonth: date >= period.start && date < period.end,
    };
  });
}

function serializeCalendarDay(day) {
  return {
    date: day.dateKey,
    day: day.day,
    isCurrentMonth: day.isCurrentMonth,
  };
}

function shouldKeepCompactDay(day) {
  return day.status !== 'EMPTY' && day.status !== 'OUTSIDE_MONTH';
}

function toNumber(value) {
  if (value == null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function round2(value) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

function sameNumber(a, b) {
  if (a == null || b == null) return a == null && b == null;
  return Math.abs(Number(a) - Number(b)) < 0.001;
}

function managerNetHours(hours) {
  if (hours == null) return null;
  return round2(hours);
}

function employeeName(membership) {
  const user = membership.user || {};
  return String(user.name || `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.email || 'Employee');
}

function rateSnapshot(employee) {
  const hourlyRateCzk = employee?.hourlyRateCzk == null ? null : String(employee.hourlyRateCzk);
  return {
    hourlyRateCzk,
    customerRateCzk: employee?.customerRateCzk == null
      ? hourlyRateCzk
      : String(employee.customerRateCzk),
  };
}

const WORK_ENTRY_SELECT = {
  id: true,
  employeeMembershipId: true,
  weeklySubmissionId: true,
  workDate: true,
  hours: true,
  status: true,
  breakMinutes: true,
  projectId: true,
  project: { select: { name: true } },
};

const MANAGER_ENTRY_SELECT = {
  employeeMembershipId: true,
  workDate: true,
  hours: true,
  breakMinutes: true,
  projectId: true,
  note: true,
};

function preferSubmittedEntries(entries) {
  const groups = new Map();

  for (const entry of entries) {
    const key = `${entry.employeeMembershipId}:${isoDate(entry.workDate)}`;
    const list = groups.get(key) || [];
    list.push(entry);
    groups.set(key, list);
  }

  const result = [];
  for (const dayEntries of groups.values()) {
    const submitted = dayEntries.filter(entry => entry.weeklySubmissionId);
    result.push(...(submitted.length ? submitted : dayEntries));
  }

  return result;
}

function indexTimesheetDays(workEntries, managerEntries, defaultBreakMinutes) {
  const employeeDayMap = new Map();
  for (const entry of preferSubmittedEntries(workEntries)) {
    const date = isoDate(entry.workDate);
    const key = `${entry.employeeMembershipId}:${date}`;
    const current = employeeDayMap.get(key) || {
      hours: 0,
      breakMinutes: null,
      projectIds: new Set(),
      projectNames: new Set(),
      entries: [],
    };
    current.entries.push({ id: entry.id, hours: Number(entry.hours), breakMinutes: entry.breakMinutes ?? defaultBreakMinutes, projectId: entry.projectId, projectName: entry.project?.name, status: entry.status });
    current.hours += Number(entry.hours || 0);
    const entryBreak = entry.breakMinutes == null ? defaultBreakMinutes : Number(entry.breakMinutes || 0);
    current.breakMinutes = Math.max(current.breakMinutes || 0, entryBreak);
    if (entry.projectId) current.projectIds.add(entry.projectId);
    if (entry.project?.name) current.projectNames.add(entry.project.name);
    employeeDayMap.set(key, current);
  }

  const managerDayMap = new Map(
    managerEntries.map(entry => [`${entry.employeeMembershipId}:${isoDate(entry.workDate)}`, entry])
  );

  return { employeeDayMap, managerDayMap };
}

function compareTimesheetDay(date, day, employeeEntry, managerEntry) {
  const employeeHours = employeeEntry ? round2(employeeEntry.hours) : null;
  const managerHours = managerEntry?.hours == null ? null : round2(managerEntry.hours);
  const employeeBreakMinutes = employeeEntry ? employeeEntry.breakMinutes : null;
  const managerBreakMinutes = managerEntry?.breakMinutes == null ? null : Number(managerEntry.breakMinutes);
  const employeeNetHours = employeeHours;
  const managerNetHoursValue = managerNetHours(managerHours);
  const employeeProjectIds = employeeEntry ? [...employeeEntry.projectIds] : [];
  const employeeProjectNames = employeeEntry ? [...employeeEntry.projectNames] : [];
  const managerProjectId = managerEntry?.projectId || null;

  let status = 'EMPTY';
  const reasons = [];
  if (employeeHours == null && managerHours == null) {
    status = 'EMPTY';
  } else if (employeeHours == null) {
    status = 'MISSING_EMPLOYEE';
    reasons.push('missingEmployee');
  } else if (managerHours == null) {
    status = 'MISSING_MANAGER';
    reasons.push('missingManager');
  } else {
    if (!sameNumber(employeeNetHours, managerNetHoursValue)) reasons.push('hours');
    if (managerBreakMinutes != null && employeeBreakMinutes != null && managerBreakMinutes !== employeeBreakMinutes) reasons.push('break');
    if (managerProjectId && (employeeProjectIds.length !== 1 || employeeProjectIds[0] !== managerProjectId)) reasons.push('project');
    status = reasons.length ? 'MISMATCH' : 'MATCH';
  }

  return {
    date,
    day,
    isCurrentMonth: true,
    status,
    reasons,
    employeeHours,
    employeeNetHours,
    managerHours,
    managerNetHours: managerNetHoursValue,
    difference: employeeHours == null || managerHours == null ? null : round2(managerHours - employeeHours),
    netDifference: employeeNetHours == null || managerNetHoursValue == null ? null : round2(managerNetHoursValue - employeeNetHours),
    employeeBreakMinutes,
    managerBreakMinutes,
    employeeProjects: employeeProjectNames,
    employeeProjectIds,
    employeeEntries: employeeEntry?.entries || [],
    managerProjectId,
    note: managerEntry?.note || '',
  };
}

export async function getApprovalTimesheetDays(client, context, submission, { breakMinutes, managerEntries }) {
  const { employeeMembershipId, weekStart, weekEnd } = submission;
  const { date: start } = parseDate(weekStart);
  const { date: end } = parseDate(weekEnd);
  const companyId = context.activeMembership.companyId;
  const employee = await client.companyMembership.findFirst({
    where: {
      id: employeeMembershipId,
      companyId,
      status: 'ACTIVE',
      deletedAt: null,
      user: { is: { deletedAt: null } },
    },
    select: { id: true },
  });
  if (!employee) return [];

  const where = { companyId, employeeMembershipId, workDate: { gte: start, lt: addDays(end, 1) } };
  const workEntries = await client.workEntry.findMany({
    where: { ...where, status: { in: ['SUBMITTED', 'APPROVED'] } },
    select: WORK_ENTRY_SELECT,
  });
  const { employeeDayMap, managerDayMap } = indexTimesheetDays(workEntries, managerEntries, breakMinutes);
  const days = [];
  for (let cursor = start; cursor <= end; cursor = addDays(cursor, 1)) {
    const date = isoDate(cursor);
    const key = `${employeeMembershipId}:${date}`;
    const day = compareTimesheetDay(date, cursor.getUTCDate(), employeeDayMap.get(key), managerDayMap.get(key));
    if (shouldKeepCompactDay(day)) days.push(day);
  }
  return days;
}

export async function getManagerTimesheet(client, context, { month, compact = false } = {}) {
  const period = parseMonth(month);
  const calendarDays = calendarDaysForMonth(period);
  const manager = context.activeMembership || context.membership || context;
  const companyId = manager.companyId;

  const [employees, workEntries, projects, managerEntries, company] = await Promise.all([
    client.companyMembership.findMany({
      where: {
        companyId,
        status: 'ACTIVE',
        deletedAt: null,
        user: { is: { deletedAt: null } },
      },
      include: { user: { select: USER_SUMMARY_SELECT } },
      orderBy: { createdAt: 'asc' },
    }),
    client.workEntry.findMany({
      where: {
        companyId,
        status: { in: ['SUBMITTED', 'APPROVED'] },
        workDate: { gte: period.start, lt: period.end },
      },
      select: WORK_ENTRY_SELECT,
    }),
    client.project.findMany({
      where: { companyId, isActive: true },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    }),
    client.managerTimesheetEntry.findMany({
      where: { companyId, workDate: { gte: period.start, lt: period.end } },
      select: MANAGER_ENTRY_SELECT,
    }),
    client.company.findUnique({
      where: { id: companyId },
      select: { breakMinutes: true },
    }),
  ]);

  const activeEmployeeIds = new Set(employees.map(employee => employee.id));
  const defaultBreakMinutes = Number(company?.breakMinutes || 0);
  const visibleWorkEntries = workEntries.filter(entry => activeEmployeeIds.has(entry.employeeMembershipId));
  const visibleManagerEntries = managerEntries.filter(entry => activeEmployeeIds.has(entry.employeeMembershipId));

  const { employeeDayMap, managerDayMap } = indexTimesheetDays(visibleWorkEntries, visibleManagerEntries, defaultBreakMinutes);

  let matched = 0;
  let mismatches = 0;
  let missing = 0;

  const rows = employees.map(employee => {
    let employeeTotal = 0;
    let managerTotal = 0;
    let problems = 0;

    const days = calendarDays.map(calendarDay => {
      const { dateKey: date, day, isCurrentMonth } = calendarDay;
      if (!isCurrentMonth) {
        return {
          date,
          day,
          isCurrentMonth: false,
          status: 'OUTSIDE_MONTH',
          reasons: [],
          employeeHours: null,
          employeeNetHours: null,
          managerHours: null,
          managerNetHours: null,
          difference: null,
          netDifference: null,
          employeeBreakMinutes: null,
          managerBreakMinutes: null,
          employeeProjects: [],
          employeeProjectIds: [],
          managerProjectId: null,
          note: '',
        };
      }

      const key = `${employee.id}:${date}`;
      const employeeEntry = employeeDayMap.get(key);
      const managerEntry = managerDayMap.get(key);
      const comparison = compareTimesheetDay(date, day, employeeEntry, managerEntry);
      const { status, employeeHours, managerHours } = comparison;
      employeeTotal += employeeHours || 0;
      managerTotal += managerHours || 0;
      if (status === 'MATCH') matched += 1;
      if (status === 'MISMATCH') {
        mismatches += 1;
        problems += 1;
      }
      if (status === 'MISSING_EMPLOYEE' || status === 'MISSING_MANAGER') {
        missing += 1;
        problems += 1;
      }

      return comparison;
    });

    return {
      employeeId: employee.id,
      name: employeeName(employee),
      status: employee.status,
      canEdit: true,
      canCorrectEmployee: true,
      employeeTotal: round2(employeeTotal),
      managerTotal: round2(managerTotal),
      employeeNetTotal: round2(days.reduce((sum, day) => sum + Number(day.employeeNetHours || 0), 0)),
      managerNetTotal: round2(days.reduce((sum, day) => sum + Number(day.managerNetHours || 0), 0)),
      difference: round2(managerTotal - employeeTotal),
      netDifference: round2(
        days.reduce((sum, day) => sum + Number(day.managerNetHours || 0), 0)
        - days.reduce((sum, day) => sum + Number(day.employeeNetHours || 0), 0)
      ),
      problems,
      days,
    };
  });

  const payloadRows = compact
    ? rows.map(row => ({
        ...row,
        days: row.days.filter(shouldKeepCompactDay),
      }))
    : rows;

  return {
    month: period.raw,
    ...(compact ? { compact: true, days: calendarDays.map(serializeCalendarDay) } : {}),
    projects,
    summary: {
      employees: rows.length,
      matched,
      mismatches,
      missing,
      problems: mismatches + missing,
    },
    rows: payloadRows,
  };
}

const TIMESHEET_RATES_SELECT = {
  id: true,
  hourlyRateCzk: true,
  customerRateCzk: true,
  rateHistory: true,
};

function parseTimesheetValues(body) {
  const hasHoursInput = body?.hours !== '' && body?.hours != null;
  const hours = hasHoursInput ? toNumber(body.hours) : null;
  if (hasHoursInput && hours == null) throw new Error('Invalid hours');
  if (hours != null && (hours < 0 || hours > 24)) throw new Error('Hours must be between 0 and 24');
  const breakMinutes = body?.breakMinutes === '' || body?.breakMinutes == null ? null : Math.round(Number(body.breakMinutes));
  if (breakMinutes != null && (!Number.isFinite(breakMinutes) || breakMinutes < 0 || breakMinutes > 1440)) throw new Error('Invalid break');
  const projectId = body?.projectId ? String(body.projectId) : null;
  const note = String(body?.note || '').trim().slice(0, 500) || null;

  return { hours, breakMinutes, projectId, note };
}

function isEmptyTimesheetCell({ hours, breakMinutes, projectId, note }) {
  return hours == null && breakMinutes == null && !projectId && !note;
}

export async function upsertManagerTimesheetCell(client, context, employeeMembershipId, body) {
  const manager = context.activeMembership || context.membership || context;
  const companyId = manager.companyId;
  const { raw: date, date: workDate } = parseDate(body?.date);

  const employee = await client.companyMembership.findFirst({
    where: { id: employeeMembershipId, companyId, status: 'ACTIVE', deletedAt: null },
    select: TIMESHEET_RATES_SELECT,
  });
  if (!employee) throw new Error('Employee not found');

  const values = parseTimesheetValues(body);
  const { hours, breakMinutes, projectId, note } = values;
  if (isEmptyTimesheetCell(values)) {
    const existing = await client.managerTimesheetEntry.findUnique({
      where: { employeeMembershipId_workDate: { employeeMembershipId, workDate } },
      select: { id: true, companyId: true },
    });
    if (existing?.companyId === companyId) {
      await client.managerTimesheetEntry.delete({ where: { id: existing.id } });
    }
    return { deleted: Boolean(existing?.companyId === companyId) };
  }

  if (projectId) {
    const project = await client.project.findFirst({
      where: { id: projectId, companyId },
      select: { id: true },
    });
    if (!project) throw new Error('Project not found');
  }

  const existing = await client.managerTimesheetEntry.findUnique({
    where: { employeeMembershipId_workDate: { employeeMembershipId, workDate } },
    select: { id: true, companyId: true, hourlyRateCzk: true, customerRateCzk: true },
  });
  if (existing && existing.companyId !== companyId) throw new Error('Timesheet entry belongs to another company');
  const rates = ratesForDate(employee, workDate);
  const snapshotData = existing
    ? {
        hourlyRateCzk: existing.hourlyRateCzk == null ? rates.hourlyRateCzk : String(existing.hourlyRateCzk),
        customerRateCzk: existing.customerRateCzk == null ? rates.customerRateCzk : String(existing.customerRateCzk),
      }
    : rates;

  const entry = existing
    ? await client.managerTimesheetEntry.update({
        where: { id: existing.id },
        data: { managerMembershipId: manager.id, hours, breakMinutes, projectId, note, ...snapshotData },
      })
    : await client.managerTimesheetEntry.create({
        data: {
          id: randomUUID(),
          companyId,
          employeeMembershipId,
          managerMembershipId: manager.id,
          workDate,
          hours,
          breakMinutes,
          ...snapshotData,
          projectId,
          note,
        },
      });

  return {
    entry: {
      id: entry.id,
      employeeMembershipId: entry.employeeMembershipId,
      workDate: date,
      hours: entry.hours == null ? null : Number(entry.hours),
      breakMinutes: entry.breakMinutes,
      projectId: entry.projectId,
      note: entry.note || '',
    },
  };
}

export async function upsertManagerTimesheetBulk(client, context, entries) {
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 500) {
    throw new Error('Invalid bulk timesheet entries');
  }
  const seen = new Set();
  const cells = entries.map(entry => {
    const key = `${entry?.employeeId || ''}:${entry?.date || ''}`;
    if (!entry?.employeeId || !/^\d{4}-\d{2}-\d{2}$/.test(String(entry?.date || '')) || seen.has(key)) {
      throw new Error('Invalid or duplicate bulk timesheet entry');
    }
    seen.add(key);
    return { ...entry, workDate: parseDate(entry.date).raw };
  });

  const manager = context.activeMembership || context.membership || context;
  const companyId = manager.companyId;
  const employeeIds = [...new Set(cells.map(cell => cell.employeeId))];
  const employees = await client.companyMembership.findMany({
    where: { id: { in: employeeIds }, companyId, status: 'ACTIVE', deletedAt: null },
    select: TIMESHEET_RATES_SELECT,
  });
  const employeesById = new Map(employees.map(employee => [employee.id, employee]));
  const deletions = [];
  const writes = [];
  for (const cell of cells) {
    const employee = employeesById.get(cell.employeeId);
    if (!employee) throw new Error('Employee not found');
    const values = parseTimesheetValues(cell);
    const key = { employeeId: cell.employeeId, workDate: cell.workDate };
    if (isEmptyTimesheetCell(values)) {
      deletions.push(key);
    } else {
      writes.push({ id: randomUUID(), ...key, ...values, ...ratesForDate(employee, cell.workDate) });
    }
  }

  const projectIds = [...new Set(writes.map(cell => cell.projectId).filter(Boolean))];
  if (projectIds.length) {
    const projects = await client.project.findMany({
      where: { id: { in: projectIds }, companyId },
      select: { id: true },
    });
    const existingProjects = new Set(projects.map(project => project.id));
    if (projectIds.some(id => !existingProjects.has(id))) throw new Error('Project not found');
  }

  // The caller supplies one transaction. Lock existing keys in a consistent
  // order before either write so overlapping mixed batches acquire the same locks.
  const keys = cells.map(cell => ({ employeeId: cell.employeeId, workDate: cell.workDate }));
  await client.$queryRaw`
    SELECT entry.id
      FROM manager_timesheet_entries AS entry
      JOIN jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) AS cell("employeeId" text, "workDate" date)
        ON entry."employeeMembershipId" = cell."employeeId" AND entry."workDate" = cell."workDate"
     WHERE entry."companyId" = ${companyId}
     ORDER BY entry."employeeMembershipId", entry."workDate"
       FOR UPDATE OF entry
  `;

  if (writes.length) {
    const written = await client.$executeRaw`
      INSERT INTO manager_timesheet_entries AS entry (
        id, "companyId", "employeeMembershipId", "managerMembershipId", "workDate",
        hours, "breakMinutes", "projectId", note, "hourlyRateCzk", "customerRateCzk", "updatedAt"
      )
      SELECT cell.id, ${companyId}, cell."employeeId", ${manager.id}, cell."workDate",
             cell.hours, cell."breakMinutes", cell."projectId", cell.note,
             cell."hourlyRateCzk", cell."customerRateCzk", statement_timestamp() AT TIME ZONE 'UTC'
        FROM jsonb_to_recordset(${JSON.stringify(writes)}::jsonb) AS cell(
          id text, "employeeId" text, "workDate" date, hours numeric,
          "breakMinutes" integer, "projectId" text, note text, "hourlyRateCzk" numeric, "customerRateCzk" numeric
        )
       ORDER BY cell."employeeId", cell."workDate"
      ON CONFLICT ("employeeMembershipId", "workDate") DO UPDATE SET
        "managerMembershipId" = EXCLUDED."managerMembershipId",
        hours = EXCLUDED.hours,
        "breakMinutes" = EXCLUDED."breakMinutes",
        "projectId" = EXCLUDED."projectId",
        note = EXCLUDED.note,
        "hourlyRateCzk" = COALESCE(entry."hourlyRateCzk", EXCLUDED."hourlyRateCzk"),
        "customerRateCzk" = COALESCE(entry."customerRateCzk", EXCLUDED."customerRateCzk"),
        "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
      WHERE entry."companyId" = EXCLUDED."companyId"
    `;
    if (written !== writes.length) throw new Error('Timesheet entry belongs to another company');
  }

  if (deletions.length) {
    await client.$executeRaw`
      DELETE FROM manager_timesheet_entries AS entry
       USING jsonb_to_recordset(${JSON.stringify(deletions)}::jsonb) AS cell("employeeId" text, "workDate" date)
       WHERE entry."companyId" = ${companyId}
         AND entry."employeeMembershipId" = cell."employeeId"
         AND entry."workDate" = cell."workDate"
    `;
  }
  return { saved: cells.length };
}
