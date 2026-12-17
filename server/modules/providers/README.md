# Providers Module Guide

This file documents the current provider contract in `server/modules/providers`.
Keep it current whenever provider wiring, skill discovery, or session sync
behavior changes. The goal is that a human or AI agent can add a new provider
without guessing which files need to move.

## Current Provider Shape

Every provider wrapper exposes seven facets:

- `runtime`
- `models`
- `auth`
- `mcp`
- `skills`
- `sessions`
- `sessionSynchronizer`

These correspond to the shared interfaces in `server/shared/interfaces.ts`:

- `IProviderRuntime`
- `IProviderModels`
- `IProviderAuth`
- `IProviderMcp`
- `IProviderSkills`
- `IProviderSessions`
- `IProviderSessionSynchronizer`

The services that consume them are:

- `providerModelsService`
- `providerAuthService`
- `providerMcpService`
- `providerSkillsService`
- `sessionsService`
- `sessionSynchronizerService`

Live execution is consumed through `providerRuntimeService`, which resolves the
provider-owned runtime through the same `providerRegistry` as every other facet.

Current provider ids in this repo are:

- `claude`
- `codex`
- `cursor`
- `opencode`
- `dsh`
- `workbuddy`
- `pi`
- `zcode`
- `omp`
- `openclaw`
- `traecli`
- `antigravity`

Those ids are mirrored in backend unions and frontend provider constants. If
adding a new provider, update every place that hardcodes this list.

## Current File Layout

Each provider lives under its own folder in `server/modules/providers/list/`:

```text
server/modules/providers/list/<provider>/
  <provider>.provider.ts
  <provider>-runtime.provider.ts/js
  <provider>-auth.provider.ts
  <provider>-models.provider.ts
  <provider>-mcp.provider.ts
  <provider>-skills.provider.ts
  <provider>-sessions.provider.ts
  <provider>-session-synchronizer.provider.ts
```

The existing provider folders are `claude`, `codex`, `cursor`, `opencode`, `dsh`, `workbuddy`, `pi`, `zcode`, `omp`, `openclaw`, `traecli`, and `antigravity`.

Each provider wrapper owns its SDK/CLI runtime alongside its auth, model, and
session facets. Runtime adapters receive registry-backed model and session
lookups from `providerRuntimeService` at execution time instead of importing
those services themselves. This keeps `providerRegistry` as the only provider
mapping without creating a circular dependency. Application-level consumers
import the service from `server/modules/providers/index.ts`.

## What Each Facet Does

| Facet | Responsibility | Base / Service |
| --- | --- | --- |
| `runtime` | Run and abort live SDK/CLI sessions | `IProviderRuntime` -> `providerRuntimeService` |
| `models` | Resolve supported and active models | `IProviderModels` -> `providerModelsService` |
| `auth` | Report install/auth state and the CLI version for the provider runtime | `IProviderAuth` -> `providerAuthService`, `providerCliService` |
| `mcp` | Read, list, write, and remove provider-native MCP config | `McpProvider` -> `providerMcpService` |
| `skills` | Discover provider-native skill markdown files | `SkillsProvider` -> `providerSkillsService` |
| `sessions` | Normalize live events and fetch session history | `IProviderSessions` -> `sessionsService` |
| `sessionSynchronizer` | Scan transcript artifacts and upsert session metadata | `IProviderSessionSynchronizer` -> `sessionSynchronizerService` |

`sessions` and `sessionSynchronizer` are separate concerns:

- `sessions` handles runtime event normalization and history fetches.
- `sessionSynchronizer` handles file-backed session indexing into `sessionsDb`.

## How To Add A Provider

1. Add the provider id everywhere it is part of the contract.

