#!/usr/bin/env node
/**
 * Creates the application-level encryption master key.
 *
 * CloudCLI refuses to start when credentials are already encrypted and no key
 * can be read, so an existing install should run this once before upgrading.
 * The key is written with mode 0600; it is never printed, so it cannot end up
 * in shell history or CI logs.
 *
 * Target resolution (first match):
 *   1. --path <file>
 *   2. CLOUDCLI_MASTER_KEY_FILE
 *   3. ~/.cloudcli/master.key
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function parseArgs(argv) {
  let target = null;
  let force = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--force') {
      force = true;
      continue;
    }
    if (arg === '--path') {
      target = argv[index + 1] ?? null;
      index += 1;
      continue;
    }
    if (arg.startsWith('--path=')) {
      target = arg.slice('--path='.length);
    }
  }

  return { target, force };
}

const { target, force } = parseArgs(process.argv.slice(2));
const keyPath = target
  || process.env.CLOUDCLI_MASTER_KEY_FILE
  || path.join(os.homedir(), '.cloudcli', 'master.key');

if (fs.existsSync(keyPath) && !force) {
  console.error(`Master key already exists at ${keyPath}.`);
  console.error('Refusing to overwrite it: replacing the key makes every encrypted value unreadable.');
  console.error('Pass --force only if you have a backup and intend to re-encrypt from scratch.');
  process.exit(1);
}

fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });

const key = crypto.randomBytes(32).toString('hex');
fs.writeFileSync(keyPath, `${key}\n`, { mode: 0o600 });
// writeFileSync only applies mode when creating; force it for an overwrite too.
fs.chmodSync(keyPath, 0o600);

console.log(`Master key written to ${keyPath} (mode 0600).`);
console.log('Keep this file with your backups. Losing it makes encrypted credentials unrecoverable.');
console.log('For containers or multiple instances, set CLOUDCLI_MASTER_KEY to the same 64-hex value instead.');
