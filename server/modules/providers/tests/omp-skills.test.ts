import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach } from 'node:test';

import { OmpSkillsProvider } from '@/modules/providers/list/omp/omp-skills.provider.js';

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  (os as unknown as { homedir: () => string }).homedir = () => nextHomeDir;
  return () => {
    (os as unknown as { homedir: () => string }).homedir = original;
  };
};

let restoreHomeDir: (() => void) | null = null;
let tempRoot: string | null = null;
let previousAgentDir: string | undefined;
let previousProfile: string | undefined;

async function withIsolatedSkills(runTest: (root: string) => Promise<void>): Promise<void> {
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  previousProfile = process.env.OMP_PROFILE;
  const root = await mkdtemp(path.join(os.tmpdir(), 'omp-skills-test-'));
  delete process.env.OMP_PROFILE;
  process.env.PI_CODING_AGENT_DIR = path.join(root, '.omp', 'agent');
  restoreHomeDir = patchHomeDir(root);
  tempRoot = root;
  try {
    await runTest(root);
  } finally {
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
    if (previousProfile === undefined) {
      delete process.env.OMP_PROFILE;
    } else {
      process.env.OMP_PROFILE = previousProfile;
    }
    restoreHomeDir();
    restoreHomeDir = null;
    await rm(root, { recursive: true, force: true });
    tempRoot = null;
  }
}

afterEach(() => {
  if (restoreHomeDir) {
    restoreHomeDir();
    restoreHomeDir = null;
  }
  if (tempRoot) {
    void rm(tempRoot, { recursive: true, force: true });
    tempRoot = null;
  }
});

const skillMd = (name: string, description: string): string => (
  `---\nname: ${name}\ndescription: ${description}\n---\n\nDo a thing.\n`
);

test('OMP discovers user skills in agent, .agent and .agents roots', async () => {
  await withIsolatedSkills(async (root) => {
    for (const [dir, name] of [
      ['.omp/agent/skills', 'native-skill'],
      ['.agent/skills', 'agent-skill'],
      ['.agents/skills', 'agents-skill'],
    ]) {
      await mkdir(path.join(root, dir, name), { recursive: true });
      await writeFile(path.join(root, dir, name, 'SKILL.md'), skillMd(name, 'User skill'));
    }

    const skills = await new OmpSkillsProvider().listSkills({ workspacePath: root });
    assert.deepEqual(
      skills.map((skill) => skill.command).sort(),
      ['/skill:agent-skill', '/skill:agents-skill', '/skill:native-skill'],
    );
  });
});

test('OMP discovers project skills in the cwd and ancestors up to the git root', async () => {
  await withIsolatedSkills(async (root) => {
    const repo = path.join(root, 'repo');
    const workspace = path.join(repo, 'packages', 'app');
    await mkdir(path.join(repo, '.git'), { recursive: true });
    const placements = [
      [path.join(workspace, '.agent', 'skills'), 'cwd-agent'],
      [path.join(workspace, '.codex', 'skills'), 'cwd-codex'],
      [path.join(workspace, '.opencode', 'skills'), 'cwd-opencode'],
      [path.join(repo, '.agents', 'skills'), 'root-agents'],
      [path.join(repo, '.claude', 'skills'), 'root-claude'],
    ];
    for (const [dir, name] of placements) {
      await mkdir(path.join(dir, name), { recursive: true });
      await writeFile(path.join(dir, name, 'SKILL.md'), skillMd(name, 'Project skill'));
    }

    const skills = await new OmpSkillsProvider().listSkills({ workspacePath: workspace });
    assert.deepEqual(
      skills.map((skill) => skill.command).sort(),
      [
        '/skill:cwd-agent',
        '/skill:cwd-codex',
        '/skill:cwd-opencode',
        '/skill:root-agents',
        '/skill:root-claude',
      ],
    );
  });
});