- Update `server/shared/types.ts` `LLMProvider`.
- Update `src/types/app.ts` `LLMProvider` if the frontend should know about it.
- Update `server/modules/providers/provider.routes.ts`.
- Update `server/modules/agent/agent.routes.ts` if the provider is launchable from the agent runtime.
- Update `server/index.ts` if the provider needs runtime boot or shutdown wiring.
- Update the `PROVIDER_ORDER` list in `public/api-docs.html` if the provider should appear in the public API docs.
- Update `src/components/chat/hooks/useChatProviderState.ts` and
  `src/components/chat/view/subcomponents/ProviderSelectionEmptyState.tsx` if
  the provider should be selectable in chat.
- Update `src/components/provider-auth/view/ProviderLoginModal.tsx` if the
  provider has a login/setup flow.

2. Create the wrapper class.

- Add `server/modules/providers/list/<provider>/<provider>.provider.ts`.
- Add `server/modules/providers/list/<provider>/<provider>-runtime.provider.ts/js`
  when the provider supports live SDK/CLI execution.
- Extend `AbstractProvider`.
- Expose readonly `auth`, `mcp`, `skills`, `sessions`, and `sessionSynchronizer`.
- Call `super('<provider>')`.

3. Implement auth.

- Return a full `ProviderAuthStatus`.
- Implement `checkInstalled()` with `probeCliVersion(...)` on the CLI the runtime
  actually runs; it fills `installed` and `installedVersion`, and the CLI
  update service reads versions through it. A CLI that updates itself can be
  added to `CLI_UPDATERS` in `services/provider-cli.service.ts`.
- Treat normal `not installed` / `not authenticated` states as data, not exceptions.
- Keep provider-specific credential discovery inside the auth provider.
- If the provider has no auth step, return a stable unauthenticated or not-installed status instead of omitting the facet.

4. Implement MCP.

- Extend `McpProvider`.
- Pass the supported scopes and transports to `super(...)`.
- Implement the four required methods:
  - `readScopedServers(...)`
  - `writeScopedServers(...)`
  - `buildServerConfig(...)`
  - `normalizeServerConfig(...)`
- Use the shared validation and normalization behavior from `McpProvider`.
- Keep the provider-specific config format local to the provider implementation.

Current MCP formats in this repo are:

| Provider | User / Project Storage | Supported Scopes | Supported Transports |
| --- | --- | --- | --- |
| Claude | `.mcp.json` in user / local / project locations | `user`, `local`, `project` | `stdio`, `http`, `sse` |
| Codex | `.codex/config.toml` | `user`, `project` | `stdio`, `http` |
| Cursor | `.cursor/mcp.json` | `user`, `project` | `stdio`, `http` |
| OpenCode | `~/.config/opencode/opencode.json` or `<workspace>/opencode.json` (`.jsonc` is read when present) | `user`, `project` | `stdio`, `http` |
| DSH | Harness-managed MCP configuration | `user`, `project` | `stdio`, `http`, `sse` |
| WorkBuddy | `~/.codebuddy.json` / `~/.workbuddy/.mcp.json` and `<workspace>/.mcp.json` | `user`, `local`, `project` | `stdio`, `http`, `sse` |
| Pi | n/a (Pi has no native MCP server support) | — | — |
| ZCode | `~/.zcode/cli/config.json` (`mcp.servers`) and `<workspace>/.zcode/config.json` | `user`, `project` | `stdio`, `http`, `sse` |
| OMP | Harness-managed MCP configuration (its own `.mcp.json` / `mcp.json` / `.claude.json` / `.cursor/mcp.json` / `.vscode/mcp.json`) | — | — |
| OpenClaw | `~/.openclaw/openclaw.json` (`mcp.servers`), harness-managed | — | — |
| TRAE CLI | `~/.trae/traecli.toml` (`mcp_servers`); `traecli mcp` writes the same table | `user` | `stdio`, `http` |
| Antigravity | `~/.gemini/config/mcp_config.json` (`mcpServers`), read by `agy` itself | `user` | `stdio`, `http` |

