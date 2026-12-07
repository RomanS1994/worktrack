import { avatarUrl, avatarUrlFromRecord } from './avatars.js';
import { calculateNetWorkEntries, calculateNetWorkSummary } from './work-time-calculation.js';
import { calculateLaborMargin, resolveLaborCustomerRateCzk } from './labor-margin.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const PERIOD_TYPES = new Set(['week', 'month']);
const PAYROLL_USER_SELECT = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  name: true,
  profile: true,
  avatar: { select: { hash: true } },
  deletedAt: true,
};
const PAYROLL_HOURS_SELECT = {
  id: true,
  employeeMembershipId: true,
  projectId: true,
  workDate: true,
  hours: true,
  grossHours: true,
  breakMinutes: true,
  hourlyRateCzk: true,
  status: true,
};
const PAYROLL_MANAGER_ENTRY_SELECT = {
  id: true,
  employeeMembershipId: true,
  projectId: true,
  workDate: true,
  hours: true,
  hourlyRateCzk: true,
  customerRateCzk: true,
  createdAt: true,
};

function toDateKey(date) {
  return date.toISOString().slice(0, 10);
}

function parseAnchor(value) {
  const raw = String(value || '').trim();
  const fallback = new Date();
  if (!raw) return new Date(Date.UTC(fallback.getFullYear(), fallback.getMonth(), fallback.getDate()));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new Error('Invalid payroll anchor date');
  const parsed = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || toDateKey(parsed) !== raw) throw new Error('Invalid payroll anchor date');
  return parsed;
}

function resolvePeriod(typeInput, anchorInput) {
  const type = String(typeInput || 'week').trim().toLowerCase();
  if (!PERIOD_TYPES.has(type)) throw new Error('Invalid payroll period');
  const anchor = parseAnchor(anchorInput);
  let start;
  let next;
  if (type === 'month') {
    start = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), 1));
    next = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + 1, 1));
  } else {
    const day = anchor.getUTCDay();
    const mondayOffset = day === 0 ? -6 : 1 - day;
    start = new Date(anchor.getTime() + mondayOffset * DAY_MS);
    next = new Date(start.getTime() + 7 * DAY_MS);
  }
  const end = new Date(next.getTime() - DAY_MS);
  return { type, anchor: toDateKey(anchor), start, end, next, startKey: toDateKey(start), endKey: toDateKey(end) };
}

function serializePeriod(period) {
  return { type: period.type, anchor: period.anchor, start: period.startKey, end: period.endKey };
}

function payrollCompany(context, membership) {
  return { id: membership.companyId, name: context.activeCompany?.name || membership.company?.name || '' };
}

function payrollRules(company) {
  return {
    breakMinutes: Number(company?.breakMinutes || 0),
    standardDailyHours: Number(company?.standardDailyHours || 8),
  };
}

export async function getManagerDashboardPayroll(client, context, anchor) {
  const membership = context.activeMembership;
  const period = resolvePeriod('month', anchor);
  const [entries, companyRules] = await Promise.all([
    client.workEntry.findMany({
      where: {
        companyId: membership.companyId,
        workDate: { gte: period.start, lt: period.next },
        OR: [
          {
            status: { in: ['SUBMITTED', 'APPROVED'] },
            employeeMembership: { companyId: membership.companyId, user: { deletedAt: null } },
          },
          { employeeMembershipId: membership.id, status: { in: ['DRAFT', 'SUBMITTED', 'APPROVED'] } },
        ],
      },
      select: {
        ...PAYROLL_HOURS_SELECT,
        employeeMembership: { select: { hourlyRateCzk: true, user: { select: { deletedAt: true } } } },
      },
      orderBy: { workDate: 'asc' },
    }),
    client.company.findUnique({
      where: { id: membership.companyId },
      select: { breakMinutes: true, standardDailyHours: true },
    }),
  ]);
  const rules = payrollRules(companyRules);
  const ownEntries = [];
  const entriesByEmployee = new Map();
  for (const entry of entries) {
    if (entry.employeeMembershipId === membership.id) ownEntries.push(entry);
    if (entry.status === 'DRAFT' || entry.employeeMembership.user.deletedAt) continue;
    const employeeEntries = entriesByEmployee.get(entry.employeeMembershipId) || [];
    employeeEntries.push(entry);
    entriesByEmployee.set(entry.employeeMembershipId, employeeEntries);
  }

  const totals = { approvedHours: 0, pendingHours: 0, confirmedSalaryCzk: 0, predictedSalaryCzk: 0 };
  for (const employeeEntries of entriesByEmployee.values()) {
    const summary = calculateNetWorkSummary(employeeEntries, employeeEntries[0].employeeMembership.hourlyRateCzk, rules);
    for (const key of Object.keys(totals)) totals[key] += toHundredths(summary[key]);
  }

  return {
    company: payrollCompany(context, membership),
    period: serializePeriod(period),
    ownSummary: calculateNetWorkSummary(ownEntries, membership.hourlyRateCzk ?? '0', rules),
    summary: Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, formatHundredths(value)])),
  };
}

