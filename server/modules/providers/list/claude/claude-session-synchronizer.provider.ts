import os from 'node:os';
import path from 'node:path';
import { open, readFile } from 'node:fs/promises';

import { sessionsDb } from '@/modules/database/index.js';
import {
  buildLookupMap,
  extractFirstValidJsonlData,
  findFilesRecursivelyCreatedAfter,
  isSessionTitleGenerationCwd,
  normalizeSessionName,
  readFileTimestamps,
} from '@/shared/utils.js';
import type { IProviderSessionSynchronizer, SessionFileSyncResult } from '@/shared/interfaces.js';
import type { SessionNameSource } from '@/shared/types.js';

type ParsedSession = {
  sessionId: string;
  projectPath: string;
  sessionName?: string;
  sessionNameSource?: SessionNameSource;
  /**
   * Timestamp of the newest main-line conversation event, or null when the
   * transcript has none yet. Derived from the transcript content, unlike the
   * file mtime `readFileTimestamps` reports.
   */
  contentUpdatedAt?: string | null;
};

type ClaudeTitleMetadata = {
  name: string;
  source: SessionNameSource;
  /** The newest `last-prompt` value, retained for legacy title matching. */
  lastPrompt?: string;
};

type BackfillNameSourceResult = {
  sessionId: string;
  providerSessionId: string;
  previousName: string | null;
  nextName: string | null;
  source: SessionNameSource | null;
  action:
    | 'updated'
    | 'source_only'
    | 'skipped_ambiguous'
    | 'skipped_missing_transcript'
    | 'skipped_no_ai_or_custom_title';
};

// How much of a transcript's end is searched for Claude's title rows.
const PROVIDER_TITLE_TAIL_BYTES = 2 * 1024 * 1024;

// How much of a transcript's end is searched for the last turn. The search
// stops at the first turn it meets from the end, so this bounds the rare case
// of a long run of rows that are not turns.
const LAST_TURN_TAIL_BYTES = 512 * 1024;

/**
 * Reads the end of a transcript as whole rows, or undefined when the file is
 * missing or unreadable. A transcript shorter than `tailBytes` is read in full.
 */