WorkBuddy authentication is owned by the WorkBuddy desktop app. CloudCLI only
checks that the configured `codebuddy` executable (PATH, `CODEBUDDY_COMMAND`,
or the embedded WorkBuddy app CLI) is available; it must not present a fake
CloudCLI login flow. `CODEBUDDY_CONFIG_DIR` and `WORKBUDDY_CONFIG_DIR` relocate
the provider state, while `WORKBUDDY_RUN_TIMEOUT_MS` controls the live-run
timeout (one hour by default).

ZCode authentication is read from the legacy `~/.zcode/cli/config.json`: the
provider is considered authenticated when that document declares at least one
provider with an `options.apiKey` and a resolvable model (`model.main` or
`provider.<id>.models`). Since 0.16.9 the CLI no longer needs that document to
run — its model layer moved to `~/.zcode/v2/provider_config.json` and the bundled
catalog — so this is a legacy signal that can report a working app as
unauthenticated once the app stops maintaining `cli/config.json`. `ZCODE_COMMAND`
overrides the CLI launcher (`<command> [args...]`); the bundled CLI also receives
a `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` hint because the catalog ships at a path
the CLI's own `process.argv[1]`-relative fallback cannot find. The config and
session database are always rooted at `~/.zcode`: `ZCODE_STORAGE_DIR` was
verified to move only auxiliary state (plugin cache) and must not be used to
relocate them.

ZCode 0.16.9 resolves its model layer from the personal provider document
`~/.zcode/v2/provider_config.json` (a `{ schemaVersion, config }` wrapper whose
`config.providerConfigRules.providerRules` list providers and
`config.personalModelIds` list their models); the legacy `~/.zcode/cli/config.json`
no longer feeds that registry. CloudCLI's catalog mirrors every visible `api-key`
provider in `providerOrder`, valued `<providerId>/<modelId>` and grouped by
channel so providers that share a model id stay distinguishable, and appends the
official coding-plan models (`bigmodel/GLM-5.3`, `bigmodel/GLM-5.3-Flash`) when
their key can be recovered. ZCode's own account provider is unusable from a
standalone CLI — the desktop app resolves its entitlement — so the same
coding-plan key is re-exposed as an ordinary `api-key` provider against
`https://open.bigmodel.cn/api/anthropic`. The key lives in
`~/.zcode/v2/credentials.json` under an AES-256-GCM key derived from
`sha256(ZCODE_CREDENTIAL_SECRET)` whose fallback is reproducible from the machine
identity, so CloudCLI can recover it; when it cannot, the official models are
simply omitted rather than shown but unrunnable. `DEFAULT` is the model a bare
`--prompt` run selects: the first provider in `providerOrder` and its first
declared model.

Headless ZCode has no model flag — `--model` does not exist, `--settings` is
rejected by the parser despite appearing in `--help`, and a `/model` prompt is
treated as plain text. Version 0.16.9 also dropped the old per-process
`ZCODE_MODEL`/`ZCODE_BASE_URL`/`ZCODE_API_KEY` trio, so the only per-invocation
channel is the provider document itself: `resolveZcodeModelEnv` clones it, moves
the requested provider to the front of `providerOrder` and the requested model to
the front of that provider's `personalModelIds`, and points
`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` at the copy, which the runtime deletes once
the run ends. The user's own document is never written. Selecting the model a bare
run already selects returns no override, leaving that run on the config path,
which also carries provider headers, timeouts, and request signing. A model whose
provider the document does not declare fails the run before spawning rather than
silently answering on a different model. Known limit: `--resume` keeps the
session's persisted model, so a mid-session model change does not affect a
resumed turn.

TRAE CLI is a Codex-derived CLI (`traecli`, the official TRAE terminal agent).
CloudCLI drives it through its ACP server, `traecli acp serve`
(newline-delimited JSON-RPC over stdio), so the runtime keeps one child
process and maps CloudCLI sessions onto ACP session ids; model and effort are
applied through ACP `configOptions` / `setConfigOption` rather than CLI flags.
Authentication is TRAE's own personal login: `TRAE_HOME` (default `~/.trae`)
holds the state, and `traecli login status` decides authentication — CloudCLI
does not store TRAE credentials. Session metadata comes from
`~/.trae/<state dir>/state_<n>.sqlite` (`threads`), and transcripts come from
the rollout JSONL path stored per thread; its envelope is Codex's
(`response_item.message` / `reasoning` / `function_call`, plus
`event_msg.token_count`). `TRAECLI_COMMAND` overrides the launcher. MCP
servers live in `~/.trae/traecli.toml` under `mcp_servers`, the same table
`traecli mcp` manages; CloudCLI edits that table in place (user scope only) so
the MCP matrix can project app-managed servers into TRAE CLI.

