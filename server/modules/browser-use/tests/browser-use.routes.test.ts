import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import browserUseRoutes, { BROWSER_USE_ERROR_CODES } from '@/modules/browser-use/browser-use.routes.js';

async function withBrowserUseServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/browser-use', browserUseRoutes);

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

async function postInput(baseUrl: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/api/browser-use/sessions/missing/input`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('input route rejects invalid wheel coordinates before calling the service', async () => {
  await withBrowserUseServer(async (baseUrl) => {
    const response = await postInput(baseUrl, { type: 'wheel', deltaX: 0, deltaY: 120, x: 10 });
    const payload = await response.json() as { error: { code: string; message: string; details?: unknown } };

    assert.equal(response.status, 400);
    assert.equal(payload.error.code, BROWSER_USE_ERROR_CODES.SESSION_INPUT_FAILED);
    assert.equal(payload.error.message, 'Invalid browser input.');
    assert.equal(payload.error.details, undefined);
  });
});

test('input route accepts wheel, navigate, and history actions and forwards them to the service', async () => {
  await withBrowserUseServer(async (baseUrl) => {
    for (const body of [
      { type: 'wheel', deltaX: 0, deltaY: 120, x: 10, y: 20 },
      { type: 'navigate', url: 'https://example.com' },
      { type: 'back' },
      { type: 'forward' },
      { type: 'reload' },
    ]) {
      const response = await postInput(baseUrl, body);
      const payload = await response.json() as { error: { message: string; details?: unknown } };

      assert.equal(response.status, 400);
      assert.equal(payload.error.message, 'Failed to send input to browser session.');
      assert.equal(payload.error.details, 'Browser session not found.');
    }
  });
});

test('input route rejects navigation with a blank URL', async () => {
  await withBrowserUseServer(async (baseUrl) => {
    const response = await postInput(baseUrl, { type: 'navigate', url: '   ' });
    const payload = await response.json() as { error: { message: string; details?: unknown } };

    assert.equal(response.status, 400);
    assert.equal(payload.error.message, 'Invalid browser input.');
    assert.equal(payload.error.details, undefined);
  });
});

test('screenshot route answers 404 with the screenshot error code for an unknown session', async () => {
  await withBrowserUseServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/browser-use/sessions/missing/screenshot`);
    const payload = await response.json() as { error: { code: string; details?: unknown } };

    assert.equal(response.status, 404);
    assert.equal(payload.error.code, BROWSER_USE_ERROR_CODES.SESSION_SCREENSHOT_FAILED);
    assert.equal(payload.error.details, 'Browser session not found.');
  });
});
