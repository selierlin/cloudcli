import { query } from '@anthropic-ai/claude-agent-sdk';

import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import type { AnyRecord } from '@/shared/types.js';
import { errorMessage, resolveSessionTitleGenerationCwd } from '@/shared/utils.js';

/**
 * How long one title query may run before it is aborted.
 *
 * This is a background nicety, not part of a chat turn: a slow or rate-limited
 * Claude must never hold the run-settled listener or a manual request open.
 */
const TITLE_GENERATION_TIMEOUT_MS = 20_000;

/**
 * Standalone system prompt for the title query.
 *
 * Deliberately not the `claude_code` preset: the preset ships the whole coding
 * agent prompt (tools, workspace rules), which would add thousands of input
 * tokens to every title. A plain prompt plus an empty tool set keeps the call
 * small and read-only.
 */
const TITLE_SYSTEM_PROMPT = [
  'You write concise conversation titles.',
  'Reply with exactly one line: at most 12 words, or at most 20 Chinese characters.',
  'Match the language of the conversation.',
  'Do not use quotes, markdown, a trailing period, or any explanation.',
].join(' ');

/**
 * Builds the one user message the title query sees.
 *
 * Only the opening exchange is sent. The title should describe what the
 * conversation is about, and the first user prompt plus the first assistant
 * reply carries that far more cheaply than a full transcript.
 */
function buildPrompt(userPrompt: string, assistantReply: string): string {
  return [
    'Write a title for this conversation.',
    '',
    'First user message:',
    userPrompt,
    '',
    'First assistant reply:',
    assistantReply,
  ].join('\n');
}

/**
 * The SDK query entry point, injectable so tests can inspect the options the
 * client sends without spawning a Claude process.
 */
type SessionTitleQuery = (params: {
  prompt: string;
  options: AnyRecord;
}) => AsyncIterable<AnyRecord>;

/**
 * Runs one ephemeral Claude query and returns the model's raw title suggestion.
 *
 * Used only by the session-titles service. The query is entirely detached from
 * the app's sessions: it does not resume or fork a conversation, it never
 * persists (`persistSession: false`), it has no tools, and it runs in the
 * generator's fixed temporary directory. Those four properties are what keep
 * title drafting from appearing as a session in the sidebar. Returns null when
 * Claude cannot be reached, the query times out, or the reply carries no text.
 */
export async function generateSessionTitleWithClaude(
  input: {
    userPrompt: string;
    assistantReply: string;
    signal?: AbortSignal;
  },
  createQuery: SessionTitleQuery = query as unknown as SessionTitleQuery,
): Promise<string | null> {
  const abortController = new AbortController();
  const onAbort = () => abortController.abort();

  if (input.signal?.aborted) {
    abortController.abort();
  } else {
    input.signal?.addEventListener('abort', onAbort);
  }

  const timer = setTimeout(() => abortController.abort(), TITLE_GENERATION_TIMEOUT_MS);

  try {
    const queryInstance = createQuery({
      prompt: buildPrompt(input.userPrompt, input.assistantReply),
      options: {
        abortController,
        cwd: resolveSessionTitleGenerationCwd(),
        persistSession: false,
        tools: [],
        allowedTools: [],
        permissionMode: 'dontAsk',
        // Load user settings: authentication and model routing live in the
        // `env` block of `~/.claude/settings.json`, and the daemon process
        // itself usually carries no ANTHROPIC_* variables. Without this source
        // the CLI answers "Not logged in". Project settings are still ignored
        // because the cwd is the generator's empty temporary directory, and
        // `strictMcpConfig` keeps every MCP server out.
        settingSources: ['user'],
        strictMcpConfig: true,
        maxTurns: 1,
        systemPrompt: TITLE_SYSTEM_PROMPT,
        pathToClaudeCodeExecutable: resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH),
      },
    });

    for await (const message of queryInstance) {
      const record = message as unknown as AnyRecord;
      if (record.type !== 'result') {
        continue;
      }

      // A "success" result can still carry `is_error: true` with an error
      // message in `result` (for example "Not logged in · Please run /login").
      // That text must never become a session title, and the streamed
      // assistant text is not a safer fallback: when the CLI fails to
      // authenticate it emits the same sentence as ordinary assistant text.
      if (
        record.subtype !== 'success'
        || record.is_error === true
        || typeof record.result !== 'string'
      ) {
        return null;
      }

      return record.result.trim() || null;
    }

    return null;
  } catch (error) {
    console.warn('[SessionTitles] Claude title query failed:', errorMessage(error));
    return null;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onAbort);
  }
}
