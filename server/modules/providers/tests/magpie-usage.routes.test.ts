import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test, { mock } from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import providerRouter from '@/modules/providers/provider.routes.js';
import { magpieUsageService } from '@/modules/providers/services/magpie-usage.service.js';
import type { MagpieUsagePeriod } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

test('Magpie route validates period and refresh before calling its service', async () => {
  const reader = mock.method(magpieUsageService, 'getUsage', async (period: MagpieUsagePeriod, refresh: boolean) => ({ available: true, period, refresh, providers: [] }));
  const app = express().use('/api/providers', providerRouter);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error instanceof AppError ? error.statusCode : 500).json({ success: false });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/providers/magpie/usage';
  try {
    for (const query of ['?period=all', '?period=today&period=7d', '?refresh=1', '?refresh=true&refresh=false']) {
      assert.equal((await fetch(base + query)).status, 400);
    }
    assert.equal(reader.mock.calls.length, 0);
    assert.equal((await fetch(base)).status, 200);
    assert.deepEqual(reader.mock.calls[0].arguments, ['today', false]);
    assert.equal((await fetch(base + '?period=30d&refresh=true')).status, 200);
    assert.deepEqual(reader.mock.calls[1].arguments, ['30d', true]);
  } finally {
    reader.mock.restore();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
