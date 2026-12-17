#!/usr/bin/env node
/**
 * Antigravity CLI 会话格式兼容性检查
 *
 * 用法（在仓库根目录运行）：
 *   node .agents/skills/compat-check/scripts/check-antigravity-format.mjs
 *   node .agents/skills/compat-check/scripts/check-antigravity-format.mjs --all
 *   node .agents/skills/compat-check/scripts/check-antigravity-format.mjs <conversation_summaries.db>
 *
 * 退出码：0 全匹配；1 找不到库/样本；2 有需评估的兼容性信号。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

const CLI_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const SUMMARIES_DB = 'conversation_summaries.db';
const CONVERSATIONS_DIR = path.join(CLI_DIR, 'conversations');

/**
 * 同步器实际读取的列。
 *
 * 这些是 `antigravity-session-synchronizer.provider.ts` 里 `readConversationRows()`
 * 的 SELECT 列表；少一列同步器就拿不到该字段，会话名或项目路径会退回默认值。
 */
const REQUIRED_SUMMARY_COLUMNS = [
  'conversation_id',
  'preview',
  'step_count',
  'last_modified_time',
  'workspace_uris',
  'parent_conversation_id',
  'nesting_depth',
];

/** 同步器不读、但决定会话是否被跳过的列。 */
const FILTER_COLUMNS = ['title'];

/** 单会话库（`conversations/<uuid>.db`）的已知表；项目只读文件是否存在，不解析内容。 */
const KNOWN_CONVERSATION_TABLES = new Map([
  ['steps', 'protobuf 步骤表（step_payload 为二进制，项目不解析）'],
  ['trajectory_meta', '轨迹元数据'],
  ['gen_metadata', '生成元数据'],
  ['executor_metadata', '执行器元数据'],
  ['parent_references', '父步骤引用'],
  ['trajectory_metadata_blob', '轨迹元数据 blob'],
  ['battle_mode_infos', 'battle 模式元数据'],
]);

/** 项目渲染的 ACP 帧（`antigravity-frames.ts`）。 */
const KNOWN_ACP_FRAMES = new Map([
  ['user_message_chunk', '仅 session/load 回放时出现，整条用户输入'],
  ['agent_message_chunk', '助手文本增量，按 messageId 累积'],
  ['agent_thought_chunk', 'thinking 增量，按 messageId 累积'],
  ['tool_call', '工具卡片；回放时已完成状态自带结果'],
  ['tool_call_update', '工具终态，挂接 tool_result'],
  ['usage_update', 'token 用量，由 runtime 直接读成 token_budget'],
  ['available_commands_update', '命令列表，项目不渲染'],
  ['current_mode_update', '模式回执，项目不渲染'],
  ['config_option_update', '配置回执，项目不渲染'],
]);

function resolveSummariesPath(explicit) {
  if (explicit) return path.resolve(explicit);
  return path.join(CLI_DIR, SUMMARIES_DB);
}

function workspacePath(rawUris) {
  try {
    const parsed = JSON.parse(rawUris);
    if (!Array.isArray(parsed)) return null;
    for (const entry of parsed) {
      if (typeof entry === 'string' && entry.startsWith('file://')) {
        return decodeURIComponent(entry.slice('file://'.length)) || null;
      }
    }
  } catch { /* 列格式坏了，和同步器一样当作没有项目路径。 */ }
  return null;
}

function parseTimestamp(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  const normalized = raw.replace(' ', 'T').replace(/(\.\d{3})\d*/, '$1').replace(/\+00:00$/, 'Z');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

function checkSchema(db) {
  const issues = [];
  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
  );
  if (!tables.has('conversation_summaries')) {
    return ['缺少表 conversation_summaries：同步器读不到任何会话'];
  }
  const columns = new Set(
    db.prepare('PRAGMA table_info(conversation_summaries)').all().map((row) => row.name),
  );
  for (const column of REQUIRED_SUMMARY_COLUMNS) {
    if (!columns.has(column)) issues.push(`conversation_summaries 缺少字段 ${column}：同步器对应字段会缺失`);
  }
  for (const column of FILTER_COLUMNS) {
    if (!columns.has(column)) issues.push(`conversation_summaries 缺少字段 ${column}（仅提示，当前不读取）`);
  }
  return issues;
}

function analyzeRows(rows) {
  const issues = [];
  let malformedTimestamps = 0;
  let missingWorkspace = 0;
  let nested = 0;
  let withTitle = 0;
  let zeroStep = 0;
  const statuses = new Map();
  const sources = new Map();

  for (const row of rows) {
    if (!parseTimestamp(row.last_modified_time)) malformedTimestamps += 1;
    if (!workspacePath(row.workspace_uris)) missingWorkspace += 1;
    if (Number(row.nesting_depth) > 0 || row.parent_conversation_id) nested += 1;
    if (!(Number(row.step_count) > 0)) zeroStep += 1;
    if (typeof row.title === 'string' && row.title.trim()) withTitle += 1;
    const status = row.status || '(空)';
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
    const source = row.source || '(空)';
    sources.set(source, (sources.get(source) ?? 0) + 1);
  }

  if (malformedTimestamps) {
    issues.push(`${malformedTimestamps} 条 last_modified_time 无法解析：同步器会退回当前时间，排序会错`);
  }
  if (missingWorkspace) {
    issues.push(`${missingWorkspace} 条 workspace_uris 没有 file:// 项：会话会归到服务进程的 cwd`);
  }
  return { issues, nested, withTitle, zeroStep, statuses, sources };
}

