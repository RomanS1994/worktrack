import { getManagerDashboardPayroll } from './manager-payroll.js';
import { getWeekRange, serializeWeek } from './week-utils.js';

const DASHBOARD_USER_SELECT = {
  email: true,
  firstName: true,
  lastName: true,
  name: true,
};
const DASHBOARD_SUBMISSION_SELECT = {
  status: true,
  submittedAt: true,
  reviewedAt: true,
  rejectionReason: true,
};

function employeeName(user) {
  const fullName = [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim();
  return fullName || user?.name || user?.email || 'Employee';
}

function serializeSubmissionStatus(submission) {
  if (!submission) return 'NOT_SUBMITTED';
  return submission.status || 'NOT_SUBMITTED';
}

export async function getManagerDashboard(client, context, now = new Date()) {
  const membership = context?.activeMembership;
  if (!membership || membership.role !== 'MANAGER' || membership.status === 'INACTIVE') {
    throw new Error('Manager access is required');
  }

  const range = getWeekRange(now);
  const week = serializeWeek(range);
  const [payroll, activeProjectCount, pendingSubmissions, employees] = await Promise.all([
    getManagerDashboardPayroll(client, context, now.toISOString().slice(0, 10)),
    client.project.count({
      where: {
        companyId: membership.companyId,
        isActive: true,
      },
    }),
    client.weeklySubmission.count({
      where: {
        companyId: membership.companyId,
        employeeMembershipId: { not: membership.id },
        status: 'SUBMITTED',
      },
    }),
    client.companyMembership.findMany({
      where: {
        companyId: membership.companyId,
        status: 'ACTIVE',
        deletedAt: null,
        user: { is: { deletedAt: null } },
      },
      select: {
        id: true,
        user: { select: DASHBOARD_USER_SELECT },
        weeklySubmissions: {
          where: { weekStart: range.weekStart },
          select: DASHBOARD_SUBMISSION_SELECT,
          orderBy: { updatedAt: 'desc' },
          take: 1,
        },
      },
      orderBy: { createdAt: 'asc' },
    }),
  ]);

  const employeeStatuses = employees.map(employee => {
    const submission = employee.weeklySubmissions?.[0] || null;
    return {
      id: employee.id,
      name: employeeName(employee.user),
      email: employee.user?.email || '',
      status: serializeSubmissionStatus(submission),
      submittedAt: submission?.submittedAt?.toISOString?.() || '',
      reviewedAt: submission?.reviewedAt?.toISOString?.() || '',
      rejectionReason: submission?.rejectionReason || '',
    };
  });

  const notSubmitted = employeeStatuses.filter(item => item.status === 'NOT_SUBMITTED');
  const needsChanges = employeeStatuses.filter(item => item.status === 'REJECTED');
  const submitted = employeeStatuses.filter(item => item.status === 'SUBMITTED');
  const approved = employeeStatuses.filter(item => item.status === 'APPROVED');
  const ownStatus = employeeStatuses.find(item => item.id === membership.id) || null;
  const { ownSummary } = payroll;
  const ownSalaryCzk = (Number(ownSummary.confirmedSalaryCzk) + Number(ownSummary.predictedSalaryCzk)).toFixed(2);

  return {
    role: 'MANAGER',
    company: payroll.company,
    week,
    period: payroll.period,
    self: {
      status: ownStatus?.status || 'NOT_SUBMITTED',
      submittedAt: ownStatus?.submittedAt || '',
      reviewedAt: ownStatus?.reviewedAt || '',
      rejectionReason: ownStatus?.rejectionReason || '',
      totalHours: ownSummary.totalHours,
      approvedHours: ownSummary.approvedHours,
      pendingHours: ownSummary.pendingHours,
      salaryCzk: ownSalaryCzk,
    },
    summary: {
      employeeCount: employees.length,
      activeProjectCount,
      pendingSubmissions,
      approvedHours: payroll.summary.approvedHours,
      pendingHours: payroll.summary.pendingHours,
      confirmedSalaryCzk: payroll.summary.confirmedSalaryCzk,
      predictedSalaryCzk: payroll.summary.predictedSalaryCzk,
      notSubmittedCount: notSubmitted.length,
      needsChangesCount: needsChanges.length,
    },
    team: {
      notSubmitted,
      needsChanges,
      submitted,
      approved,
    },
  };
}
