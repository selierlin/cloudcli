#!/usr/bin/env node
// Probes traecli for the intermittent "This mode is exclusive to Pro users (1005)"
// error until a deadline and records one JSON line per probe.
//
// Usage:
//   node scripts/spikes/probe-traecli-1005.mjs --once
//   node scripts/spikes/probe-traecli-1005.mjs --loop --until "2026-12-16T09:00:00+08:00" --interval 600
//   node scripts/spikes/probe-traecli-1005.mjs --report
//
// Probe command: traecli exec --ephemeral ... -m <model> "只回复：正常"
// Records: timestamp, model, status (ok / pro_only / timeout / other), error code, duration, tokens.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TRAECLI = path.join(os.homedir(), '.local', 'bin', 'traecli');
const OUT_DIR = path.join(os.homedir(), '.cloudcli', 'diagnostics', 'traecli-1005-probe');
const LOG_FILE = path.join(OUT_DIR, 'probes.jsonl');
const PID_FILE = path.join(OUT_DIR, 'probe.pid');
const DEFAULT_MODELS = ['DeepSeek-V4.1-Flash', 'Qwen3.8-Flash'];
const PROMPT = '只回复：正常';
const PROBE_TIMEOUT_MS = 45_000;

function parseArgs(argv) {
  const args = { once: false, loop: false, report: false, interval: 600, models: DEFAULT_MODELS, until: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--once') args.once = true;
    else if (a === '--loop') args.loop = true;
    else if (a === '--report') args.report = true;
    else if (a === '--interval') {
      const raw = argv[++i];
      const parsed = Number(raw);
      if (raw === undefined || raw === '' || !Number.isFinite(parsed) || parsed <= 0) {
        console.error(`无效的 --interval: ${raw}`);
        process.exit(1);
      }
      args.interval = parsed;
    }
    else if (a === '--models') {
      const raw = argv[++i];
      const models = typeof raw === 'string' && !raw.startsWith('--')
        ? raw.split(',').map((s) => s.trim()).filter(Boolean)
        : [];
      if (models.length === 0) {
        console.error(`无效的 --models: ${raw}`);
        process.exit(1);
      }
      args.models = models;
    }
    else if (a === '--until') args.until = argv[++i];
  }
  if (!args.until) {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    args.until = d.toISOString();
  }
  return args;
}

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const localStamp = (d = new Date()) => d.toLocaleString('sv-SE', { hour12: false });

function probeModel(model) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(TRAECLI, [
      'exec',
      '--ephemeral',
      '--skip-git-repo-check',
      '-C', '/tmp',
      '-m', model,
      PROMPT,
    ], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, PROBE_TIMEOUT_MS);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ts: new Date().toISOString(),
        ts_local: localStamp(new Date()),
        model,
        status: 'other',
        error_code: null,
        message: error.message.slice(0, 300),
        duration_ms: Date.now() - started,
        exit_code: null,
        tokens: null,
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      const cleanErr = stripAnsi(stderr);
      const combined = `${stdout}\n${cleanErr}`;
      const tokenMatch = combined.match(/tokens used\s*\n?\s*([\d,]+)/i);

      let status;
      let errorCode = null;
      let message = '';
      if (timedOut) {
        status = 'timeout';
        message = `timed out after ${PROBE_TIMEOUT_MS}ms`;
      } else if (code === 0) {
        status = 'ok';
      } else {
        const errorLines = cleanErr.split('\n').filter((l) => /ERROR|error/i.test(l));
        const lastLine = errorLines[errorLines.length - 1] || cleanErr.trim().split('\n').pop() || '';
        const codeMatch = cleanErr.match(/code=(\d+)/) || lastLine.match(/\((\d+)\)/);
        errorCode = codeMatch ? Number(codeMatch[1]) : null;
        const msgMatch = lastLine.match(/(?:Trae chat error:|ERROR:)\s*(.+?)(?:\s*\((\d+)\))?\s*(?:code=\d+)?$/);
        message = (msgMatch ? msgMatch[1] : lastLine).trim().slice(0, 300);
        status = errorCode === 1005 || /exclusive to Pro users/i.test(cleanErr) ? 'pro_only' : 'other';
      }

      resolve({
        ts: new Date().toISOString(),
        ts_local: localStamp(new Date()),
        model,
        status,
        error_code: errorCode,
        message,
        duration_ms: durationMs,
        exit_code: timedOut ? null : code,
        tokens: tokenMatch ? Number(tokenMatch[1].replace(/,/g, '')) : null,
      });
    });
  });
}

function appendRecord(record) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.appendFileSync(LOG_FILE, `${JSON.stringify(record)}\n`);
}

async function probeRound(models) {
  const records = [];
  for (const model of models) {
    const record = await probeModel(model);
    appendRecord(record);
    records.push(record);
  }
  return records;
}

