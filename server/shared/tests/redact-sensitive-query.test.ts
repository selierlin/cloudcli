import assert from 'node:assert/strict';
import test from 'node:test';

import { redactSensitiveQuery } from '../utils.js';

test('masks the token query parameter', () => {
  assert.equal(
    redactSensitiveQuery('/api/events?token=secret.jwt.value&stream=1'),
    '/api/events?token=REDACTED&stream=1'
  );
});

test('leaves URLs without a query string untouched', () => {
  assert.equal(redactSensitiveQuery('/api/sessions'), '/api/sessions');
});

test('leaves query strings without a token untouched', () => {
  assert.equal(redactSensitiveQuery('/api/sessions?limit=20'), '/api/sessions?limit=20');
});

test('collapses repeated token parameters into one masked value', () => {
  assert.equal(
    redactSensitiveQuery('/api/events?token=a&token=b'),
    '/api/events?token=REDACTED'
  );
});
