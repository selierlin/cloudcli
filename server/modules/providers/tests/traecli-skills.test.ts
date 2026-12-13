import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { TraecliSkillsProvider } from '@/modules/providers/list/traecli/traecli-skills.provider.js';

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  (os as unknown as { homedir: () => string }).homedir = () => nextHomeDir;
  return () => {
    (os as unknown as { homedir: () => string }).homedir = original;
  };
};

const skillMd = (name: string, description: string): string => (
  `---\nname: ${name}\ndescription: ${description}\n---\n\nDo a thing.\n`
);

test('discovers user and project skills, including the shared ~/.agents/skills root', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'traecli-skills-test-'));
  const restoreHomeDir = patchHomeDir(root);
  try {
    const workspace = path.join(root, 'workspace');
    const roots = [
      [path.join(root, '.trae', 'skills', 'native'), 'native'],
      // The shared root is normally a dotfiles symlink; path traversal follows it.
      [path.join(root, '.agents', 'skills', 'shared'), 'shared'],
      [path.join(workspace, '.trae', 'skills', 'project'), 'project'],
    ];
    for (const [directory, name] of roots) {
      await mkdir(directory!, { recursive: true });
      await writeFile(path.join(directory!, 'SKILL.md'), skillMd(name!, `${name!} skill`));
    }

    const skills = await new TraecliSkillsProvider().listSkills({ workspacePath: workspace });
    const byCommand = new Map(skills.map((skill) => [skill.command, skill]));
    assert.deepEqual([...byCommand.keys()].sort(), ['/native', '/project', '/shared']);
    assert.equal(byCommand.get('/shared')?.scope, 'user');
    assert.equal(byCommand.get('/project')?.scope, 'project');
  } finally {
    restoreHomeDir();
    await rm(root, { recursive: true, force: true });
  }
});

test('lists a skill once when ~/.trae/skills is a symlink to ~/.agents/skills', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'traecli-skills-dedupe-'));
  const restoreHomeDir = patchHomeDir(root);
  try {
    const agentsSkills = path.join(root, '.agents', 'skills');
    await mkdir(path.join(agentsSkills, 'shared'), { recursive: true });
    await writeFile(path.join(agentsSkills, 'shared', 'SKILL.md'), skillMd('shared', 'Shared skill'));
    await mkdir(path.join(root, '.trae'), { recursive: true });
    await symlink(path.join('..', '.agents', 'skills'), path.join(root, '.trae', 'skills'));

    const skills = await new TraecliSkillsProvider().listSkills({ workspacePath: root });
    assert.deepEqual(skills.map((skill) => skill.command), ['/shared']);
  } finally {
    restoreHomeDir();
    await rm(root, { recursive: true, force: true });
  }
});

test('keeps the first copy when two roots declare the same skill name', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'traecli-skills-name-dedupe-'));
  const restoreHomeDir = patchHomeDir(root);
  try {
    const native = path.join(root, '.trae', 'skills', '.system', 'skill-creator');
    const shared = path.join(root, '.agents', 'skills', '.system', 'skill-creator');
    for (const directory of [native, shared]) {
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, 'SKILL.md'), skillMd('skill-creator', path.basename(path.dirname(directory))));
    }

    const skills = await new TraecliSkillsProvider().listSkills({ workspacePath: root });
    assert.equal(skills.filter((skill) => skill.command === '/skill-creator').length, 1);
    assert.ok(skills[0]!.sourcePath.endsWith(path.join('.trae', 'skills', '.system', 'skill-creator', 'SKILL.md')));
  } finally {
    restoreHomeDir();
    await rm(root, { recursive: true, force: true });
  }
});