function toHundredths(value) {
  const normalized = Number(String(value ?? '0').replace(',', '.'));
  return Number.isFinite(normalized) ? Math.round(normalized * 100) : 0;
}

function formatHundredths(value) {
  const sign = value < 0 ? '-' : '';
  const absolute = Math.abs(Math.trunc(value));
  return `${sign}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, '0')}`;
}

function getEmployeeName(user) {
  const fullName = [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim();
  return fullName || user?.name || user?.email || 'Employee';
}

function rateMeta(entries = [], fallbackRate = 0, rules = {}, field = 'hourlyRateCzk') {
  const fallback = Number(fallbackRate || 0);
  const normalized = calculateNetWorkEntries(entries, rules)
    .map(entry => ({ hours: Number(entry.netHours || 0), rate: Number(entry[field] ?? fallback) }))
    .filter(entry => entry.hours > 0 && Number.isFinite(entry.rate) && entry.rate >= 0);
  const uniqueRates = [...new Set(normalized.map(entry => entry.rate.toFixed(2)))];
  const totalHours = normalized.reduce((sum, entry) => sum + entry.hours, 0);
  const totalPay = normalized.reduce((sum, entry) => sum + entry.hours * entry.rate, 0);
  const effectiveRate = totalHours > 0 ? totalPay / totalHours : fallback;
  return {
    mixedRates: uniqueRates.length > 1,
    effectiveRateCzk: Number.isFinite(effectiveRate) ? effectiveRate.toFixed(2) : '0.00',
  };
}

function customerRateMeta(entries = [], payRate = 0, customerRate = payRate, rules = {}) {
  const normalized = calculateNetWorkEntries(entries, rules)
    .map(entry => ({ hours: Number(entry.netHours || 0), rate: Number(resolveLaborCustomerRateCzk(entry, payRate, customerRate)) }))
    .filter(entry => entry.hours > 0 && Number.isFinite(entry.rate) && entry.rate >= 0);
  const uniqueRates = [...new Set(normalized.map(entry => entry.rate.toFixed(2)))];
  const totalHours = normalized.reduce((sum, entry) => sum + entry.hours, 0);
  const totalPay = normalized.reduce((sum, entry) => sum + entry.hours * entry.rate, 0);
  const effectiveRate = totalHours > 0 ? totalPay / totalHours : Number(customerRate || 0);
  return {
    mixedRates: uniqueRates.length > 1,
    effectiveRateCzk: Number.isFinite(effectiveRate) ? effectiveRate.toFixed(2) : '0.00',
  };
}

function managerPayrollEntries(entries = [], membership = {}) {
  const payRate = membership.hourlyRateCzk ?? '0';
  const customerRate = membership.customerRateCzk ?? payRate;
  return entries
    .filter(entry => entry?.hours != null)
    .map(entry => ({
      id: entry.id,
      employeeMembershipId: entry.employeeMembershipId,
      projectId: entry.projectId,
      workDate: entry.workDate,
      hours: entry.hours,
      breakMinutes: 0,
      hourlyRateCzk: entry.hourlyRateCzk ?? payRate,
      customerRateCzk: entry.customerRateCzk ?? customerRate,
      status: 'APPROVED',
      createdAt: entry.createdAt,
    }));
}

export async function getManagerPayroll(client, context, query = {}) {
  const managerMembership = context?.activeMembership;
  if (!managerMembership || managerMembership.role !== 'MANAGER') throw new Error('Manager access is required');

  const period = resolvePeriod(query.period, query.anchor);
  const [membershipRows, companyRules, advanceRows] = await Promise.all([
    client.companyMembership.findMany({
      where: {
        companyId: managerMembership.companyId,
        // Keep archived memberships in historical payroll: their hours and margins
        // must remain part of the company's financial reports.
        user: { is: { deletedAt: null } },
      },
      select: {
        id: true,
        userId: true,
        status: true,
        role: true,
        canAccessEmployeeCabinet: true,
        hourlyRateCzk: true,
        customerRateCzk: true,
        user: { select: PAYROLL_USER_SELECT },
        workEntries: {
          where: { workDate: { gte: period.start, lt: period.next }, status: { in: ['SUBMITTED', 'APPROVED'] } },
          select: PAYROLL_HOURS_SELECT,
          orderBy: { workDate: 'asc' },
        },
        employeeManagerTimesheetEntries: {
          where: { workDate: { gte: period.start, lt: period.next } },
          select: PAYROLL_MANAGER_ENTRY_SELECT,
          orderBy: { workDate: 'asc' },
        },
      },
      orderBy: [{ createdAt: 'asc' }],
    }),
    client.company.findUnique({
      where: { id: managerMembership.companyId },
      select: { breakMinutes: true, standardDailyHours: true },
    }),
    client.salaryAdvance.groupBy({
      by: ['employeeMembershipId'],
      where: {
        companyId: managerMembership.companyId,
        paidAt: { gte: period.start, lt: period.next },
      },
      _sum: { amountCzk: true },
    }),
  ]);

  const advanceByEmployee = new Map();
  for (const advance of advanceRows) {
    advanceByEmployee.set(advance.employeeMembershipId, toHundredths(advance._sum.amountCzk));
  }

  const memberships = membershipRows.filter(membership =>
    membership.status === 'ACTIVE' ||
    (membership.workEntries || []).length > 0 ||
    (membership.employeeManagerTimesheetEntries || []).length > 0 ||
    advanceByEmployee.has(membership.id)
  );
  const rules = payrollRules(companyRules);

  let approvedHours = 0;
  let managerHours = 0;
  let totalNetPay = 0;
  let pendingHours = 0;
  let confirmedSalary = 0;
  let predictedSalary = 0;
  let advances = 0;
  let employeesWithHours = 0;
  let totalRevenue = 0;
  let totalMargin = 0;
  let confirmedRevenue = 0;
  let predictedRevenue = 0;
  let confirmedMargin = 0;
  let predictedMargin = 0;

  const employees = memberships.map(membership => {
    const payrollEntries = managerPayrollEntries(membership.employeeManagerTimesheetEntries || [], membership);
    const entries = membership.workEntries || [];
    const payRate = membership.hourlyRateCzk ?? '0';
    // An unset customer rate means the employee's pay rate, never an invented margin.
    const customerRate = membership.customerRateCzk ?? payRate;
    const baseSummary = calculateNetWorkSummary(entries, payRate, rules);
    const rates = rateMeta(entries, payRate, rules);
    const customerRates = customerRateMeta(payrollEntries, payRate, customerRate, rules);
    const customerLabor = calculateLaborMargin(payrollEntries, payRate, customerRate, rules);
    const margin = toHundredths(customerLabor.revenueCzk) - toHundredths(baseSummary.confirmedSalaryCzk);
    const labor = {
      revenueCzk: customerLabor.revenueCzk,
      confirmedRevenueCzk: customerLabor.revenueCzk,
      predictedRevenueCzk: '0.00',
      marginCzk: formatHundredths(margin),
      confirmedMarginCzk: formatHundredths(margin),
      predictedMarginCzk: '0.00',
    };
    const employeeAdvances = advanceByEmployee.get(membership.id) || 0;
    const employeeConfirmed = toHundredths(baseSummary.confirmedSalaryCzk);
    const employeePredicted = toHundredths(baseSummary.predictedSalaryCzk);
    const employeeAccrued = employeeConfirmed;
    const employeeNetPay = Math.max(employeeAccrued - employeeAdvances, 0);
    const managerSummary = calculateNetWorkSummary(payrollEntries, payRate, rules);
    managerHours += toHundredths(managerSummary.totalHours);
    totalNetPay += employeeNetPay;

    if (toHundredths(baseSummary.totalHours) > 0 || toHundredths(managerSummary.totalHours) > 0) employeesWithHours += 1;
    approvedHours += toHundredths(baseSummary.approvedHours);
    pendingHours += toHundredths(baseSummary.pendingHours);
    confirmedSalary += employeeConfirmed;
    predictedSalary += employeePredicted;
    advances += employeeAdvances;
    totalRevenue += toHundredths(labor.revenueCzk);
    totalMargin += toHundredths(labor.marginCzk);
    confirmedRevenue += toHundredths(labor.confirmedRevenueCzk);
    predictedRevenue += toHundredths(labor.predictedRevenueCzk);
    confirmedMargin += toHundredths(labor.confirmedMarginCzk);
    predictedMargin += toHundredths(labor.predictedMarginCzk);

    return {
      id: membership.id,
      userId: membership.userId,
      name: getEmployeeName(membership.user),
      avatarDataUrl: avatarUrlFromRecord(membership.user?.id, membership.user?.avatar) || avatarUrl(membership.user?.id, membership.user?.profile),
      email: membership.user?.email || '',
      status: membership.status,
      canAccessEmployeeCabinet: membership.canAccessEmployeeCabinet !== false,
      canAccessManagerCabinet: membership.role === 'MANAGER',
      hourlyRateCzk: membership.hourlyRateCzk == null ? '0.00' : String(membership.hourlyRateCzk),
      customerRateCzk: String(customerRate),
      effectiveRateCzk: rates.effectiveRateCzk,
      effectiveCustomerRateCzk: customerRates.effectiveRateCzk,
      mixedRates: rates.mixedRates,
      mixedCustomerRates: customerRates.mixedRates,
      summary: {
        ...baseSummary,
        managerHours: managerSummary.totalHours,
        marginIsPreliminary: toHundredths(baseSummary.pendingHours) > 0,
        revenueCzk: labor.revenueCzk,
        laborMarginCzk: labor.marginCzk,
        confirmedRevenueCzk: labor.confirmedRevenueCzk,
        predictedRevenueCzk: labor.predictedRevenueCzk,
        confirmedLaborMarginCzk: labor.confirmedMarginCzk,
        predictedLaborMarginCzk: labor.predictedMarginCzk,
        accruedSalaryCzk: formatHundredths(employeeAccrued),
        advancesCzk: formatHundredths(employeeAdvances),
        netPayCzk: formatHundredths(employeeNetPay),
      },
    };
  });

  const accruedSalary = confirmedSalary;

  return {
    role: 'MANAGER',
    company: payrollCompany(context, managerMembership),
    workRules: { breakMinutes: rules.breakMinutes, standardDailyHours: rules.standardDailyHours.toFixed(2) },
    period: serializePeriod(period),
    employees,
    summary: {
      employeeCount: employees.length,
      managerHours: formatHundredths(managerHours),
      marginIsPreliminary: pendingHours > 0,
      employeesWithHours,
      approvedHours: formatHundredths(approvedHours),
      pendingHours: formatHundredths(pendingHours),
      confirmedSalaryCzk: formatHundredths(confirmedSalary),
      predictedSalaryCzk: formatHundredths(predictedSalary),
      accruedSalaryCzk: formatHundredths(accruedSalary),
      advancesCzk: formatHundredths(advances),
      netPayCzk: formatHundredths(totalNetPay),
      revenueCzk: formatHundredths(totalRevenue),
      laborMarginCzk: formatHundredths(totalMargin),
      confirmedRevenueCzk: formatHundredths(confirmedRevenue),
      predictedRevenueCzk: formatHundredths(predictedRevenue),
      confirmedLaborMarginCzk: formatHundredths(confirmedMargin),
      predictedLaborMarginCzk: formatHundredths(predictedMargin),
    },
  };
}