function printRound(records) {
  for (const r of records) {
    const detail = r.status === 'ok' ? `ok (${r.tokens ?? '?'} tokens)` : `${r.status}${r.error_code ? ` (${r.error_code})` : ''}`;
    console.log(`${r.ts_local}  ${r.model.padEnd(20)}  ${detail}  ${r.duration_ms}ms`);
  }
}

function readRecords() {
  if (!fs.existsSync(LOG_FILE)) return [];
  return fs.readFileSync(LOG_FILE, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter(Boolean);
}

function buildReport(records) {
  if (records.length === 0) return '还没有探测记录。';
  const byModel = new Map();
  for (const r of records) {
    if (!byModel.has(r.model)) byModel.set(r.model, []);
    byModel.get(r.model).push(r);
  }
  const lines = [];
  const first = records[0];
  const last = records[records.length - 1];
  lines.push(`探测记录数: ${records.length}  区间: ${first.ts_local} ~ ${last.ts_local}`);
  lines.push('');
  lines.push('== 按模型汇总 ==');
  for (const [model, rows] of byModel) {
    const counts = { ok: 0, pro_only: 0, timeout: 0, other: 0 };
    for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
    const okRate = ((counts.ok / rows.length) * 100).toFixed(1);
    const firstFail = rows.find((r) => r.status !== 'ok');
    const lastFail = [...rows].reverse().find((r) => r.status !== 'ok');
    const tokens = rows.reduce((sum, r) => sum + (r.tokens ?? 0), 0);
    lines.push(`${model}: ${rows.length} 次 | ok=${counts.ok} (${okRate}%) pro_only=${counts.pro_only} timeout=${counts.timeout} other=${counts.other} | tokens=${tokens}`);
    if (firstFail) lines.push(`  首次失败: ${firstFail.ts_local} (${firstFail.status}); 最近失败: ${lastFail.ts_local}`);
  }
  lines.push('');
  lines.push('== 按小时（本地时间） ==');
  const byHour = new Map();
  for (const r of records) {
    const hour = r.ts_local.slice(0, 13) + ':00';
    const key = `${hour} ${r.model}`;
    if (!byHour.has(key)) byHour.set(key, { ok: 0, pro_only: 0, other: 0 });
    const bucket = byHour.get(key);
    if (r.status === 'ok') bucket.ok++;
    else if (r.status === 'pro_only') bucket.pro_only++;
    else bucket.other++;
  }
  for (const [key, c] of byHour) {
    lines.push(`${key}  ok=${c.ok} pro_only=${c.pro_only} other=${c.other}`);
  }
  lines.push('');
  lines.push('== 最近 20 条 ==');
  for (const r of records.slice(-20)) {
    const detail = r.status === 'ok' ? 'ok' : `${r.status}${r.error_code ? ` (${r.error_code})` : ''}`;
    lines.push(`${r.ts_local}  ${r.model.padEnd(20)}  ${detail}`);
  }
  return lines.join('\n');
}

function runReport() {
  const report = buildReport(readRecords());
  console.log(report);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'report.txt'), `${report}\n`);
}

async function runLoop(untilMs, intervalSec, models) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (fs.existsSync(PID_FILE)) {
    const oldPid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    if (oldPid && oldPid !== process.pid) {
      try {
        process.kill(oldPid, 0);
        console.error(`已有探测进程在运行 (pid ${oldPid})，退出。`);
        process.exit(1);
      } catch {
        // 旧 pid 已不存在，继续。
      }
    }
  }
  fs.writeFileSync(PID_FILE, String(process.pid));
  const cleanup = () => {
    try { fs.unlinkSync(PID_FILE); } catch {}
  };
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('exit', cleanup);

  console.log(`[probe] start pid=${process.pid} models=${models.join(',')} interval=${intervalSec}s until=${new Date(untilMs).toLocaleString('sv-SE', { hour12: false })}`);
  while (Date.now() < untilMs) {
    const roundStart = Date.now();
    try {
      const records = await probeRound(models);
      printRound(records);
      const report = buildReport(readRecords());
      fs.writeFileSync(path.join(OUT_DIR, 'report.txt'), `${report}\n`);
    } catch (error) {
      console.error(`[probe] round failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const sleepMs = Math.min(intervalSec * 1000, Math.max(0, untilMs - Date.now()));
    if (sleepMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
  }
  runReport();
  cleanup();
}

const args = parseArgs(process.argv.slice(2));
if (args.report) {
  runReport();
} else if (args.loop) {
  const untilMs = Date.parse(args.until);
  if (Number.isNaN(untilMs)) {
    console.error(`无效的 --until: ${args.until}`);
    process.exit(1);
  }
  await runLoop(untilMs, args.interval, args.models);
} else if (args.once) {
  const records = await probeRound(args.models);
  printRound(records);
} else {
  console.log('用法: --once | --loop [--until ISO] [--interval seconds] [--models a,b] | --report');
}
