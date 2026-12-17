#!/usr/bin/env node
/**
 * compat-check fixture 自检
 *
 * 用 `fixtures/` 下的固定样本跑各 provider 检查脚本，断言退出码与关键结论。
 * 目的：脚本判定本身可回归 —— 改检查逻辑后能确认「该报的仍然报、该过的不误报」。
 *
 * 用法（在仓库根目录运行）：
 *   node .agents/skills/compat-check/scripts/self-test.mjs
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(scriptDir, '..', 'fixtures');

const CASES = [
  {
    name: 'Claude URL 图片应告警',
    script: 'check-claude-format.mjs',
    fixture: 'claude-image-url.jsonl',
    status: 0,
    pattern: /图片会被静默丢弃/,
  },
  {
    name: 'Claude base64 图片应通过',
    script: 'check-claude-format.mjs',
    fixture: 'claude-image-b64.jsonl',
    status: 0,
    pattern: /✅ 均为 user 行 base64/,
  },
  {
    name: 'Codex 图片形状应匹配',
    script: 'check-codex-format.mjs',
    fixture: 'codex-image.jsonl',
    status: 0,
    pattern: /✅ 图片字段形状与解析器读取路径一致/,
  },
  {
    name: 'DSH 用户图片应识别',
    script: 'check-dsh-format.mjs',
    fixture: 'dsh-tools.jsonl',
    status: 0,
    pattern: /✅ 用户消息图片 1 个/,
  },
  {
    name: 'TRAE 消息图片应识别',
    script: 'check-traecli-format.mjs',
    fixture: 'trae-subagent-image.jsonl',
    status: 0,
    pattern: /✅ 已渲染:.*input_image/,
  },
  {
    name: 'TRAE 工具结果图片应告警',
    script: 'check-traecli-format.mjs',
    fixture: 'trae-tool-image.jsonl',
    status: 2,
    pattern: /工具结果图片不渲染/,
  },
  {
    name: 'Pi system role 不应误报',
    script: 'check-pi-format.mjs',
    fixture: 'pi-system.jsonl',
    status: 0,
    pattern: /system\s+— 项目已适配/,
  },
  {
    name: 'Pi v1 应跳过树检查',
    script: 'check-pi-format.mjs',
    fixture: 'pi-v1.jsonl',
    status: 0,
    pattern: /v1 线性旧格式/,
  },
  {
    name: 'Antigravity 摘要库应匹配',
    script: 'check-antigravity-format.mjs',
    fixture: 'antigravity-summaries.db',
    status: 0,
    pattern: /summaries 表结构与项目读取基线完全匹配/,
  },
  {
    name: 'OpenCode 数据面应匹配（契约面按 --no-binary 跳过）',
    script: 'check-opencode-format.mjs',
    fixture: 'opencode.db',
    args: ['--no-binary'],
    status: 0,
    pattern: /数据面与 CloudCLI 的读取基线匹配/,
  },
];

let failures = 0;
for (const testCase of CASES) {
  const scriptPath = path.join(scriptDir, testCase.script);
  const fixturePath = path.join(fixturesDir, testCase.fixture);
  const args = [scriptPath, ...(testCase.args ?? []), fixturePath];
  const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const statusOk = result.status === testCase.status;
  const patternOk = testCase.pattern.test(output);

  if (statusOk && patternOk) {
    console.log(`✅ ${testCase.name}`);
    continue;
  }

  failures += 1;
  console.log(`❌ ${testCase.name}`);
  console.log(`   exit: 期望 ${testCase.status}，实际 ${result.status}`);
  if (!patternOk) {
    console.log(`   未匹配: ${testCase.pattern}`);
    console.log(output.split('\n').slice(-6).map((line) => `   | ${line}`).join('\n'));
  }
}

console.log(`\n${CASES.length - failures}/${CASES.length} passed`);
process.exitCode = failures === 0 ? 0 : 1;
