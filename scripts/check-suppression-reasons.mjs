#!/usr/bin/env node
/**
 * Requires every lint suppression to say why it exists.
 *
 * An `oxlint-disable`/`eslint-disable` comment without a reason is debt the
 * next reader cannot judge. The convention is `-- <reason>` at the end of the
 * directive. Paired with oxlint's `--report-unused-disable-directives`, this
 * makes stale or unexplained suppressions fail `npm run lint`.
 *
 * Usage:
 *   node scripts/check-suppression-reasons.mjs                 # whole repo
 *   node scripts/check-suppression-reasons.mjs src/a.ts ...    # specific files
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ROOTS = ['src', 'server'];
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const DIRECTIVE = /(?:oxlint|eslint)-disable(?:-next-line|-line)?\s+(.+)/;
const REASON = /\s--\s+\S/;

function walk(directory) {
  const files = [];
  for (const entry of readdirSync(directory)) {
    const fullPath = path.join(directory, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      files.push(...walk(fullPath));
    } else if (CODE_EXTENSIONS.has(path.extname(entry))) {
      files.push(fullPath);
    }
  }
  return files;
}

// Accept explicit files so the incremental gate can scan only what changed.
const requestedFiles = process.argv
  .slice(2)
  .filter((argument) => !argument.startsWith('-'))
  .map((file) => path.resolve(ROOT, file))
  .filter((file) => existsSync(file) && CODE_EXTENSIONS.has(path.extname(file)));

const files = requestedFiles.length > 0
  ? requestedFiles
  : ROOTS.flatMap((root) => walk(path.join(ROOT, root)));

const failures = [];

for (const file of files) {
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    const isComment = trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');
    if (!isComment) return;

    const match = trimmed.match(DIRECTIVE);
    if (!match) return;
    if (!REASON.test(match[1])) {
      failures.push(`${path.relative(ROOT, file)}:${index + 1}: ${trimmed}`);
    }
  });
}

if (failures.length > 0) {
  console.error(`Found ${failures.length} lint suppression(s) without a reason. Add "-- <reason>":\n`);
  for (const failure of failures) {
    console.error(`  ${failure}`);
  }
  process.exit(1);
}

console.log('All lint suppressions include a reason.');
