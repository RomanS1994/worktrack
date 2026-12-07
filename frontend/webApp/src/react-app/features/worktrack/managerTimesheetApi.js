import { baseApi } from '@shared/app/api/baseApi.js';
import { MANAGER_TIMESHEET_TAG, approvalComparisonTags } from './cacheTags.js';

export const managerTimesheetApi = baseApi.injectEndpoints({
  endpoints: builder => ({
    getManagerTimesheet: builder.query({
      query: month => ({ url: '/manager/timesheet', params: { month, compact: 1 } }),
      providesTags: [MANAGER_TIMESHEET_TAG],
    }),
    saveManagerTimesheetCell: builder.mutation({
      query: ({ employeeId, ...body }) => ({
        url: `/manager/timesheet/${employeeId}`,
        method: 'PUT',
        body,
      }),
      invalidatesTags: (_result, error, entry) =>
        error ? [] : [MANAGER_TIMESHEET_TAG, ...approvalComparisonTags([entry])],
    }),
    saveManagerTimesheetBulk: builder.mutation({
      query: entries => ({ url: '/manager/timesheet/bulk', method: 'PUT', body: { entries } }),
      invalidatesTags: (_result, error, entries) =>
        error ? [] : [MANAGER_TIMESHEET_TAG, ...approvalComparisonTags(entries)],
    }),
  }),
});

export const { useGetManagerTimesheetQuery, useSaveManagerTimesheetCellMutation, useSaveManagerTimesheetBulkMutation } = managerTimesheetApi;