Antigravity (`agy`) is driven the same way, over its own ACP server (`agy acp`).
One child process serves every chat; CloudCLI sessions map onto ACP session ids,
and model, effort (`thought_level`) and permission mode are applied through
`configOptions` / `setConfigOption`. Authentication is the gateway this app
injects into the child — `ANTIGRAVITY_API_KEY` / `ANTIGRAVITY_BASE_URL`, else the
`GEMINI_API_KEY` / `GOOGLE_GEMINI_BASE_URL` already in the server env, which is
how a local magpie gateway serves custom models — and the model list is read
from the ACP `model` option's `options`, with `agy models` as the
pre-connection catalog.
There is no per-session transcript to parse: a conversation is a SQLite file of
protobuf steps under `~/.gemini/antigravity-cli/conversations`, so history
replays the conversation through ACP `session/load`, and the sidebar index comes
from `conversation_summaries.db` (`preview` names the session; `title` is always
empty). MCP servers live in `~/.gemini/config/mcp_config.json` under
`mcpServers`, which `agy` reads itself — CloudCLI writes that file (user scope
only) and does not inject servers per session. Skills are discovered under
`~/.gemini/config/skills`, `~/.agents/skills` and `<workspace>/.agents/skills`,
and are invoked as `/<name>`.

5. Implement skills.

- Extend `SkillsProvider`.
- Implement `getSkillSources(workspacePath)`.
- Return the actual discovery roots for the provider.
- Skills are discovered from `SKILL.md` files.
- `readProviderSkillMarkdownDefinition(...)` reads front matter `name` and `description`.
- If `name` is missing, the parent directory name is used as a fallback.
- Use `recursive: true` only when the provider stores skills in nested trees.
- Keep the emitted `command` string aligned with the provider's real skill syntax.

Current skill discovery roots are:

