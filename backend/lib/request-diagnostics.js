import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const requestMetrics = new WeakMap();
const knownMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']);
const routeTemplates = [
  '/api/health', '/api/me', '/api/me/profile', '/api/me/password',
  '/api/auth/login', '/api/auth/logout', '/api/auth/refresh',
  '/api/auth/register', '/api/auth/register-company',
  '/api/manager/employees', '/api/manager/employees/deleted',
  '/api/manager/employees/:id', '/api/manager/employees/:id/reset-password',
  '/api/manager/employees/:id/restore',
  '/api/manager/timesheet', '/api/manager/timesheet/bulk', '/api/manager/timesheet/:id',
  '/api/manager/submissions', '/api/manager/submissions/:id',
  '/api/manager/submissions/:id/approve', '/api/manager/submissions/:id/reject',
  '/api/manager/submissions/:id/reopen', '/api/manager/submissions/:id/clear',
  '/api/manager/work-entries/:id', '/api/work-entries', '/api/work-entries/month',
  '/api/work-entries/:id', '/api/weekly-submissions',
  '/api/work-summary', '/api/monthly-hours', '/api/manager/payroll',
  '/api/manager/advances', '/api/manager/advances/:id', '/api/advances',
  '/api/manager/expenses', '/api/manager/expenses/:id', '/api/manager/expenses/:id/receipt',
  '/api/invoices', '/api/invoices/preview', '/api/invoices/:id',
  '/api/invoices/:id/cancel', '/api/invoices/:id/history', '/api/invoices/:id/pdf',
  '/api/invoices/:id/send', '/api/manager/invoices', '/api/manager/invoices/:id',
  '/api/manager/invoices/:id/history', '/api/manager/invoices/:id/paid',
  '/api/manager/invoices/:id/pdf', '/api/manager/invoices/:id/viewed',
  '/api/chat/attachments', '/api/chat/attachments/:id', '/api/chat/members',
  '/api/chat/messages', '/api/chat/messages/:id', '/api/chat/messages/:id/context',
  '/api/chat/presence', '/api/chat/reactions', '/api/chat/read', '/api/chat/read-states',
  '/api/chat/rooms', '/api/chat/stream', '/api/chat/summary', '/api/chat/typing',
  '/api/notifications', '/api/notifications/summary', '/api/notifications/push-settings',
  '/api/notifications/push-subscription', '/api/notifications/read-all', '/api/notifications/:id/read',
  '/api/projects', '/api/projects/:id', '/api/projects/:id/deactivate', '/api/default-project',
  '/api/employee-finance/pdf', '/api/work-rules', '/api/tax-information',
  '/api/company-billing', '/api/company-settings', '/api/company-subscription',
  '/api/company-subscription/invoices', '/api/company-subscription/invoices/:id/request-review',
  '/api/platform/admin/overview', '/api/platform/admin/companies', '/api/platform/admin/companies/:id',
  '/api/platform/admin/companies/:id/subscription', '/api/platform/subscription-payments',
  '/api/platform/subscription-payments/:id/confirm', '/api/platform/subscription-payments/:id/reject',
  '/api/avatars/:id/:hash',
];
const staticRoutes = new Set(routeTemplates.filter(route => !route.includes(':')));
const dynamicRoutes = routeTemplates.filter(route => route.includes(':')).map(route => [
  new RegExp(`^${route.replaceAll(/:[a-z]+/g, '[^/]+')}$`),
  route,
]);

function safePathname(value) {
  try {
    return new URL(value || '/', 'http://localhost').pathname;
  } catch {
    return '/';
  }
}

function routeForUrl(url) {
  const pathname = safePathname(url);
  if (staticRoutes.has(pathname)) return pathname;
  return dynamicRoutes.find(([pattern]) => pattern.test(pathname))?.[1] || 'unclassified';
}

function roundedMs(value) {
  return value == null ? null : Math.round(value * 100) / 100;
}

function logMetrics(logger, event) {
  logger.info(`[http-metrics] ${JSON.stringify(event)}`);
}

export function attachRequestDiagnostics(
  request,
  response,
  logger = console,
  { sampleRate = Number(process.env.HTTP_DIAGNOSTICS_SAMPLE_RATE || 0) } = {},
) {
  const requestId = randomUUID();
  const requestMethod = String(request?.method || '').toUpperCase();
  const method = knownMethods.has(requestMethod) ? requestMethod : 'UNKNOWN';
  const route = routeForUrl(request?.url);
  const sampled = sampleRate > 0 && sampleRate <= 1 && Math.random() < sampleRate;

  response.setHeader('X-Request-ID', requestId);

  if (sampled) {
    const metrics = {
      requestId,
      method,
      route,
      startedAt: performance.now(),
      logger,
    };
    requestMetrics.set(response, metrics);
    response.once('close', () => {
      if (metrics.streamReadyAt != null) {
        logMetrics(logger, {
          event: 'stream-close',
          requestId,
          method,
          route,
          streamMs: roundedMs(performance.now() - metrics.streamReadyAt),
        });
      }
    });
  }

  response.once('finish', () => {
    const statusCode = Number(response.statusCode || 0);
    if (statusCode >= 400) {
      const log = statusCode >= 500 ? logger.error : logger.warn;
      log.call(logger, `[http] ${requestId} ${method} ${route} -> ${statusCode}`);
    }

    const metrics = requestMetrics.get(response);
    if (!metrics || metrics.streamReadyAt != null) return;
    const serviceMs = metrics.handlerMs == null ? null : Math.max(
      0,
      metrics.handlerMs - (metrics.authMs ?? 0) - (metrics.serializationMs ?? 0),
    );

    logMetrics(logger, {
      event: 'request-finish',
      requestId,
      method,
      route,
      statusCode,
      durationMs: roundedMs(performance.now() - metrics.startedAt),
      authMs: roundedMs(metrics.authMs),
      handlerMs: roundedMs(metrics.handlerMs),
      serviceMs: roundedMs(serviceMs),
      serializationMs: roundedMs(metrics.serializationMs),
      responseBytes: statusCode === 204 || statusCode === 304 || method === 'HEAD'
        ? 0
        : metrics.responseBytes ?? null,
    });
  });

  return requestId;
}

export function recordRequestHandlerStart(response) {
  const metrics = requestMetrics.get(response);
  if (metrics) metrics.handlerStartedAt = performance.now();
}

export function startRequestPhase(response, phase) {
  const metrics = requestMetrics.get(response);
  if (!metrics) return undefined;

  const start = performance.now();
  return () => {
    metrics[phase] = (metrics[phase] ?? 0) + performance.now() - start;
  };
}

export function recordRequestResponse(response, body) {
  const metrics = requestMetrics.get(response);
  if (!metrics) return;

  if (metrics.handlerStartedAt != null) {
    metrics.handlerMs = performance.now() - metrics.handlerStartedAt;
  }
  metrics.responseBytes = typeof body === 'string' ? Buffer.byteLength(body) : body?.byteLength ?? 0;
}

export function recordRequestStreamReady(response) {
  const metrics = requestMetrics.get(response);
  if (!metrics) return;

  metrics.streamReadyAt = performance.now();
  logMetrics(metrics.logger, {
    event: 'stream-ready',
    requestId: metrics.requestId,
    method: metrics.method,
    route: metrics.route,
    statusCode: Number(response.statusCode || 0),
    readyMs: roundedMs(metrics.streamReadyAt - metrics.startedAt),
    authMs: roundedMs(metrics.authMs),
  });
}
