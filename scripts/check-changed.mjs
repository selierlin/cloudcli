#!/usr/bin/env node
/**
 * Runs only the checks and tests that sit next to the files changed on this
 * branch, plus the whole-repo knip scan (it takes about a second). Full
 * `typecheck`, `lint` and both test suites still run in CI on every push; this
 * script is the fast local feedback loop.
 *
 * Deliberately not using vitest's `--related`: in this repo it expands to most
 * of the suite (the shared modules reach almost every test), which costs more
 * than running the full suite. Matching by test-file name next to the changed
 * file is the cheap approximation.
 *
 * Usage:
 *   npm run check:changed
 *   node scripts/check-changed.mjs --base origin/main --no-cache --verbose
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CACHE_PATH = path.join(ROOT, 'node_modules', '.cache', 'check-changed.json');
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const TEST_FILE_PATTERN = /\.test\.(ts|tsx|js|jsx|mjs|cjs)$/;
const CONFIG_FILES = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'server/tsconfig.json',
  'vitest.config.ts',
  'vitest.setup.ts',
  '.oxlintrc.json',
  'vite.config.js',
  'knip.jsonc',
]);

function binary(name) {
  return path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name);
}

function parseArgs(argv) {
  const options = { base: null, cache: true, verbose: false, list: false };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--base') {
      options.base = argv[index + 1] ?? null;
      index += 1;
    } else if (arg.startsWith('--base=')) {
      options.base = arg.slice('--base='.length);
    } else if (arg === '--no-cache') {
      options.cache = false;
    } else if (arg === '--verbose') {
      options.verbose = true;
    } else if (arg === '--list') {
      options.list = true;
    }
  }

  return options;
}

function git(args) {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function resolveBase(explicitBase) {
  if (explicitBase) {
    return {
      ref: git(['rev-parse', explicitBase]) || explicitBase,
      label: explicitBase,
    };
  }

  // Prefer the branch's own upstream: a feature branch may sit far ahead of
  // main, and diffing against main would turn every run into a full check.
  const upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (upstream) {
    const mergeBase = git(['merge-base', 'HEAD', upstream]);
    if (mergeBase) {
      return { ref: mergeBase, label: upstream };
    }
  }

  for (const candidate of ['origin/main', 'origin/master', 'main', 'master']) {
    const mergeBase = git(['merge-base', 'HEAD', candidate]);
    if (mergeBase) {
      return { ref: mergeBase, label: candidate };
    }
  }

  const previous = git(['rev-parse', 'HEAD~1']);
  return previous
    ? { ref: previous, label: 'HEAD~1' }
    : { ref: git(['rev-parse', 'HEAD']), label: 'HEAD' };
}

function changedFiles(baseRef) {
  const fromBase = git(['diff', '--name-only', '--no-renames', baseRef]).split('\n');
  const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n');
  return [...new Set([...fromBase, ...untracked])]
    .map((file) => file.trim())
    .filter(Boolean)
    .filter((file) => existsSync(path.join(ROOT, file)));
}

function isCodeFile(file) {
  return CODE_EXTENSIONS.has(path.extname(file));
}

function walkTests(directory) {
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    return [];
  }
  return readdirSync(directory)
    .filter((entry) => TEST_FILE_PATTERN.test(entry))
    .map((entry) => path.join(directory, entry));
}

/**
 * Finds test files whose name is the changed source file's name plus a suffix,
 * looking in the file's own directory and the nearest `tests/` folders.
 */
function findRelatedTests(file) {
  const { dir, base } = path.parse(file);
  const stem = base.replace(/\.[^.]+$/, '');
  const candidates = [
    dir,
    path.join(dir, 'tests'),
    path.join(path.dirname(dir), 'tests'),
    path.join(path.dirname(path.dirname(dir)), 'tests'),
  ];

  const matches = new Set();
  for (const candidate of candidates) {
    for (const testPath of walkTests(candidate)) {
      const testStem = path.basename(testPath).replace(TEST_FILE_PATTERN, '');
      if (testStem === stem || testStem.startsWith(`${stem}.`) || stem.startsWith(`${testStem}.`)) {
        matches.add(path.relative(ROOT, testPath));
      }
    }
  }
  return [...matches];
}

