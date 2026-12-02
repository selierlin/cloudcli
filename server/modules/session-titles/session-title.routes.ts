import express, { type Request, type Response } from 'express';

import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { sessionTitleService } from './session-title.service.js';

const router = express.Router();

/** Matches the provider routes' session-id contract, including provider-native ids. */
const SESSION_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,120}$/;

const readSessionId = (value: unknown): string => {
  if (typeof value !== 'string' || !SESSION_ID_PATTERN.test(value.trim())) {
    throw new AppError('Invalid sessionId.', {
      code: 'INVALID_SESSION_ID',
      statusCode: 400,
    });
  }

  return value.trim();
};

/**
 * Manual "regenerate title" entry point, used by the session options menu.
 *
 * A user-initiated regeneration ignores the automatic failure budget and may
 * replace an earlier AI draft; it still refuses to overwrite a manual rename
 * or a Claude-authored title. The service result is returned as-is so the
 * client can distinguish generated / skipped / failed.
 */
router.post(
  '/sessions/:sessionId/title/generate',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = readSessionId(req.params.sessionId);
    const result = await sessionTitleService.generateForSession(sessionId, { force: true });
    res.json(createApiSuccessResponse(result));
  }),
);

export default router;
