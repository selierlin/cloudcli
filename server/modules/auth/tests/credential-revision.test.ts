import assert from 'node:assert/strict';
import test from 'node:test';

import { isTokenRevisionCurrent } from '../credential-revision.js';

test('accepts a token issued under the current revision', () => {
  assert.equal(isTokenRevisionCurrent(3, 3), true);
  assert.equal(isTokenRevisionCurrent('4', 4), true);
});

test('rejects a token issued before the latest bump', () => {
  assert.equal(isTokenRevisionCurrent(2, 3), false);
});

test('treats tokens without a revision claim as revision 0', () => {
  assert.equal(isTokenRevisionCurrent(undefined, 1), false);
  assert.equal(isTokenRevisionCurrent(null, 1), false);
});

test('fails closed when the user revision is missing', () => {
  assert.equal(isTokenRevisionCurrent(1, undefined), false);
});
