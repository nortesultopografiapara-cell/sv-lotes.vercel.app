/**
 * Testes do helper formatApiErrorMessage — Master SaaS.
 * npx tsx scripts/mandatory-format-api-error-message-tests.ts
 */

import assert from 'node:assert/strict';
import {
  formatApiErrorLogPayload,
  formatApiErrorMessage,
} from '../lib/formatApiErrorMessage';
import { fetchJsonWithTimeout } from '../lib/fetchJsonWithTimeout';

function testPrimitives(): void {
  assert.equal(formatApiErrorMessage('falhou'), 'falhou');
  assert.equal(formatApiErrorMessage(''), 'Falha inesperada. Tente novamente.');
  assert.equal(formatApiErrorMessage(null), 'Falha inesperada. Tente novamente.');
  assert.equal(formatApiErrorMessage(undefined, 'x'), 'x');
  assert.equal(formatApiErrorMessage(401), '401');
  console.log('OK testPrimitives');
}

function testErrorInstance(): void {
  assert.equal(formatApiErrorMessage(new Error('boom')), 'boom');
  console.log('OK testErrorInstance');
}

function testStructuredObjects(): void {
  assert.equal(
    formatApiErrorMessage({ message: 'Gateway offline' }),
    'Gateway offline',
  );
  assert.equal(
    formatApiErrorMessage({ error: { description: 'cliente inválido' } }),
    'cliente inválido',
  );
  assert.equal(
    formatApiErrorMessage({
      errors: [{ description: 'Não autenticado' }],
    }),
    'Não autenticado',
  );
  assert.equal(
    formatApiErrorMessage({ code: 'PGRST116', message: 'not found' }),
    'not found',
  );
  const msg = formatApiErrorMessage({ foo: 1, bar: 'ok' });
  assert.ok(!msg.includes('[object Object]'));
  assert.ok(msg.includes('foo=1'));
  console.log('OK testStructuredObjects');
}

function testNeverObjectObject(): void {
  const samples: unknown[] = [
    {},
    { error: {} },
    { nested: { deep: { x: 1 } } },
    [{ a: 1 }],
    Object.create(null),
  ];
  for (const sample of samples) {
    const msg = formatApiErrorMessage(sample, 'fallback');
    assert.notEqual(msg, '[object Object]');
    assert.ok(typeof msg === 'string' && msg.length > 0);
  }
  console.log('OK testNeverObjectObject');
}

function testSanitizeSecrets(): void {
  const msg = formatApiErrorMessage('Bearer abcdef123456 token leak');
  assert.ok(msg.includes('[REDACTED]'));
  assert.ok(!msg.includes('abcdef123456'));
  console.log('OK testSanitizeSecrets');
}

function testLogPayload(): void {
  const payload = formatApiErrorLogPayload(new Error('sync failed'), {
    status: 500,
    route: '/api/master/saas-cash/sync-asaas',
  });
  assert.equal(payload.message, 'sync failed');
  assert.equal(payload.status, 500);
  assert.equal(payload.route, '/api/master/saas-cash/sync-asaas');
  console.log('OK testLogPayload');
}

async function testFetchJsonWithTimeoutObjectError(): Promise<void> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: 'Asaas HTTP 401' } }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;

  try {
    const res = await fetchJsonWithTimeout('/api/master/saas-cash/sync-asaas', {
      method: 'POST',
    });
    assert.equal(res.ok, false);
    assert.ok(res.error);
    assert.ok(!String(res.error).includes('[object Object]'));
    assert.ok(String(res.error).includes('Asaas HTTP 401'));
  } finally {
    globalThis.fetch = originalFetch;
  }
  console.log('OK testFetchJsonWithTimeoutObjectError');
}

async function main() {
  testPrimitives();
  testErrorInstance();
  testStructuredObjects();
  testNeverObjectObject();
  testSanitizeSecrets();
  testLogPayload();
  await testFetchJsonWithTimeoutObjectError();
  console.log('ALL formatApiErrorMessage tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
