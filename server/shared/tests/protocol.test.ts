import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createEnvironmentDescriptor,
  SERVER_CAPABILITIES,
  WS_PROTOCOL_VERSION,
} from '../protocol.js';

test('environment descriptor reports the running version and wire protocol', () => {
  const descriptor = createEnvironmentDescriptor('1.2.3');

  assert.equal(descriptor.name, 'cloudcli');
  assert.equal(descriptor.version, '1.2.3');
  assert.equal(descriptor.protocolVersion, WS_PROTOCOL_VERSION);
  assert.deepEqual(descriptor.capabilities, [...SERVER_CAPABILITIES]);
  assert.match(descriptor.serverTime, /^\d{4}-\d{2}-\d{2}T/);
});

test('the descriptor reports an unknown version as null rather than guessing', () => {
  assert.equal(createEnvironmentDescriptor(null).version, null);
});
