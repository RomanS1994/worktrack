import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { sendJson } from '../lib/http.js';
import {
  attachRequestDiagnostics,
  recordRequestHandlerStart,
  recordRequestStreamReady,
  startRequestPhase,
} from '../lib/request-diagnostics.js';

class FakeResponse extends EventEmitter {
  constructor() {
    super();
    this.statusCode = 200;
    this.headers = new Map();
  }

  setHeader(name, value) {
    this.headers.set(name.toLowerCase(), value);
  }

  getHeader(name) {
    return this.headers.get(name.toLowerCase());
  }

  writeHead(statusCode) {
    this.statusCode = statusCode;
  }

  end(body) {
    this.body = body;
    this.emit('finish');
  }
}

function collectMetrics(target) {
  return {
    info(line) {
      assert.match(line, /^\[http-metrics\] [{].*[}]$/);
      target.push(JSON.parse(line.slice('[http-metrics] '.length)));
    },
  };
}

test('logs failed requests without query strings or request secrets', () => {
  const response = new FakeResponse();
  const messages = [];
  const logger = {
    warn(message) { messages.push(message); },
    error(message) { messages.push(message); },
  };
  const request = {
    method: 'GET',
    url: '/api/manager/employees?token=secret&company=private',
  };

  attachRequestDiagnostics(request, response, logger);
  response.statusCode = 403;
  response.emit('finish');

  assert.equal(typeof response.getHeader('x-request-id'), 'string');
  assert.equal(messages.length, 1);
  assert.match(messages[0], /GET \/api\/manager\/employees -> 403$/);
  assert.doesNotMatch(messages[0], /secret|private|token=/);
});

test('samples response bytes and phase timings without dynamic paths or payloads', () => {
  const response = new FakeResponse();
  const metrics = [];
  const logger = collectMetrics(metrics);
  const request = { method: 'GET', url: '/api/manager/submissions/private-id?token=secret' };
  const requestId = attachRequestDiagnostics(request, response, logger, { sampleRate: 1 });
  recordRequestHandlerStart(response);
  const endAuth = startRequestPhase(response, 'authMs');
  endAuth();

  sendJson(response, 200, { name: 'Роман' });

  assert.equal(metrics.length, 1);
  const [event] = metrics;
  assert.equal(event.event, 'request-finish');
  assert.equal(event.requestId, requestId);
  assert.equal(event.route, '/api/manager/submissions/:id');
  assert.equal(event.responseBytes, Buffer.byteLength(response.body));
  assert.equal(event.statusCode, 200);
  for (const phase of ['durationMs', 'authMs', 'handlerMs', 'serviceMs', 'serializationMs']) {
    assert.ok(Number.isFinite(event[phase]) && event[phase] >= 0);
  }
  assert.doesNotMatch(JSON.stringify(event), /private-id|secret|Роман/);
});

test('keeps unknown paths and dynamic segments out of failure logs', () => {
  const messages = [];
  const logger = { warn(message) { messages.push(message); } };
  for (const url of ['/sixty/private-id', '/api/manager/submissions/private-id']) {
    const response = new FakeResponse();
    attachRequestDiagnostics({ method: 'GET', url }, response, logger, { sampleRate: 0 });
    response.writeHead(404);
    response.emit('finish');
  }

  assert.match(messages[0], /GET unclassified -> 404$/);
  assert.match(messages[1], /GET \/api\/manager\/submissions\/:id -> 404$/);
  assert.doesNotMatch(messages.join('\n'), /private-id/);
});

test('counts stream readiness and closure separately from normal responses', () => {
  const response = new FakeResponse();
  const metrics = [];
  const logger = collectMetrics(metrics);
  attachRequestDiagnostics({ method: 'GET', url: '/api/chat/stream' }, response, logger, { sampleRate: 1 });

  recordRequestStreamReady(response);
  response.emit('finish');
  response.emit('close');

  assert.deepEqual(metrics.map(event => event.event), ['stream-ready', 'stream-close']);
  assert.ok(metrics[0].readyMs >= 0);
  assert.ok(metrics[1].streamMs >= 0);
});

test('does not log successful responses', () => {
  const response = new FakeResponse();
  const messages = [];
  const logger = {
    warn(message) { messages.push(message); },
    error(message) { messages.push(message); },
  };

  attachRequestDiagnostics({ method: 'GET', url: '/api/health' }, response, logger);
  response.statusCode = 200;
  response.emit('finish');

  assert.deepEqual(messages, []);
});