async function readTranscriptTail(filePath: string, tailBytes: number): Promise<string | undefined> {
  try {
    const handle = await open(filePath, 'r');
    try {
      const { size } = await handle.stat();
      // One byte more than the tail: when that byte is a line break, the tail
      // starts on a whole row, and the cut below keeps it.
      const start = Math.max(0, size - tailBytes - 1);
      const buffer = Buffer.alloc(size - start);
      await handle.read(buffer, 0, buffer.length, start);
      const content = buffer.toString('utf8');
      // Drop what is left of the row the read started in.
      return start > 0 ? content.slice(content.indexOf('\n') + 1) : content;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * Session indexer for Claude transcript artifacts.
 */
export class ClaudeSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'claude' as const;
  private readonly claudeHome = path.join(os.homedir(), '.claude');

  /**
   * Returns true when a JSONL file is a subagent transcript or tool result
   * rather than a top-level session.
   *
   * Claude stores subagent transcripts under a `subagents/` directory and
   * tool results under a `tool-results/` directory, e.g.
   * `~/.claude/projects/<encoded-cwd>/<session-id>/subagents/agent-<id>.jsonl`.
   * Those files repeat the parent session's `sessionId`, so indexing them as
   * standalone sessions overwrites the parent row's `jsonl_path` and corrupts
   * the main session record. The recursive scan in `synchronize()` reaches
   * them, so both entry points must skip them.
   */
  private isSubagentTranscript(filePath: string): boolean {
    const pathParts = path.normalize(filePath).split(path.sep);
    return pathParts.includes('subagents') || pathParts.includes('tool-results');
  }

  /**
   * Scans ~/.claude/projects and upserts discovered sessions into DB.
   */
  async synchronize(since?: Date): Promise<number> {
    const nameMap = await buildLookupMap(path.join(this.claudeHome, 'history.jsonl'), 'sessionId', 'display');
    const files = await findFilesRecursivelyCreatedAfter(
      path.join(this.claudeHome, 'projects'),
      '.jsonl',
      since ?? null
    );

    let processed = 0;
    for (const filePath of files) {
      if (this.isSubagentTranscript(filePath)) {
        continue;
      }

      const parsed = await this.processSessionFile(filePath, nameMap);
      if (!parsed) {
        continue;
      }

      if (await this.indexSession(parsed, filePath)) {
        processed += 1;
      }
    }

    return processed;
  }

  /**
   * Parses and upserts one Claude session JSONL file.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    return (await this.synchronizeFileDetailed(filePath)).sessionId;
  }

  /**
   * Parses and upserts one Claude session JSONL file, and reports whether its
   * content advanced since it was last indexed.
   *
   * The input to the comparison is `content_updated_at`, the newest main-line
   * conversation timestamp read from the transcript itself — never the file
   * mtime, which advances on a bare `touch` and would otherwise raise a false
   * unread flag. With no stored baseline there is nothing to compare against,
   * so the change is reported as metadata-only (the conservative choice: an
   * upgrade never floods the sidebar with unread flags for old sessions).
   */
  async synchronizeFileDetailed(filePath: string): Promise<SessionFileSyncResult> {
    if (!filePath.endsWith('.jsonl')) {
      return { sessionId: null, contentChanged: false };
    }
    if (this.isSubagentTranscript(filePath)) {
      return { sessionId: null, contentChanged: false };
    }

    const nameMap = await buildLookupMap(path.join(this.claudeHome, 'history.jsonl'), 'sessionId', 'display');
    const parsed = await this.processSessionFile(filePath, nameMap);
    if (!parsed) {
      return { sessionId: null, contentChanged: false };
    }

    const previousContentAt = sessionsDb.getSessionContentUpdatedAt(parsed.sessionId, this.provider);
    const sessionId = await this.indexSession(parsed, filePath);
    if (!sessionId) {
      return { sessionId: null, contentChanged: false };
    }

    const previousMs = previousContentAt ? Date.parse(previousContentAt) : Number.NaN;
    const nextMs = parsed.contentUpdatedAt ? Date.parse(parsed.contentUpdatedAt) : Number.NaN;
    const contentChanged =
      !Number.isNaN(previousMs) && !Number.isNaN(nextMs) && previousMs !== nextMs;

    return { sessionId, contentChanged };
  }

  /**
   * Upserts the row of a parsed transcript and returns its session id.
   *
   * The chat may have been cleared while the transcript was being read, so
   * whether it is retired is asked once more, with nothing awaited between the
   * answer and the write. Returns null, writing no session, when it is.
   */
  private async indexSession(parsed: ParsedSession, filePath: string): Promise<string | null> {
    const [timestamps, lastTurnAt] = await Promise.all([
      readFileTimestamps(filePath),
      this.readLastTurnTimestamp(filePath),
    ]);
    if (this.skipRetiredTranscript(parsed.sessionId, filePath)) {
      return null;
    }

    return sessionsDb.createSession(
      parsed.sessionId,
      this.provider,
      parsed.projectPath,
      parsed.sessionName,
      timestamps.createdAt,
      lastTurnAt ?? timestamps.updatedAt,
      filePath,
      parsed.sessionNameSource ?? 'provider_title',
      parsed.contentUpdatedAt ?? null
    );
  }

  /**
   * Resolves the on-disk transcript path for one Claude provider session id.
   *
   * Claude stores top-level transcripts as
   * `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`, where `<encoded-cwd>`
   * is an opaque transform of the working directory. The transform is not a
   * simple slash-substitution for non-ASCII paths, so rather than re-derive it
   * this scans the projects tree for the uniquely-named transcript, skipping
   * subagent/tool-result sidecar files. Used by permanent deletes and by
   * session branching to attach a freshly forked transcript to an app row.
   */
  async resolveTranscriptPath(
    providerSessionId: string,
    _projectPath: string,
  ): Promise<string | null> {
    const targetName = `${providerSessionId}.jsonl`;
    const files = await findFilesRecursivelyCreatedAfter(
      path.join(this.claudeHome, 'projects'),
      '.jsonl',
      null
    );

    for (const filePath of files) {
      if (this.isSubagentTranscript(filePath)) {
        continue;
      }
      if (path.basename(filePath) === targetName) {
        return filePath;
      }
    }

    return null;
  }

  /**
   * When the conversation last moved: the time of the last user or assistant
   * row in the transcript, or undefined when its end holds none.
   *
   * The file's modification time is not that. A CLI that still has the session
   * open keeps appending rows that are no part of the conversation (its cost,
   * its permission mode, its owner) for hours after the last turn. Dating the
   * session by the file moved a chat nobody had touched to the top of the
   * sidebar, and could take it out of the archive.
   */
  private async readLastTurnTimestamp(filePath: string): Promise<string | undefined> {
    const content = await readTranscriptTail(filePath, LAST_TURN_TAIL_BYTES);
    if (!content) {
      return undefined;
    }

    let lineEnd = content.length;
    while (lineEnd > 0) {
      const lineStart = content.lastIndexOf('\n', lineEnd - 1) + 1;
      const line = content.slice(lineStart, lineEnd);
      lineEnd = lineStart - 1;

      // Cheap filter: the rows a CLI appends while idle carry no timestamp.
      if (!line.includes('"timestamp"')) {
        continue;
      }

      let data: Record<string, unknown>;
      try {
        data = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if ((data.type !== 'user' && data.type !== 'assistant') || data.isMeta === true) {
        continue;
      }
      if (typeof data.timestamp === 'string' && !Number.isNaN(Date.parse(data.timestamp))) {
        return data.timestamp;
      }
    }

    return undefined;
  }

  /**
   * Whether a session's context was cleared off this transcript.
   *
   * Such a transcript stays on disk as an earlier part of that conversation.
   * Re-indexing it would list it as a session of its own — and for a session
   * discovered from disk, whose app id is that transcript's id, it would hand
   * the row back to the context the user cleared.
   */
  private skipRetiredTranscript(providerSessionId: string, filePath: string): boolean {
    if (!sessionsDb.isProviderSessionSuperseded(providerSessionId, this.provider)) {
      return false;
    }

    // Cleared before this file was ever indexed: its path is not on record
    // yet, and the history reader needs it to show that part.
    sessionsDb.recordSupersededTranscriptPath(providerSessionId, this.provider, filePath);
    return true;
  }

  /**
   * Extracts session metadata from one Claude JSONL session file.
   */
  private async processSessionFile(
    filePath: string,
    nameMap: Map<string, string>
  ): Promise<ParsedSession | null> {
    const parsed = await extractFirstValidJsonlData(filePath, (rawData) => {
      const data = rawData as Record<string, unknown>;
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;
      const projectPath = typeof data.cwd === 'string' ? data.cwd : undefined;

      if (!sessionId || !projectPath) {
        return null;
      }

      return {
        sessionId,
        projectPath,
      };
    });

    if (!parsed) {
      return null;
    }

    // The app's own title generator runs an ephemeral Claude query with
    // `persistSession: false`. This is the second line of defence: if a future
    // SDK ever writes that transcript anyway, it must not become a session.
    if (isSessionTitleGenerationCwd(parsed.projectPath)) {
      return null;
    }

    // Read the content timestamp once here, so every return path below (the
    // preserved-name shortcut and the title-resolution tail) carries it.
    const contentUpdatedAt = await this.extractContentUpdatedAt(filePath, parsed.sessionId);

    // A transcript a session was edited off or cleared context from is left on
    // disk on purpose, but it is nobody's conversation any more. Re-indexing it
    // would add a sidebar entry for the version the user moved away from — and
    // for a session that was itself discovered from disk, whose app id is its
    // own transcript id, it would hand the row back to that transcript.
    if (this.skipRetiredTranscript(parsed.sessionId, filePath)) {
      return null;
    }

    // App-created sessions are keyed by an app id, so disk-discovered provider
    // ids must be resolved through the provider-id mapping first.
    const existingSession = sessionsDb.getSessionByProviderSessionId(parsed.sessionId)
      ?? sessionsDb.getSessionById(parsed.sessionId);
    const existingSessionName = existingSession?.custom_name;
    const existingSource = existingSession?.name_source ?? 'legacy_unknown';
    // A session started from CloudCLI is named after the first words of its
    // first message until Claude titles the conversation. That title, or one
    // set with /rename, replaces the placeholder once. A prompt is never a
    // replacement: it would be one placeholder for another.
    if (existingSession?.name_is_provisional) {
      const providerTitle = await this.extractProviderTitle(filePath, parsed.sessionId);
      if (providerTitle) {
        const sessionName = normalizeSessionName(providerTitle.name, 'Untitled Claude Session');
        sessionsDb.adoptProviderSessionTitle(
          existingSession.session_id,
          parsed.sessionId,
          sessionName,
          providerTitle.source,
        );
        return {
          ...parsed,
          sessionName,
          sessionNameSource: providerTitle.source,
          contentUpdatedAt,
        };
      }
      // No title from Claude or `/rename` yet: keep the placeholder rather
      // than letting the generic fallback swap it for a `last-prompt` value.
      return {
        ...parsed,
        sessionName: normalizeSessionName(existingSessionName ?? undefined, 'Untitled Claude Session'),
        sessionNameSource: existingSource,
        contentUpdatedAt,
      };
    }
    if (
      existingSessionName
      && existingSessionName !== 'Untitled Claude Session'
      && shouldPreserveExistingClaudeName(existingSource)
    ) {
      return {
        ...parsed,
        sessionName: normalizeSessionName(existingSessionName, 'Untitled Claude Session'),
        sessionNameSource: existingSource,
        contentUpdatedAt,
      };
    }

    let sessionName: string | undefined;
    let sessionNameSource: SessionNameSource | undefined;
    const providerTitle = await this.extractSessionAiTitleFromEnd(filePath, parsed.sessionId);
    if (providerTitle) {
      sessionName = providerTitle.name;
      sessionNameSource = providerTitle.source;
    }
    if (!sessionName) {
      sessionName = nameMap.get(parsed.sessionId);
      sessionNameSource = sessionName ? 'history_display' : undefined;
    }
    if (!sessionName) {
      // Last-resort title source. A transcript that was `/clear`ed and then
      // closed without further input has no ai-title/last-prompt/custom-title
      // event, so fall back to the first real user prompt instead of leaving
      // the session labelled "Untitled Claude Session".
      sessionName = await this.extractFirstUserMessage(filePath, parsed.sessionId);
      sessionNameSource = sessionName ? 'first_user_prompt' : undefined;
    }

    return {
      ...parsed,
      sessionName: normalizeSessionName(sessionName, 'Untitled Claude Session'),
      sessionNameSource,
      contentUpdatedAt,
    };
  }

  /**
   * Returns the title Claude or the user gave a session, read from the end of
   * its transcript: the last `custom-title` (a manual `/rename`), else the
   * last `ai-title`. Never a prompt.
   *
   * This runs on every change to the transcript of a session whose name is
   * still a placeholder, so it reads a bounded tail instead of the whole file.
   * Claude repeats its title rows as a conversation goes on, and a transcript
   * shorter than the tail is read in full.
   */
  private async extractProviderTitle(filePath: string, sessionId: string): Promise<ClaudeTitleMetadata | undefined> {
    const content = await readTranscriptTail(filePath, PROVIDER_TITLE_TAIL_BYTES);
    if (content === undefined) {
      // Ignore missing/unreadable files so sync can continue.
      return undefined;
    }

    let customTitle: string | undefined;
    let aiTitle: string | undefined;
    for (const line of content.split(/\r?\n/)) {
      // Cheap filter: almost every row is a message, and those are not parsed.
      if (!line.includes('-title"')) {
        continue;
      }

      let data: Record<string, unknown>;
      try {
        data = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (data.sessionId !== sessionId) {
        continue;
      }

      if (data.type === 'custom-title' && typeof data.customTitle === 'string' && data.customTitle.trim()) {
        customTitle = data.customTitle;
      } else if (data.type === 'ai-title' && typeof data.aiTitle === 'string' && data.aiTitle.trim()) {
        aiTitle = data.aiTitle;
      }
    }

    if (customTitle) {
      return { name: customTitle, source: 'claude_custom_title' };
    }
    if (aiTitle) {
      return { name: aiTitle, source: 'claude_ai_title' };
    }
    return undefined;
  }


  private async extractSessionAiTitleFromEnd(
    filePath: string,
    sessionId: string,
    includeLastPrompt = false
  ): Promise<ClaudeTitleMetadata | undefined> {
    try {
      const content = await readFile(filePath, 'utf8');
      const lines = content.split(/\r?\n/);

      let aiTitle: string | undefined;
      let customTitle: string | undefined;
      let lastPrompt: string | undefined;

      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index]?.trim();
        if (!line) {
          continue;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }

        const data = parsed as Record<string, unknown>;
        const eventType = typeof data.type === 'string' ? data.type : undefined;
        const eventSessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;
        const eventAiTitle = typeof data.aiTitle === 'string' ? data.aiTitle : undefined;
        const eventLastPrompt = typeof data.lastPrompt === 'string' ? data.lastPrompt : undefined;
        const claudeRenamedTitle = typeof data.customTitle === 'string' ? data.customTitle : undefined;

        if (eventSessionId !== sessionId) {
          continue;
        }

        // A `/rename` title is the strongest on-disk signal. Without a caller
        // that needs `last-prompt`, return it immediately; the backfill pass
        // opts into the full scan so it can still match legacy last-prompt
        // titles against the current name.
        if (eventType === 'custom-title' && claudeRenamedTitle?.trim()) {
          if (!includeLastPrompt) {
            return { name: claudeRenamedTitle, source: 'claude_custom_title' };
          }
          if (customTitle === undefined) {
            customTitle = claudeRenamedTitle;
          }
          continue;
        }
        if (eventType === 'ai-title' && eventAiTitle?.trim() && aiTitle === undefined) {
          aiTitle = eventAiTitle;
        }
        if (eventType === 'last-prompt' && eventLastPrompt?.trim() && lastPrompt === undefined) {
          lastPrompt = eventLastPrompt;
        }
      }

      if (customTitle) {
        return { name: customTitle, source: 'claude_custom_title', lastPrompt };
      }
      if (aiTitle) {
        return { name: aiTitle, source: 'claude_ai_title', lastPrompt };
      }
      if (lastPrompt) {
        return { name: lastPrompt, source: 'claude_last_prompt', lastPrompt };
      }
    } catch {
      // Ignore missing/unreadable files so sync can continue.
    }

    return undefined;
  }

  /**
   * Fallback title source: the first usable user prompt in the transcript.
   *
   * `extractSessionAiTitleFromEnd` only honours Claude's own title metadata
   * events. When those are absent (e.g. a session cleared with `/clear` and
   * closed before any new message), the opening user prompt still yields a
   * meaningful title. Slash commands are skipped because they make poor
   * titles; the next genuine prompt is used instead.
   */
  private async extractFirstUserMessage(
    filePath: string,
    sessionId: string
  ): Promise<string | undefined> {
    try {
      const content = await readFile(filePath, 'utf8');
      return findFirstUserMessageText(content.split(/\r?\n/), sessionId);
    } catch {
      // Ignore missing/unreadable files so sync can continue.
      return undefined;
    }
  }

  /**
   * Reads the newest main-line conversation timestamp out of a transcript, or
   * null when it has no user/assistant turn yet.
   *
   * This is the content-level fingerprint that tells a real new message from a
   * bare file touch. Subagent sidechain lines are skipped so a spawned agent's
   * activity does not move the session's own watermark.
   */
  private async extractContentUpdatedAt(filePath: string, sessionId: string): Promise<string | null> {
    try {
      const content = await readFile(filePath, 'utf8');
      return findContentUpdatedAt(content.split(/\r?\n/), sessionId);
    } catch {
      // Ignore missing/unreadable files so sync can continue.
      return null;
    }
  }

  /**
   * Backfills the title source for legacy Claude rows whose provenance was
   * never recorded.
   *
   * The synchronizer intentionally leaves `legacy_unknown` rows untouched, but
   * this one-off pass can safely upgrade rows whose current title still equals
   * a value the old indexer would have produced. It only accepts
   * `ai-title`/`custom-title` targets; `last-prompt` is retained solely for
   * matching legacy candidates, not as a backfill target.
   */
  async backfillLegacyNameSources(
    options: { apply?: boolean } = {}
  ): Promise<BackfillNameSourceResult[]> {
    const nameMap = await buildLookupMap(path.join(this.claudeHome, 'history.jsonl'), 'sessionId', 'display');
    const rows = [...sessionsDb.getAllSessions(), ...sessionsDb.getArchivedSessions()].filter(
      (row) => row.provider === this.provider && row.name_source === 'legacy_unknown'
    );
    const results: BackfillNameSourceResult[] = [];

    for (const row of rows) {
      const providerSessionId = row.provider_session_id ?? row.session_id;
      const filePath = row.jsonl_path
        ?? await this.resolveTranscriptPath(providerSessionId, row.project_path ?? '');
      if (!filePath) {
        results.push({
          sessionId: row.session_id,
          providerSessionId,
          previousName: row.custom_name,
          nextName: null,
          source: null,
          action: 'skipped_missing_transcript',
        });
        continue;
      }

      const providerTitle = await this.extractSessionAiTitleFromEnd(filePath, providerSessionId, true);
      if (
        !providerTitle
        || (providerTitle.source !== 'claude_ai_title' && providerTitle.source !== 'claude_custom_title')
      ) {
        results.push({
          sessionId: row.session_id,
          providerSessionId,
          previousName: row.custom_name,
          nextName: null,
          source: null,
          action: 'skipped_no_ai_or_custom_title',
        });
        continue;
      }

      const existingName = normalizeSessionName(row.custom_name ?? undefined, 'Untitled Claude Session');
      const nextName = normalizeSessionName(providerTitle.name, 'Untitled Claude Session');
      const firstUserMessage = await this.extractFirstUserMessage(filePath, providerSessionId);
      const legacyCandidates = [
        nameMap.get(providerSessionId),
        firstUserMessage,
        firstUserMessage ? buildClaudeSessionNamePrefix(firstUserMessage) : undefined,
        providerTitle.lastPrompt,
      ];
      const matchesLegacyCandidate = legacyCandidates.some(
        (candidate) => typeof candidate === 'string'
          && normalizeSessionName(candidate, 'Untitled Claude Session') === existingName
      );
      const isLegacyAutoTitle = !row.custom_name
        || existingName === 'Untitled Claude Session'
        || matchesLegacyCandidate;

      if (!isLegacyAutoTitle && nextName !== existingName) {
        results.push({
          sessionId: row.session_id,
          providerSessionId,
          previousName: row.custom_name,
          nextName,
          source: providerTitle.source,
          action: 'skipped_ambiguous',
        });
        continue;
      }

      const action = nextName === existingName ? 'source_only' : 'updated';
      if (options.apply) {
        sessionsDb.updateSessionCustomName(row.session_id, nextName, providerTitle.source);
      }
      results.push({
        sessionId: row.session_id,
        providerSessionId,
        previousName: row.custom_name,
        nextName,
        source: providerTitle.source,
        action,
      });
    }

    return results;
  }
}

/**
 * Returns true when an existing Claude session title must not be replaced by
 * a title derived from the transcript during a later sync.
 *
 * User and provider-authored renames are authoritative. Legacy rows with no
 * recorded source are preserved too: their provenance is unknown, so a bulk
 * backfill should decide them explicitly rather than a routine scan silently
 * rewriting a possible manual rename.
 */
function shouldPreserveExistingClaudeName(source: SessionNameSource): boolean {
  return source === 'manual_rename'
    || source === 'claude_custom_title'
    || source === 'fork'
    || source === 'legacy_unknown';
}

/**
 * Produces the four-word prefix that `sessionsService.createAppSession` used
 * for legacy app-created sessions, so a backfill can recognise that shape as
 * an automatic title rather than a manual rename.
 */
function buildClaudeSessionNamePrefix(value: string): string {
  return value.trim().split(/\s+/).filter(Boolean).slice(0, 4).join(' ');
}

/**
 * Returns the first usable user prompt found in a Claude session transcript's
 * lines, or `undefined` when none exists.
 *
 * Pure helper for `ClaudeSessionSynchronizer#extractFirstUserMessage`; kept
 * side-effect free so it can be unit tested without file I/O. Selection rules:
 * the event must be a `user` message for `sessionId` whose `message.role` is
 * `user`, with non-empty text content that is not a bare slash command.
 */
/**
 * Distills a Claude local slash-command wrapper into the command the user typed.
 *
 * Claude serialises a committed `/foo` as an XML-ish string payload
 * (`<command-name>/foo</command-name>` / `<command-message>foo</command-message>`)
 * that starts with `<`, so the bare `startsWith('/')` guard in
 * `findFirstUserMessageText` never matches and the whole wrapper leaks through
 * as a fallback title. The command name already carries the `/` prefix; the
 * message body is the older-transcript fallback.
 */
function expandLocalCommandTitle(text: string): string | null {
  if (!/<(command-name|command-message)>/.test(text)) {
    return null;
  }
  const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(text)?.[1]?.trim()
    ?? /<command-message>([\s\S]*?)<\/command-message>/.exec(text)?.[1]?.trim();
  return name ? name : null;
}

/**
 * Returns the newest `timestamp` among a transcript's main-line user/assistant
 * lines for `sessionId`, or null when there is none.
 *
 * Pure helper for `ClaudeSessionSynchronizer#extractContentUpdatedAt`; kept
 * side-effect free so the content fingerprint can be unit tested without file
 * I/O. Sidechain lines (subagents) and any line belonging to another session
 * are ignored, so the value only moves when the session's own conversation does.
 */
function findContentUpdatedAt(lines: string[], sessionId: string): string | null {
  let newestMs: number | null = null;
  let newestValue: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const data = parsed as Record<string, unknown>;
    if (data.sessionId !== sessionId || data.isSidechain === true) {
      continue;
    }
    if (data.type !== 'user' && data.type !== 'assistant') {
      continue;
    }

    const timestamp = typeof data.timestamp === 'string' ? data.timestamp : undefined;
    if (!timestamp) {
      continue;
    }

    const ms = Date.parse(timestamp);
    if (Number.isNaN(ms)) {
      continue;
    }

    if (newestMs === null || ms > newestMs) {
      newestMs = ms;
      newestValue = timestamp;
    }
  }

  return newestValue;
}

function findFirstUserMessageText(lines: string[], sessionId: string): string | undefined {
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const data = parsed as Record<string, unknown>;
    if (data.type !== 'user' || data.sessionId !== sessionId) {
      continue;
    }

    const message = data.message as Record<string, unknown> | undefined;
    if (!message || message.role !== 'user') {
      continue;
    }

    const text = extractMessageText(message.content);
    if (text && !text.trimStart().startsWith('/')) {
      return expandLocalCommandTitle(text) ?? text.trim();
    }
  }

  return undefined;
}

/**
 * Pulls plain text out of a Claude message `content` value.
 *
 * Claude serialises message content either as a bare string or as an array of
 * content blocks; only `text` blocks carry human-readable content. Returns
 * `undefined` when no text is present (e.g. a message made only of tool
 * results), so callers can skip it in favour of the next message.
 */
function extractMessageText(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        block &&
        typeof block === 'object' &&
        (block as Record<string, unknown>).type === 'text' &&
        typeof (block as Record<string, unknown>).text === 'string'
      ) {
        return (block as Record<string, unknown>).text as string;
      }
    }
  }
  return undefined;
}
