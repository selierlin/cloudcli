import assert from 'node:assert/strict';
import test from 'node:test';

import { createLoginRateLimiter } from '../login-rate-limit.js';

function setup() {
  let now = 0;
  const limiter = createLoginRateLimiter({
    maxFailures: 3,
    windowMs: 1000,
    lockoutMs: 5000,
    now: () => now,
  });
  return {
    limiter,
    advance(ms: number) {
      now += ms;
    },
  };
}

test('blocks a key only after the failure limit is reached', () => {
  const { limiter } = setup();

  limiter.recordFailure('1.2.3.4');
  limiter.recordFailure('1.2.3.4');
  assert.equal(limiter.isBlocked('1.2.3.4'), false);

  limiter.recordFailure('1.2.3.4');
  assert.equal(limiter.isBlocked('1.2.3.4'), true);
});

test('a successful login clears the failure count', () => {
  const { limiter } = setup();

  limiter.recordFailure('1.2.3.4');
  limiter.recordFailure('1.2.3.4');
  limiter.reset('1.2.3.4');
  limiter.recordFailure('1.2.3.4');

  assert.equal(limiter.isBlocked('1.2.3.4'), false);
});

test('failures outside the window do not accumulate', () => {
  const { limiter, advance } = setup();

  limiter.recordFailure('1.2.3.4');
  limiter.recordFailure('1.2.3.4');
  advance(1000);
  limiter.recordFailure('1.2.3.4');

  assert.equal(limiter.isBlocked('1.2.3.4'), false);
});

test('a blocked key recovers after the lockout expires', () => {
  const { limiter, advance } = setup();

  limiter.recordFailure('1.2.3.4');
  limiter.recordFailure('1.2.3.4');
  limiter.recordFailure('1.2.3.4');
  assert.equal(limiter.isBlocked('1.2.3.4'), true);
  assert.ok(limiter.retryAfterSeconds('1.2.3.4') > 0);

  advance(5000);
  assert.equal(limiter.isBlocked('1.2.3.4'), false);
  assert.equal(limiter.retryAfterSeconds('1.2.3.4'), 0);
});

test('keys are independent', () => {
  const { limiter } = setup();

  limiter.recordFailure('1.2.3.4');
  limiter.recordFailure('1.2.3.4');
  limiter.recordFailure('1.2.3.4');

  assert.equal(limiter.isBlocked('1.2.3.4'), true);
  assert.equal(limiter.isBlocked('5.6.7.8'), false);
});
