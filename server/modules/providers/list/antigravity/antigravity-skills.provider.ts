import os from 'node:os';
import path from 'node:path';

import { getAntigravityUserSkillsDir } from '@/modules/providers/list/antigravity/antigravity-auth.provider.js';
import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';
import { addUniqueProviderSkillSource } from '@/shared/utils.js';

/**
 * The CLI invokes a skill as `/<name>`; verified against 1.5.32 by asking a
 * session for the form, and by confirming a `<workspace>/.agents/skills/<name>`
 * directory becomes visible to it.
 */
const antigravitySkillCommand = (skillName: string): string => `/${skillName}`;

/**
 * Provider registry skills adapter for the Antigravity CLI's skill roots.
 *
 * The CLI discovers customizations from two roots: the global one
 * (`~/.gemini/config`, so skills live in `skills/`) and the workspace's
 * `.agents` directory. `~/.agents/skills` is read too — on this machine it is
 * the shared dotfiles tree the other harnesses use, and the CLI treats a
 * `.agents` folder as a customization root wherever it finds one.
 *
 * Consumed by `providerSkillsService` (the settings Skills surface).
 */
export class AntigravitySkillsProvider extends SkillsProvider {
  constructor() {
    super('antigravity');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const sources: ProviderSkillSource[] = [];
    const seenRootDirs = new Set<string>();

    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'user',
      rootDir: getAntigravityUserSkillsDir(),
      recursive: true,
      commandForSkill: antigravitySkillCommand,
    });

    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'user',
      rootDir: path.join(os.homedir(), '.agents', 'skills'),
      recursive: true,
      commandForSkill: antigravitySkillCommand,
    });

    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'project',
      rootDir: path.join(workspacePath, '.agents', 'skills'),
      recursive: true,
      commandForSkill: antigravitySkillCommand,
    });

    return sources;
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return {
      scope: 'user',
      rootDir: getAntigravityUserSkillsDir(),
      commandForSkill: antigravitySkillCommand,
    };
  }
}