| Provider | User Roots | Project / Repo Roots | Prefix | Notes |
| --- | --- | --- | --- | --- |
| Claude | `~/.claude/skills` | `<workspace>/.claude/skills` | `/` | Also discovers Claude plugin skills from enabled plugin installs. Command skills live under `commands/`; markdown skills live under `skills/` and are scanned recursively. |
| Codex | `~/.agents/skills`, `~/.codex/skills/.system`, `/etc/codex/skills` | `<workspace>/.agents/skills`, `path.dirname(workspacePath)/.agents/skills`, topmost git root `.agents/skills` | `$` | Overlapping roots are deduplicated before scanning. |
| Cursor | `~/.cursor/skills` | `<workspace>/.cursor/skills`, `<workspace>/.agents/skills` | `/` | Uses slash-style commands. |
| OpenCode | `~/.config/opencode/skills`, `~/.claude/skills`, `~/.agents/skills` | Cwd-to-topmost-git-root `.opencode/skills`, `.claude/skills`, and `.agents/skills` | `/` | Reuses OpenCode, Claude, and Agents skill locations. Overlapping roots are deduplicated before scanning. |
| DSH | `~/.dsh/skills`, `~/.agents/skills` | nearest git root `.dsh/skills` and `.agents/skills` | `/` | Mirrors the DSH skill plugin's default roots in rank order. Listing stays read-only because the harness owns loading. |
| WorkBuddy | `~/.workbuddy/skills` (or the configured WorkBuddy state directory) | None | `/` | WorkBuddy currently loads user skills only; the adapter does not invent project-level discovery. |
| Pi | `~/.pi/agent/skills`, `~/.agents/skills` | `<workspace>/.pi/skills`, `<workspace>/.agents/skills` + cwd-to-git-root `.agents/skills` | `/skill:` | Pi loads all four roots (user roots always; project roots only after Pi trusts the project). Direct root-level `.md` files count as skills only in Pi's own roots (`~/.pi/agent/skills`, `.pi/skills`). |
| ZCode | `~/.zcode/skills`, `~/.agents/skills` | Cwd-to-git-worktree-root `.zcode/skills` and `.agents/skills` | `/skill ` | ZCode walks every directory from the cwd up to its git worktree root. The command is space-separated (`/skill <name>`), so it is built by the adapter rather than via `commandPrefix`. |
| OMP | `<agent dir>/skills`, `~/.agents/skills` | `<workspace>/.omp/skills`, `<workspace>/.agents/skills`, `<workspace>/.claude/skills` | `/skill:` | Reads its own roots plus the Agents and Claude compatibility roots it is configured to honour. `<workspace>/.pi/skills` is deliberately omitted: OMP claims Pi project compatibility, but a probe skill placed there was not discovered. |
| OpenClaw | `~/.openclaw/skills`, `~/.openclaw/plugin-skills` | `<workspace>/.openclaw/skills` | `/` | `plugin-skills` holds symlinks installed by plugins. Bundled skills inside the npm install are not listed, because they are not user-managed. |
| TRAE CLI | `~/.trae/skills` (`TRAE_HOME` overrides) | `<workspace>/.trae/skills` | `/` | Scanned recursively, so TRAE's bundled `.system` skills are listed when present. |
| Antigravity | `~/.gemini/config/skills`, `~/.agents/skills` | `<workspace>/.agents/skills` | `/` | The CLI's own global root plus the Agents compatibility root it also reads; project scope is the workspace's `.agents/skills`. |

Command forms currently used by the providers are:

- Claude user/project skills: `/skill-name`
- Claude plugin skills: `/plugin-name:skill-name`
- Codex skills: `$skill-name`
- Cursor skills: `/skill-name`
- OpenCode skills: `/skill-name`
- TRAE CLI skills: `/skill-name`
- Antigravity skills: `/skill-name`

6. Implement sessions.

- Implement `normalizeMessage(raw, sessionId)` and `fetchHistory(sessionId, options)`.
- Use `createNormalizedMessage(...)` and `generateMessageId(...)` for emitted messages.
- Keep normalized message ids unique. If one raw event produces multiple text
  parts, append a discriminator so ids do not collide.
- Keep pagination consistent:
  - `limit: null` means unbounded/full history.
  - `limit: 0` means an empty page.
  - always return `total`, `hasMore`, `offset`, and `limit` when paginating.
- Sanitize any filesystem-derived ids before using them in file or database paths.
- Do not assume a provider's history format matches another provider's format.

7. Implement session synchronization.

- Implement `synchronize(since?: Date)` to scan provider artifacts and upsert
  sessions into `sessionsDb`.
- Implement `synchronizeFile(filePath)` for single-file watcher updates.
- Use the existing helpers when they fit:
  - `buildLookupMap(...)`
  - `extractFirstValidJsonlData(...)`
  - `findFilesRecursivelyCreatedAfter(...)`
  - `normalizeSessionName(...)`
  - `readFileTimestamps(...)`
- Make the sync resilient to partial, malformed, or missing provider files.
- The orchestration service runs all provider synchronizers and only advances
  `scan_state.last_scanned_at` when every provider succeeds.

Current session sync roots are:

