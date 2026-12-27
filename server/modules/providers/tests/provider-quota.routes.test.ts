import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test, { mock } from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import providerRouter from '@/modules/providers/provider.routes.js';
import { providerQuotaService } from '@/modules/providers/services/provider-quota.service.js';
import type { LLMProvider } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

test('quota route validates refresh before calling its service and forwards the flag', async () => {
  const reader = mock.method(providerQuotaService, 'getProviderQuota', async (_provider: LLMProvider, _refresh: boolean) => null);
  const app = express().use('/api/providers', providerRouter);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error instanceof AppError ? error.statusCode : 500).json({ success: false });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/providers/codex/quota';
  try {
    for (const query of ['?refresh=1', '?refresh=true&refresh=false']) {
      assert.equal((await fetch(base + query)).status, 400);
    }
    assert.equal(reader.mock.calls.length, 0);
    assert.equal((await fetch(base)).status, 200);
    assert.deepEqual(reader.mock.calls[0].arguments, ['codex', false]);
    assert.equal((await fetch(base + '?refresh=true')).status, 200);
    assert.deepEqual(reader.mock.calls[1].arguments, ['codex', true]);
  } finally {
    reader.mock.restore();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
