import express from 'express';
import type { Response } from 'express';

import { browserUseService } from '@/modules/browser-use/browser-use.service.js';

const router = express.Router();

/**
 * Stable machine-readable error codes for the browser-use API.
 *
 * The server always replies with the structured envelope used by AppError
 * (`{ success: false, error: { code, message, details } }`). Clients map
 * `code` to localized copy; `message` is an English fallback and `details`
 * may carry the underlying error text for diagnostics.
 */
export const BROWSER_USE_ERROR_CODES = {
  STATUS_LOAD_FAILED: 'BROWSER_USE_STATUS_LOAD_FAILED',
  RUNTIME_INSTALL_FAILED: 'BROWSER_USE_RUNTIME_INSTALL_FAILED',
  SESSIONS_LOAD_FAILED: 'BROWSER_USE_SESSIONS_LOAD_FAILED',
  SESSION_STOP_FAILED: 'BROWSER_USE_SESSION_STOP_FAILED',
  SESSION_DELETE_FAILED: 'BROWSER_USE_SESSION_DELETE_FAILED',
  SESSION_INPUT_FAILED: 'BROWSER_USE_SESSION_INPUT_FAILED',
  SESSION_SCREENSHOT_FAILED: 'BROWSER_USE_SESSION_SCREENSHOT_FAILED',
} as const;

function sendError(
  res: Response,
  statusCode: number,
  code: string,
  message: string,
  details?: unknown,
): void {
  res.status(statusCode).json({
    success: false,
    error: {
      code,
      message,
      details,
    },
  });
}

function readParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] || '' : value || '';
}

function readUserInput(
  body: Record<string, unknown>,
): Parameters<typeof browserUseService.userInput>[1] | null {
  const isFiniteNumber = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value);

  if (body.type === 'click') {
    return isFiniteNumber(body.x) && isFiniteNumber(body.y)
      ? { type: 'click', x: body.x, y: body.y }
      : null;
  }
  if (body.type === 'text') {
    return typeof body.text === 'string' && body.text.length > 0 && body.text.length <= 2000
      ? { type: 'text', text: body.text }
      : null;
  }
  if (body.type === 'key') {
    return typeof body.key === 'string' && body.key.length > 0 && body.key.length <= 32
      ? { type: 'key', key: body.key }
      : null;
  }
  if (body.type === 'wheel') {
    if (!isFiniteNumber(body.deltaX) || !isFiniteNumber(body.deltaY)) {
      return null;
    }
    const hasPoint = body.x !== undefined || body.y !== undefined;
    if (hasPoint && (!isFiniteNumber(body.x) || !isFiniteNumber(body.y))) {
      return null;
    }
    return {
      type: 'wheel',
      deltaX: body.deltaX,
      deltaY: body.deltaY,
      ...(hasPoint ? { x: body.x as number, y: body.y as number } : {}),
    };
  }
  if (body.type === 'navigate') {
    return typeof body.url === 'string' && body.url.trim() !== '' && body.url.length <= 2048
      ? { type: 'navigate', url: body.url }
      : null;
  }
  if (body.type === 'back' || body.type === 'forward' || body.type === 'reload') {
    return { type: body.type };
  }
  return null;
}

router.get('/status', async (_req, res) => {
  try {
    res.json({ success: true, data: await browserUseService.getStatus() });
  } catch (error) {
    sendError(
      res,
      500,
      BROWSER_USE_ERROR_CODES.STATUS_LOAD_FAILED,
      'Failed to load Browser status.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.post('/runtime/install', async (_req, res) => {
  try {
    const result = await browserUseService.installRuntime();
    if (result.success) {
      res.json({ success: true, data: result });
      return;
    }
    sendError(
      res,
      500,
      BROWSER_USE_ERROR_CODES.RUNTIME_INSTALL_FAILED,
      'Failed to install Browser runtime.',
      result.message,
    );
  } catch (error) {
    sendError(
      res,
      500,
      BROWSER_USE_ERROR_CODES.RUNTIME_INSTALL_FAILED,
      'Failed to install Browser runtime.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.get('/sessions', async (_req, res) => {
  try {
    res.json({ success: true, data: { sessions: await browserUseService.listSessions() } });
  } catch (error) {
    sendError(
      res,
      401,
      BROWSER_USE_ERROR_CODES.SESSIONS_LOAD_FAILED,
      'Failed to list browser sessions.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.post('/sessions/:sessionId/stop', async (req, res) => {
  try {
    const result = await browserUseService.stopSession(readParam(req.params.sessionId));
    res.json({ success: true, data: result });
  } catch (error) {
    sendError(
      res,
      400,
      BROWSER_USE_ERROR_CODES.SESSION_STOP_FAILED,
      'Failed to stop browser session.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.get('/sessions/:sessionId/screenshot', async (req, res) => {
  try {
    const { data, version } = await browserUseService.getSessionScreenshot(readParam(req.params.sessionId));
    const etag = `"browser-use-${version}"`;
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Length', String(data.length));
    res.end(data);
  } catch (error) {
    sendError(
      res,
      404,
      BROWSER_USE_ERROR_CODES.SESSION_SCREENSHOT_FAILED,
      'Failed to load browser screenshot.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.post('/sessions/:sessionId/input', async (req, res) => {
  try {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const input = readUserInput(body);
    if (!input) {
      sendError(res, 400, BROWSER_USE_ERROR_CODES.SESSION_INPUT_FAILED, 'Invalid browser input.');
      return;
    }
    const session = await browserUseService.userInput(readParam(req.params.sessionId), input);
    res.json({ success: true, data: { session } });
  } catch (error) {
    sendError(
      res,
      400,
      BROWSER_USE_ERROR_CODES.SESSION_INPUT_FAILED,
      'Failed to send input to browser session.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.delete('/sessions/:sessionId', async (req, res) => {
  try {
    const result = await browserUseService.deleteSession(readParam(req.params.sessionId));
    res.json({ success: true, data: result });
  } catch (error) {
    sendError(
      res,
      400,
      BROWSER_USE_ERROR_CODES.SESSION_DELETE_FAILED,
      'Failed to delete browser session.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

export default router;