| Provider | Scan Roots | Metadata Helpers / Notes |
| --- | --- | --- |
| Claude | `~/.claude/projects/**/*.jsonl` | Uses `~/.claude/history.jsonl` for name lookup and the trailing `ai-title`, `last-prompt`, or `custom-title` entries for title recovery. |
| Codex | `~/.codex/sessions/**/*.jsonl` | Uses `~/.codex/session_index.jsonl` for title lookup and the last `task_complete` message for a fallback title. |
| Cursor | `~/.cursor/projects/**/*.jsonl` | Uses sibling `worker.log` to recover `workspacePath`, then derives the session title from the first user prompt. |
| OpenCode | `~/.local/share/opencode/opencode.db` | Reads active sessions/messages/parts from OpenCode's shared SQLite database and stores `jsonl_path` as `null` so deleting one app session cannot remove the shared DB. |
| DSH | Provider-owned session storage | The adapter is only required to implement synchronization when the bridge exposes durable session artifacts. |
| WorkBuddy | `~/.codebuddy/projects/**/*.jsonl` and `~/.workbuddy/projects/**/*.jsonl` | The first process scan backfills both roots; later scans honor the orchestration cursor. `ai-title`, user prompts, Task events, and `rawResponse.todos` are normalized without indexing `subagents` or transient desktop workspaces. |
| Pi | `~/.pi/agent/sessions/**/*.jsonl` (`PI_CODING_AGENT_SESSION_DIR` overrides) | Header `session` entry carries the UUID + cwd; `session_info` entries give explicit names; the first user prompt is the fallback title. Files are matched by `_<UUID>.jsonl` suffix. |
| ZCode | `~/.zcode/cli/db/db.sqlite` (`storage.sessionDbPath` in `~/.zcode/cli/config.json` overrides) | Reads active sessions/messages/parts from ZCode's OpenCode-derived shared SQLite database. There is no `project` table, so `projectPath` comes from `session.directory` (realpath-normalized); `jsonl_path` is stored as `null` so deleting one app session cannot remove the shared DB. |
| OMP | `<sessions root>/**/*.jsonl` (`PI_CODING_AGENT_SESSION_DIR` overrides; default `<agent dir>/sessions`) | Sessions live under `--<encoded-cwd>--/<timestamp>_<UUID>.jsonl`. The `session` header carries the UUID + cwd; a `title` line above it is rewritten in place and wins over the first user prompt. Files are matched by their `_<UUID>.jsonl` suffix. |
| OpenClaw | `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite` (`OPENCLAW_STATE_DIR` overrides) | Reads the active branch from `session_transcript_active_events` in each agent's shared SQLite store; events are decoded from `event_json` or a zstd `event_zstd` frame. `jsonl_path` is stored as `null` because deleting one app session must not remove the shared store; permanent deletes go through `deleteProviderSession`. |
| Antigravity | `~/.gemini/antigravity-cli/conversation_summaries.db` and `conversations/<uuid>.db` | The summary database is the index: one row per conversation, `preview` is the session name (`title` is always empty), and `workspace_uris` gives the project path. Nested rows (`nesting_depth` > 0 or a parent id) are sub-agent work and skipped. `jsonl_path` points at the conversation's own store so a permanent delete removes it; history itself replays the conversation over ACP. |
| TRAE CLI | `~/.trae/<state dir>/state_<n>.sqlite` (`TRAE_HOME` overrides) | Reads the newest `state_*.sqlite` `threads` table (`rollout_path`, `cwd`, `title`, `first_user_message`, timestamps); `jsonl_path` is the thread's rollout, so deleting one app session removes only its own transcript. Watcher also accepts rollout `.jsonl` updates and rescans the DB. |

8. Register the provider.

- Add the new provider class to `server/modules/providers/provider.registry.ts`.
- Update `server/modules/providers/provider.routes.ts` provider parsing.
- If the provider introduces a new service or lifecycle hook, export it from the module entrypoint that consumes providers.

9. Wire runtime and UI surfaces outside the providers module when needed.

If the provider can run live chat sessions, update the runtime entrypoints too:

- `server/modules/providers/list/<provider>/<provider>-runtime.provider.ts/js`
- `server/modules/providers/list/<provider>/<provider>.provider.ts`
- `server/modules/agent/agent.routes.ts`
- `server/index.ts`

If the provider is visible in the UI, update:

- provider model fallback files under `server/modules/providers/list/<provider>/`
- `src/components/chat/hooks/useChatProviderState.ts`
- `src/components/chat/view/subcomponents/ProviderSelectionEmptyState.tsx`
- `src/components/provider-auth/view/ProviderLoginModal.tsx`
- `src/components/mcp/constants.ts`

### Streaming contract for token-stream providers

- Emit deltas that concatenate in order to the final text, not cumulative
  snapshots.
- Route deltas through the shared `createDeltaBatcher`.
- Publish the previous channel before switching between thinking and text.
- Add a runtime fixture assertion that the concatenated deltas equal the final
  text exactly. Frontend render throttling cannot fix duplicated cumulative
  text.

## Minimal Wrapper Template

```ts
import { AbstractProvider } from '@/modules/providers/shared/base/abstract.provider.js';
import { <Provider>ProviderAuth } from './<provider>-auth.provider.js';
import { <Provider>ProviderModels } from './<provider>-models.provider.js';
import { <Provider>McpProvider } from './<provider>-mcp.provider.js';
import { <provider>Runtime } from './<provider>-runtime.provider.js';
import { <Provider>SkillsProvider } from './<provider>-skills.provider.js';
import { <Provider>SessionsProvider } from './<provider>-sessions.provider.js';
import { <Provider>SessionSynchronizer } from './<provider>-session-synchronizer.provider.js';
import type {
  IProviderAuth,
  IProviderMcp,
  IProviderModels,
  IProviderRuntime,
  IProviderSessionSynchronizer,
  IProviderSessions,
  IProviderSkills,
} from '@/shared/interfaces.js';

export class <Provider>Provider extends AbstractProvider {
  readonly runtime: IProviderRuntime = <provider>Runtime;
  readonly models: IProviderModels = new <Provider>ProviderModels();
  readonly auth: IProviderAuth = new <Provider>ProviderAuth();
  readonly mcp: IProviderMcp = new <Provider>McpProvider();
  readonly skills: IProviderSkills = new <Provider>SkillsProvider();
  readonly sessions: IProviderSessions = new <Provider>SessionsProvider();
  readonly sessionSynchronizer: IProviderSessionSynchronizer =
    new <Provider>SessionSynchronizer();

  constructor() {
    super('<provider>');
  }
}
```

## Minimal Skills Template

```ts
import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';

export class <Provider>SkillsProvider extends SkillsProvider {
  constructor() {
    super('<provider>');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    return [
      {
        scope: 'project',
        rootDir: path.join(workspacePath, '.<provider>', 'skills'),
        commandPrefix: '/',
      },
    ];
  }
}
```

## Minimal Session Sync Template

```ts
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';

export class <Provider>SessionSynchronizer implements IProviderSessionSynchronizer {
  async synchronize(since?: Date): Promise<number> {
    return 0;
  }

  async synchronizeFile(filePath: string): Promise<string | null> {
    return null;
  }
}
```

## AI Prompt Template

Use this prompt when asking an AI agent to add a provider:

```text
Add a new provider "<provider>" using the current provider module architecture.

Requirements:
1) Create:
    - server/modules/providers/list/<provider>/<provider>.provider.ts
    - server/modules/providers/list/<provider>/<provider>-runtime.provider.ts/js
   - server/modules/providers/list/<provider>/<provider>-auth.provider.ts
   - server/modules/providers/list/<provider>/<provider>-models.provider.ts
   - server/modules/providers/list/<provider>/<provider>-mcp.provider.ts
   - server/modules/providers/list/<provider>/<provider>-skills.provider.ts
   - server/modules/providers/list/<provider>/<provider>-sessions.provider.ts
   - server/modules/providers/list/<provider>/<provider>-session-synchronizer.provider.ts
2) Register in:
    - server/modules/providers/provider.registry.ts
    - server/modules/providers/provider.routes.ts
   - server/shared/types.ts LLMProvider
   - src/types/app.ts LLMProvider
3) Mirror the nearest existing provider implementation for file naming, style,
   and error handling.
4) Implement skills support with SkillsProvider and the current skill roots.
5) Implement session synchronization if the provider stores transcript files.
6) Ensure sessions use unique ids, safe path handling, and correct pagination.
7) Keep `sessions` and `sessionSynchronizer` separate.
8) Run:
   - npx eslint <touched files>
   - npx tsc --noEmit -p server/tsconfig.json
```