function analyzeConversationStore(conversationId) {
  const file = path.join(CONVERSATIONS_DIR, `${conversationId}.db`);
  if (!fs.existsSync(file)) {
    return { file, exists: false, tables: [], unknownTables: [], stepTypes: new Map() };
  }
  let db = null;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name);
    const unknownTables = tables.filter((name) => !KNOWN_CONVERSATION_TABLES.has(name));
    const stepTypes = new Map();
    if (tables.includes('steps')) {
      for (const row of db.prepare('SELECT step_type, COUNT(*) AS count FROM steps GROUP BY step_type').all()) {
        stepTypes.set(String(row.step_type), row.count);
      }
    }
    return { file, exists: true, tables, unknownTables, stepTypes };
  } catch (error) {
    return { file, exists: true, error: String(error), tables: [], unknownTables: [], stepTypes: new Map() };
  } finally {
    db?.close();
  }
}

function printMap(title, map, describe) {
  console.log(`\n[${title}]`);
  if (!map.size) {
    console.log('  无');
    return;
  }
  for (const [value, count] of [...map].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(count).padStart(5)}  ${value}  — ${describe(value)}`);
  }
}

function printReport(dbPath, rows, schemaIssues, analysis) {
  console.log('\n=== Antigravity 会话格式兼容性检查 ===\n');
  console.log(`检查数据库: ${dbPath.replace(os.homedir(), '~')}`);
  console.log(`conversation_summaries: ${rows.length} 行`);
  console.log(`其中嵌套子会话（同步器跳过）: ${analysis.nested}`);
  console.log(`其中零步骤会话（session/new 尚未落首个 prompt，同步器跳过）: ${analysis.zeroStep}`);
  console.log(`title 非空: ${analysis.withTitle}（CLI 当前恒为空，会话名取自 preview）`);
  printMap('status', analysis.statuses, () => '项目不读取');
  printMap('source', analysis.sources, () => '项目不读取');

  const issues = [...schemaIssues, ...analysis.issues];
  console.log('\n[与项目读取逻辑对照]');
  if (!issues.length) console.log('  ✅ summaries 表结构与项目读取基线完全匹配');
  for (const issue of issues) console.log(`  ⚠️  ${issue}`);

  console.log('\n[单会话库（仅校验存在性，项目不解析内容）]');
  if (!rows.length) {
    console.log('  无样本');
  } else if (!dbPath.startsWith(CLI_DIR)) {
    // A fixture database names conversations that never existed on this machine;
    // checking for their store files would report a failure that means nothing.
    console.log('  跳过：样本库不是本机 CLI 的摘要库');
  } else {
    const store = analyzeConversationStore(rows[0].conversation_id);
    console.log(`  ${store.file.replace(os.homedir(), '~')}: ${store.exists ? '存在' : '缺失（历史回放会失败）'}`);
    if (store.error) console.log(`  ⚠️  ${store.error}`);
    if (store.tables.length) console.log(`  表: ${store.tables.join(', ')}`);
    for (const table of store.unknownTables ?? []) {
      console.log(`  🆕 未识别表: ${table}（项目不解析内容，记录即可）`);
    }
    if (store.stepTypes.size) {
      printMap('steps.step_type（protobuf，项目不解析）', store.stepTypes, () => '记录即可');
    }
  }

  console.log('\n[实时 ACP 帧基线（来自 antigravity-frames.ts，需人工核对样本）]');
  for (const [frame, note] of KNOWN_ACP_FRAMES) {
    console.log(`  ${frame}  — ${note}`);
  }

  console.log('\n[下一步]');
  console.log('  1. 缺 conversation_summaries 字段：复核 antigravity-session-synchronizer.provider.ts 的 SELECT 与索引逻辑。');
  console.log('  2. 新增 ACP 帧：确认字段后在 antigravity-frames.ts 的 normalizeAntigravityUpdate() 补分支；');
  console.log('     usage_update / 配置回执这类由 runtime 直接读的帧，改 antigravity-runtime.provider.ts 的 handleRawUpdate()。');
  console.log('  3. 新表或 step_type 变化：单会话库是 protobuf 步骤，项目只存路径，不影响历史；确认历史回放仍走 session/load 即可。');
  console.log('  4. 用真实样本构造 fixture，补 antigravity 相关单测后运行 typecheck 与相关测试。\n');
}

const args = process.argv.slice(2);
const explicitPath = args.find((arg) => !arg.startsWith('--'));
const dbPath = resolveSummariesPath(explicitPath);
if (!fs.existsSync(dbPath)) {
  console.error(`未找到 Antigravity 摘要数据库: ${dbPath}`);
  process.exit(1);
}

let db = null;
try {
  db = new Database(dbPath, { readonly: true, fileMustExist: true });
  db.pragma('busy_timeout = 2000');
  const schemaIssues = checkSchema(db);
  if (schemaIssues.some((issue) => issue.includes('缺少表'))) {
    console.error(`无法读取 Antigravity 会话表：${schemaIssues.join('；')}`);
    process.exitCode = 1;
  } else {
    const rows = db.prepare(`
      SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
             parent_conversation_id, nesting_depth, status, source
      FROM conversation_summaries
      ORDER BY last_modified_time DESC
      LIMIT ?
    `).all(args.includes('--all') ? 20 : 1);
    if (!rows.length) {
      console.log('未找到任何 Antigravity 会话。');
    } else {
      printReport(dbPath, rows, schemaIssues, analyzeRows(rows));
      const blocking = schemaIssues.some((issue) => !issue.includes('仅提示'))
        || analyzeRows(rows).issues.length > 0;
      if (blocking) process.exitCode = 2;
    }
  }
} finally {
  db?.close();
}
