import os from 'node:os';
import path from 'node:path';

import { getTraeSkillsDir } from '@/modules/providers/list/traecli/traecli-models.provider.js';
import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';
import { addUniqueProviderSkillSource } from '@/shared/utils.js';

/**
 * TRAE CLI invokes a skill in a session as `/<name>` (slash command), matching
 * its `/skills` picker. Kept as a full command builder so the syntax lives in
 * one place if it turns out to differ.
 */
const traecliSkillCommand = (skillName: string): string => `/${skillName}`;

/**
 * Provider registry skills adapter for TRAE CLI's user and project skill roots.
 *
 * Consumed by `providerSkillsService` (the settings Skills surface). TRAE CLI
 * discovers `<state root>/skills` and `<workspace>/.trae/skills`; the bundled
 * `.system` skills are listed too because they are visible in `/skills`, while
 * plugin-provided skills are left to the CLI's plugin manager.
 *
 * The shared `~/.agents/skills` root is also read: on this machine it is a
 * dotfiles symlink to the canonical `.agents/skills`, and TRAE CLI scans it
 * when the account enables that resource directory.
 */
export class TraecliSkillsProvider extends SkillsProvider {
  constructor() {
    super('traecli');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const sources: ProviderSkillSource[] = [];
    const seenRootDirs = new Set<string>();

    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'user',
      rootDir: getTraeSkillsDir(),
      recursive: true,
      commandForSkill: traecliSkillCommand,
    });

    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'user',
      rootDir: path.join(os.homedir(), '.agents', 'skills'),
      recursive: true,
      commandForSkill: traecliSkillCommand,
    });

    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'project',
      rootDir: path.join(workspacePath, '.trae', 'skills'),
      recursive: true,
      commandForSkill: traecliSkillCommand,
    });

    return sources;
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return {
      scope: 'user',
      rootDir: getTraeSkillsDir(),
      commandForSkill: traecliSkillCommand,
    };
  }
}
