export const MANAGER_TIMESHEET_TAG = { type: 'WorkEntries', id: 'MANAGER_TIMESHEET' };

export function approvalComparisonTags(entries) {
  const ids = new Set(entries
    .filter(({ employeeId, date }) => employeeId && date)
    .map(({ employeeId, date }) => `comparison:${employeeId}:${date}`));
  return [...ids].map(id => ({ type: 'WeeklySubmissions', id }));
}

export function submissionComparisonTags(submission) {
  if (!submission?.employeeMembershipId) return [];
  const date = new Date(`${submission.weekStart}T00:00:00.000Z`);
  const end = new Date(`${submission.weekEnd}T00:00:00.000Z`);
  const days = [];
  // Empty days need a tag so a newly added manager cell refreshes the comparison.
  for (; date <= end; date.setUTCDate(date.getUTCDate() + 1)) {
    days.push({ employeeId: submission.employeeMembershipId, date: date.toISOString().slice(0, 10) });
  }
  return approvalComparisonTags(days);
}

export const WORK_TOTAL_TAGS = [
  { type: 'WorkEntries', id: 'SUMMARY' },
  { type: 'WorkEntries', id: 'PAYROLL' },
  MANAGER_TIMESHEET_TAG,
];

export const WORK_ENTRY_TAGS = [
  { type: 'WorkEntries', id: 'WEEK' },
  { type: 'WorkEntries', id: 'MONTH' },
  ...WORK_TOTAL_TAGS,
];

export const INVOICE_AFFECTING_TAGS = [
  ...WORK_ENTRY_TAGS,
  'InvoicePreview',
];

export const MANAGER_REVIEW_TAGS = [
  { type: 'WeeklySubmissions', id: 'LIST' },
  ...WORK_TOTAL_TAGS,
  { type: 'Employees', id: 'LIST' },
  'InvoicePreview',
];

export function withWorkEntry(entryId) {
  return entryId ? [...INVOICE_AFFECTING_TAGS, { type: 'WorkEntries', id: entryId }] : INVOICE_AFFECTING_TAGS;
}

export function withSubmission(submissionId, { notifications = false } = {}) {
  return [
    ...MANAGER_REVIEW_TAGS,
    ...(submissionId ? [{ type: 'WeeklySubmissions', id: submissionId }] : []),
    ...(notifications ? [{ type: 'Notifications', id: 'LIST' }] : []),
  ];
}