function fingerprint(files) {
  const hash = createHash('sha256');
  for (const file of [...files].sort()) {
    const stat = statSync(path.join(ROOT, file));
    hash.update(`${file}:${stat.size}:${stat.mtimeMs}\n`);
  }
  return hash.digest('hex');
}

function readCache() {
  try {
    return JSON.parse(readFileSync(CACHE_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function writeCache(value) {
  mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
  writeFileSync(CACHE_PATH, `${JSON.stringify(value, null, 2)}\n`);
}

function run(command, args, label) {
  if (process.env.CHECK_CHANGED_VERBOSE) {
    console.log(`$ ${command} ${args.join(' ')}`);
  }
  console.log(`\n▶ ${label}`);
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      // The server suite needs a master key even when no encrypted value exists.
      CLOUDCLI_MASTER_KEY: process.env.CLOUDCLI_MASTER_KEY
        || '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    },
  });

  if (result.status !== 0) {
    console.error(`\n✖ ${label} failed.`);
    process.exit(result.status ?? 1);
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.verbose) {
    process.env.CHECK_CHANGED_VERBOSE = '1';
  }

  const base = resolveBase(options.base);
  const files = changedFiles(base.ref);

  if (files.length === 0) {
    console.log(`No changes against ${base.label}. Nothing to check.`);
    return;
  }

  const cache = readCache();
  const key = fingerprint(files);

  if (options.cache && cache[key]) {
    console.log(`No changes since the last successful run (${files.length} file(s)).`);
    console.log('Use --no-cache to run again.');
    return;
  }

  const serverCode = files.filter((file) => file.startsWith('server/') && isCodeFile(file));
  const clientCode = files.filter((file) => (file.startsWith('src/') || file.startsWith('shared/')) && isCodeFile(file));
  const configChanged = files.some((file) => CONFIG_FILES.has(file));

  const serverTests = new Set();
  const clientTests = new Set();
  for (const file of [...serverCode, ...clientCode]) {
    for (const test of findRelatedTests(file)) {
      if (test.startsWith('server/')) {
        serverTests.add(test);
      } else {
        clientTests.add(test);
      }
    }
  }

  const plan = [];
  if (configChanged) {
    plan.push({ label: 'Typecheck (client + server) — config changed', command: 'npm', args: ['run', 'typecheck'] });
  } else {
    if (serverCode.length > 0) {
      plan.push({ label: 'Typecheck (server)', command: binary('tsc'), args: ['--noEmit', '-p', 'server/tsconfig.json'] });
    }
    if (clientCode.length > 0) {
      plan.push({ label: 'Typecheck (client)', command: binary('tsc'), args: ['--noEmit', '-p', 'tsconfig.json'] });
    }
  }

  if (serverTests.size > 0) {
    plan.push({
      label: `Server tests (${serverTests.size} file(s))`,
      command: binary('tsx'),
      args: ['--tsconfig', 'server/tsconfig.json', '--test', ...serverTests],
    });
  }
  if (clientTests.size > 0) {
    plan.push({
      label: `Client tests (${clientTests.size} file(s))`,
      command: binary('vitest'),
      args: ['run', ...clientTests],
    });
  }

  const lintable = [...serverCode, ...clientCode];
  if (lintable.length > 0) {
    plan.push({ label: `Lint (${lintable.length} changed file(s))`, command: binary('oxlint'), args: lintable });
    plan.push({
      label: 'Lint suppressions (changed files)',
      command: process.execPath,
      args: ['scripts/check-suppression-reasons.mjs', ...lintable],
    });
  }

  plan.push({
    label: 'Unused files & dependencies (knip)',
    command: binary('knip'),
    args: ['--include', 'files,dependencies,unlisted,unresolved,binaries'],
  });

  if (options.list) {
    for (const step of plan) {
      console.log(`- ${step.label}`);
    }
    return;
  }

  if (plan.length === 0) {
    console.log(`No code changes against ${base.label}. Nothing to check.`);
    return;
  }

  console.log(`Checking ${files.length} changed file(s) against ${base.label}.`);
  for (const step of plan) {
    run(step.command, step.args, step.label);
  }

  if (options.cache) {
    cache[key] = { at: new Date().toISOString(), files: files.length };
    writeCache(cache);
  }

  console.log('\n✔ Changed checks passed.');
}

main();
