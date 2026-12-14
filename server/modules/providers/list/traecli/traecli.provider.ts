import { TraecliProviderAuth } from '@/modules/providers/list/traecli/traecli-auth.provider.js';
import { TraecliForkProvider } from '@/modules/providers/list/traecli/traecli-fork.provider.js';
import { TraecliMcpProvider } from '@/modules/providers/list/traecli/traecli-mcp.provider.js';
import { TraecliProviderModels } from '@/modules/providers/list/traecli/traecli-models.provider.js';
import { traecliRuntime } from '@/modules/providers/list/traecli/traecli-runtime.provider.js';
import { TraecliSessionSynchronizer } from '@/modules/providers/list/traecli/traecli-session-synchronizer.provider.js';
import { TraecliSessionsProvider } from '@/modules/providers/list/traecli/traecli-sessions.provider.js';
import { TraecliSkillsProvider } from '@/modules/providers/list/traecli/traecli-skills.provider.js';
import { AbstractProvider } from '@/modules/providers/shared/base/abstract.provider.js';
import type {
  IProviderAuth,
  IProviderFork,
  IProviderModels,
  IProviderRuntime,
  IProviderSessionSynchronizer,
  IProviderSkills,
  IProviderSessions,
} from '@/shared/interfaces.js';

/**
 * Provider facade for TRAE CLI.
 *
 * Live chat runs over the CLI's own ACP server (`traecli acp serve`); history
 * is read from its per-thread rollout JSONL, and the session index comes from
 * its `threads` SQLite store. MCP is harness-managed through `traecli mcp`, so
 * the adapter is read-only. `fork` materialises ACP's `session/fork`, which
 * powers whole-session forking, "fork from here", side questions and edits.
 */
export class TraecliProvider extends AbstractProvider {
  readonly runtime: IProviderRuntime = traecliRuntime;
  readonly models: IProviderModels = new TraecliProviderModels();
  readonly mcp = new TraecliMcpProvider();
  readonly auth: IProviderAuth = new TraecliProviderAuth();
  readonly skills: IProviderSkills = new TraecliSkillsProvider();
  readonly sessions: IProviderSessions = new TraecliSessionsProvider();
  readonly sessionSynchronizer: IProviderSessionSynchronizer = new TraecliSessionSynchronizer();
  readonly fork: IProviderFork = new TraecliForkProvider();

  constructor() {
    super('traecli');
  }
}
