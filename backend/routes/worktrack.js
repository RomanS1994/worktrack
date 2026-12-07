import { getAuthContext, hasEmployeeCabinetAccess } from '../auth/context.js';
import { runStoreRead } from '../db/store.js';
import { sendError, sendJson } from '../lib/http.js';
import { enrichWorkEntries, getEmployeeWeek, getWorkRules } from '../services/employee-work.js';
import { getManagerDashboard } from '../services/manager-dashboard.js';
import { calculateDailyOvertime } from '../services/work-time-calculation.js';

async function getEmployeeWeeklySummary(client, context, weekStart, includeEntries) {
  const hourlyRateCzk = context.activeMembership.hourlyRateCzk == null
    ? '0.00'
    : String(context.activeMembership.hourlyRateCzk);
  const [rules, week] = await Promise.all([
    getWorkRules(client, context),
    getEmployeeWeek(client, context, weekStart),
  ]);
  const weekPayload = enrichWorkEntries(week, { hourlyRateCzk, rules });

  return {
    role: 'EMPLOYEE',
    company: context.activeCompany || context.activeMembership.company || null,
    week: weekPayload.week,
    submission: weekPayload.submission,
    summary: {
      ...weekPayload.summary,
      overtimeHours: calculateDailyOvertime(weekPayload.entries, rules),
    },
    workRules: {
      breakMinutes: rules.breakMinutes,
      standardDailyHours: rules.standardDailyHours.toFixed(2),
    },
    hourlyRateCzk,
    ...(includeEntries ? { entries: weekPayload.entries } : {}),
  };
}

export async function handleWorkTrackRoutes(request, response, { pathName, url }) {
  if (request.method !== 'GET' || pathName !== '/api/work-summary') return false;

  const context = await getAuthContext(request, response);
  if (!context) return true;

  const requestedCabinet = String(url.searchParams.get('cabinet') || '').trim().toLowerCase();
  const managerCabinet = context.activeMembership?.role === 'MANAGER' && requestedCabinet !== 'employee';
  if (!managerCabinet && !hasEmployeeCabinetAccess(context)) {
    sendError(response, 403, 'Employee cabinet access is disabled');
    return true;
  }
  const payload = await runStoreRead({
    prisma: client => managerCabinet
      ? getManagerDashboard(client, context)
      : getEmployeeWeeklySummary(client, context, url.searchParams.get('weekStart'), url.searchParams.get('includeEntries') === '1'),
  });
  sendJson(response, 200, payload);
  return true;
}