## Frontend And Acceptance Checklist

Use this checklist for the gates that the provider module layout does not
cover. Skip an item only with an explicit reason in the handoff notes.

Frontend:

- [ ] Provider id, display name, logo, and i18n strings are wired.
- [ ] Model, permission mode, effort, and provider-specific settings are exposed.
- [ ] Streaming deltas merge by stable id without duplicating the full text.
- [ ] Tool input, output, error, denied, cancelled, and stopped states render.
- [ ] Task/Todo/Workflow items render only from structured provider data and
      always reach a terminal state.
- [ ] Session resume, history loading, and Token Usage render correctly, or the
      UI shows `unsupported`.
- [ ] Mobile and other alternate entry points are checked.

Tests and acceptance:

- [ ] Runtime unit tests cover normal output, failure, unknown events, invalid
      JSON, and process exit.
- [ ] Session/normalizer tests cover stable ids, deduplication, and pagination.
- [ ] MCP, skills, auth, and path/URL safety tests pass.
- [ ] API route tests pass.
- [ ] WebSocket integration tests cover runtime → store → frontend state.
- [ ] Frontend store/renderer tests cover terminal states and duplicate
      suppression.
- [ ] A real CLI smoke run covers one text turn and one tool lifecycle.
- [ ] Large sessions, slow tasks, cancellation, and repeated triggers are
      exercised.
- [ ] Typecheck, lint, relevant unit tests, and builds pass.

For read-only adapter verification and failure triage, follow
`.agents/skills/provider-adapter-verification/SKILL.md`.

## Validation

After adding or changing a provider, run the relevant checks:

```bash
npx eslint server/modules/providers/**/*.ts server/shared/types.ts server/shared/interfaces.ts
npx tsc --noEmit -p server/tsconfig.json
```

Useful tests in this repo:

- `server/modules/providers/tests/mcp.test.ts`
- `server/modules/providers/tests/skills.test.ts`
- `server/modules/providers/tests/opencode-sessions.test.ts`

If you touch sessions or session synchronization, add or update focused tests
alongside the implementation.

## Common Mistakes

- Adding provider files but forgetting `provider.registry.ts` or
  `provider.routes.ts`.
- Adding a live runtime without exposing it from the provider wrapper.
- Updating backend provider ids but not `src/types/app.ts` or the frontend
  provider constants.
- Omitting `runtime`, `skills`, or `sessionSynchronizer` from the wrapper.
- Returning duplicate normalized message ids for split content.
- Treating `limit === 0` as unbounded history.
- Building file paths from raw session ids without validation.
- Hardcoding a skill root without checking the provider's actual discovery rules.
- Forgetting that Claude plugin skills are discovered differently from normal
  user/project skill folders.
- Assuming one provider's MCP config file format works for the others.

## Definition Of Done

A provider is not "fully integrated" until all of the following hold:

- [ ] The capability matrix records what the provider supports and what it does
      not.
- [ ] Runtime handles normal output, errors, abnormal exit, and cancellation.
- [ ] Tools and tasks use stable ids and always reach a terminal state.
- [ ] Native Task/Todo/Workflow events are adapted; unsupported capabilities are
      not faked.
- [ ] Session create/resume/history and synchronization/watcher paths are
      verified.
- [ ] MCP, skills, auth, and permission boundaries are verified.
- [ ] Token Usage is supported or explicitly returns `unsupported`.
- [ ] Frontend message, tool, task, error, and cancellation states are verified.
- [ ] Unit, API/WebSocket integration, and required end-to-end checks pass.
- [ ] Logs redact secrets and unknown events remain diagnosable.
- [ ] Provider README, public API docs/examples, and i18n are updated.
