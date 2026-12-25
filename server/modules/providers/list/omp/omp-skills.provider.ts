import os from 'node:os';
import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';
import { addUniqueProviderSkillSource, findNearestGitRoot } from '@/shared/utils.js';
import { getOmpAgentDir } from '@/modules/providers/list/omp/omp-models.provider.js';

/**
 * OMP invokes a skill as `/skill:name` (its `skills.enableSkillCommands`
 * option registers exactly that form), which `commandForSkill` spells out
 * because `commandPrefix` only supports the `/` and `$` one-character forms.
 */
const ompSkillCommand = (skillName: string): string => `/skill:${skillName}`;

/**
 * Provider registry skills adapter for OMP.
 *
 * OMP discovers skills from its own roots plus the Agent Dirs, Claude, Codex
 * and OpenCode compatibility roots (see `@oh-my-pi/pi-coding-agent`'s
 * `src/discovery/*`):
 *   user:    `<agentDir>/skills`, `~/.agent/skills`, `~/.agents/skills`
 *   project: `.omp/skills`, `.agent/skills`, `.agents/skills`, `.claude/skills`
 *            at the cwd and its ancestors up to the nearest git root; outside
 *            a repo the walk runs up to the filesystem root, stopping at home
 *            when home is an ancestor, and always skipping home itself;
 *            `.codex/skills` and `.opencode/skills` at the cwd only
 * `${workspace}/.pi/skills` is deliberately absent: OMP's `skills.enablePiProject`
 * claims Pi project compatibility, but a probe skill placed there was not
 * discovered while its siblings in the other roots were.
 */
export class OmpSkillsProvider extends SkillsProvider {
  constructor() {
    super('omp');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const sources: ProviderSkillSource[] = [];
    const seenRootDirs = new Set<string>();

    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'user',
      rootDir: path.join(getOmpAgentDir(), 'skills'),
      recursive: true,
      commandForSkill: ompSkillCommand,
    });
    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'user',
      rootDir: path.join(os.homedir(), '.agent', 'skills'),
      recursive: true,
      commandForSkill: ompSkillCommand,
    });
    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'user',
      rootDir: path.join(os.homedir(), '.agents', 'skills'),
      recursive: true,
      commandForSkill: ompSkillCommand,
    });

    const homeDir = path.resolve(os.homedir());
    const repoRoot = await findNearestGitRoot(workspacePath);
    const stopDir = repoRoot ? path.resolve(repoRoot) : homeDir;
    let walkDir = path.resolve(workspacePath);
    while (true) {
      if (walkDir !== homeDir) {
        for (const configDir of ['.omp', '.agent', '.agents', '.claude']) {
          addUniqueProviderSkillSource(sources, seenRootDirs, {
            scope: 'repo',
            rootDir: path.join(walkDir, configDir, 'skills'),
            recursive: true,
            commandForSkill: ompSkillCommand,
          });
        }
      }
      if (walkDir === stopDir) {
        break;
      }
      const parentDir = path.dirname(walkDir);
      if (parentDir === walkDir) {
        break;
      }
      walkDir = parentDir;
    }

    // Codex and OpenCode skill roots are read at the cwd only.
    for (const configDir of ['.codex', '.opencode']) {
      addUniqueProviderSkillSource(sources, seenRootDirs, {
        scope: 'repo',
        rootDir: path.join(workspacePath, configDir, 'skills'),
        recursive: true,
        commandForSkill: ompSkillCommand,
      });
    }

    return sources;
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return {
      scope: 'user',
      rootDir: path.join(getOmpAgentDir(), 'skills'),
      commandForSkill: ompSkillCommand,
    };
  }
}
