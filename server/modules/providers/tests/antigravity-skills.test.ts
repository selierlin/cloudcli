import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AntigravitySkillsProvider } from '@/modules/providers/list/antigravity/antigravity-skills.provider.js';

async function withIsolatedSkills(runTest: (root: string) => Promise<void>): Promise<void> {
  const previousGeminiDir = process.env.GEMINI_DIR;
  const previousHomeDir = os.homedir;
  const root = await mkdtemp(path.join(os.tmpdir(), 'antigravity-skills-'));
  process.env.GEMINI_DIR = path.join(root, '.gemini');
  (os as unknown as { homedir: () => string }).homedir = () => root;

  try {
    await runTest(root);
  } finally {
    if (previousGeminiDir === undefined) {
      delete process.env.GEMINI_DIR;
    } else {
      process.env.GEMINI_DIR = previousGeminiDir;
    }
    (os as unknown as { homedir: () => string }).homedir = previousHomeDir;
    await rm(root, { recursive: true, force: true });
  }
}

const skillMd = (name: string, description: string): string => (
  `---\nname: ${name}\ndescription: ${description}\n---\n\nDo a thing.\n`
);

test('discovers the CLI global root, ~/.agents/skills and the workspace root', async () => {
  await withIsolatedSkills(async (root) => {
    await mkdir(path.join(root, '.gemini', 'config', 'skills', 'global-one'), { recursive: true });
    await writeFile(
      path.join(root, '.gemini', 'config', 'skills', 'global-one', 'SKILL.md'),
      skillMd('global-one', 'Global skill'),
    );
    await mkdir(path.join(root, '.agents', 'skills', 'shared-one'), { recursive: true });
    await writeFile(path.join(root, '.agents', 'skills', 'shared-one', 'SKILL.md'), skillMd('shared-one', 'Shared skill'));
    await mkdir(path.join(root, 'workspace', '.agents', 'skills', 'project-one'), { recursive: true });
    await writeFile(
      path.join(root, 'workspace', '.agents', 'skills', 'project-one', 'SKILL.md'),
      skillMd('project-one', 'Project skill'),
    );

    const skills = await new AntigravitySkillsProvider().listSkills({
      workspacePath: path.join(root, 'workspace'),
    });

    assert.deepEqual(
      skills.map((skill) => skill.command).sort(),
      ['/global-one', '/project-one', '/shared-one'],
    );
    const byName = new Map(skills.map((skill) => [skill.name, skill]));
    assert.equal(byName.get('global-one')?.scope, 'user');
    assert.equal(byName.get('shared-one')?.scope, 'user');
    assert.equal(byName.get('project-one')?.scope, 'project');
  });
});

test('the global skill source is the CLI config root, not the agents tree', async () => {
  await withIsolatedSkills(async (root) => {
    const source = await (new AntigravitySkillsProvider() as unknown as {
      getGlobalSkillSource(): Promise<{ rootDir: string; scope: string }>;
    }).getGlobalSkillSource();

    assert.equal(source.rootDir, path.join(root, '.gemini', 'config', 'skills'));
    assert.equal(source.scope, 'user');
  });
});
