#!/usr/bin/env node
/**
 * TRAE CLI rollout 格式兼容性检查
 *
 * 用法（在仓库根目录运行）：
 *   node .agents/skills/compat-check/scripts/check-traecli-format.mjs
 *   node .agents/skills/compat-check/scripts/check-traecli-format.mjs --all
 *   node .agents/skills/compat-check/scripts/check-traecli-format.mjs <rollout.jsonl>
 *   node .agents/skills/compat-check/scripts/check-traecli-format.mjs <state_N.sqlite>
 *
 * 退出码：0 全匹配；1 找不到库/样本；2 有需评估的兼容性信号。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import Database from 'better-sqlite3';

const TRAE_HOME = process.env.TRAE_HOME?.trim() || path.join(os.homedir(), '.trae');
const CLI_DIR = path.join(TRAE_HOME, 'cli');
const STATE_DB_RE = /^state_(\d+)\.sqlite$/;

const REQUIRED_THREAD_COLUMNS = ['id', 'rollout_path', 'cwd', 'title', 'updated_at_ms', 'archived'];
const OPTIONAL_THREAD_COLUMNS = ['name', 'first_user_message', 'model', 'created_at_ms', 'cli_version', 'thread_source'];

/** 项目读取的条目（`response_item:<payload.type>` / `event_msg:<payload.type>`）。 */
const PROJECT_READS = new Map([
  ['response_item:message', 'user/assistant 文本'],
  ['response_item:reasoning', 'thinking'],
  ['response_item:function_call', 'tool_use'],
  ['response_item:custom_tool_call', 'tool_use'],
  ['response_item:function_call_output', 'tool_result'],
  ['response_item:custom_tool_call_output', 'tool_result'],
  ['event_msg:token_count', 'token 用量'],
]);
const PROJECT_READ_SIGNATURES = new Set(PROJECT_READS.keys());

/** 已确认无影响的顶层 type（非 response_item / event_msg）。 */
const KNOWN_TOP_LEVEL_METADATA = new Map([
  ['session_meta', '线程元数据（id 等）'],
  ['turn_context', '轮次上下文'],
  ['compacted', '压缩标记'],
  ['world_state', '环境快照（cwd 等），每次轮次重发'],
  ['token_usage_record', 'token 用量记录，与 event_msg:token_count 重复'],
]);

/** 已确认不读取的 response_item payload.type。 */
const KNOWN_UNREAD_RESPONSE_ITEMS = new Map([
  ['response_item:trae_extra_info', 'TRAE 内部附加元数据'],
]);

/** 已确认不渲染的 event_msg 事件。 */
const KNOWN_EVENT_TYPES = new Map([
  ['item_completed', '逐条完成事件；仅读子代理元数据（CollabAgentToolCall.spawn_agent / SubAgentActivity / TaskNotification），其余内容与 response_item 重复'],
  ['task_started', '任务生命周期事件'],
  ['task_complete', '任务生命周期事件'],
  ['thread_settings_applied', '线程设置应用事件'],
]);

const KNOWN_HEADS = new Map([
  ['response_item', '模型侧条目'],
  ['event_msg', '会话事件流'],
]);

const KNOWN_MESSAGE_ROLES = new Set(['user', 'assistant']);
/** 已知存在但历史读取不渲染的 role。 */
const KNOWN_UNRENDERED_ROLES = new Map([
  ['developer', 'CLI 注入的开发者/系统上下文，normalizeRolloutEntry 不收'],
]);
const RENDERED_BLOCKS = new Set([
  'input_text', 'output_text', 'reasoning_text', 'text',
  'image', 'image_url', 'input_image', 'local_image',
]);
/**
 * 工具结果里的图片块：TRAE 把它们放在 `function_call_output.output` 数组里，
 * 项目的工具卡片没有图片通道，历史回读只保留文本 —— 真实缺口，按 ⚠️ 报告。
 */
const TOOL_IMAGE_BLOCKS = new Map([
  ['image', '工具结果图片，工具卡片无图片通道'],
  ['image_url', '工具结果图片 URL，工具卡片无图片通道'],
  ['input_image', '工具结果图片输入，工具卡片无图片通道'],
  ['local_image', '工具结果本地图片，工具卡片无图片通道'],
]);

/** 与 traecli-sessions.provider.ts 的注入剥离保持一致。 */
const INJECTED_USER_MESSAGE_RE = /^\s*<(environment_context|user_instructions|system-reminder)>[\s\S]*<\/\1>\s*$/;
const INSTRUCTIONS_FILE_MESSAGE_RE = /^\s*# (?:AGENTS|CLAUDE)\.md instructions for /;
const USER_INSTRUCTIONS_BLOCK_RE = /<user_instructions>[\s\S]*?<\/user_instructions>\s*/g;
const WORKING_DIRECTORY_PREFIX_RE = /^\[Working directory: [^\]\n]*\]\n+/;
/** 斜杠命令展开的 skill 行：payload 是整份 SKILL.md，项目只渲染命令本身。 */
const SKILL_INVOCATION_RE = /^\s*<skill>[\s\S]*<command-name>[^<]+<\/command-name>[\s\S]*<\/skill>\s*$/;

function readContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const nested = block.content && typeof block.content === 'object' ? block.content : null;
    const text = typeof block.text === 'string'
      ? block.text
      : (typeof block.content === 'string' ? block.content : (nested && typeof nested.text === 'string' ? nested.text : ''));
    if (text) parts.push(text);
  }
  return parts.join('');
}

function stateDbPath() {
  let names;
  try {
    names = fs.readdirSync(CLI_DIR);
  } catch {
    return null;
  }
  const candidates = names
    .map((name) => STATE_DB_RE.exec(name))
    .filter(Boolean)
    .map((match) => ({ name: match[0], index: Number(match[1]) }))
    .sort((a, b) => b.index - a.index);
  return candidates.length > 0 ? path.join(CLI_DIR, candidates[0].name) : null;
}

function checkSchema(db) {
  const issues = [];
  let columns;
  try {
    columns = db.prepare('PRAGMA table_info(threads)').all();
  } catch {
    return ['缺少 threads 表（状态库布局已变）'];
  }
  if (!columns.length) return ['缺少 threads 表（状态库布局已变）'];
  const names = new Set(columns.map((column) => column.name));
  for (const column of REQUIRED_THREAD_COLUMNS) {
    if (!names.has(column)) issues.push(`threads 缺少必需列 ${column}`);
  }
  for (const column of OPTIONAL_THREAD_COLUMNS) {
    if (!names.has(column)) issues.push(`optional:threads 缺少可选列 ${column}`);
  }
  return issues;
}

function listThreads(db, limit) {
  return db.prepare(`
    SELECT id, rollout_path, cwd, title, name, first_user_message, model,
           created_at_ms, updated_at_ms, archived, cli_version, thread_source
    FROM threads
    WHERE archived = 0
    ORDER BY COALESCE(updated_at_ms, 0) DESC, COALESCE(updated_at, 0) DESC
    LIMIT ?
  `).all(limit);
}

function increment(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

async function analyzeRollout(filePath) {
  const counts = new Map();
  const messageRoles = new Map();
  const blockTypes = new Map();
  const toolImageBlocks = new Map();
  const eventTypes = new Map();
  const textualEvents = new Set();
  const unrenderedRoles = new Map();
  const itemCompletedTypes = new Map();
  const functionNames = new Map();
  const injection = { total: 0, dropped: 0, cleaned: 0, cleanedEmpty: 0, rawEmpty: 0 };
  let skillInvocations = 0;
  const issues = [];
  const toolFieldIssues = [];
  let badLines = 0;
  let tokenCount = 0;

  const rl = readline.createInterface({ input: fs.createReadStream(filePath, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      badLines += 1;
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;

    const head = typeof entry.type === 'string' ? entry.type : 'other:missing-type';
    const payload = entry.payload && typeof entry.payload === 'object' ? entry.payload : null;

    if (head === 'event_msg') {
      const payloadType = payload && typeof payload.type === 'string' ? payload.type : 'missing-type';
      increment(eventTypes, payloadType);
      increment(counts, `event_msg:${payloadType}`);
      if (payloadType === 'token_count') {
        tokenCount += 1;
        const total = payload?.info?.total_token_usage?.total_tokens;
        if (typeof total !== 'number') issues.push('token_count 缺少 info.total_token_usage.total_tokens');
      } else if (payloadType === 'item_completed') {
        // 内容与 response_item 重复，只记录条目类型，用于发现 Codex 式迁移。
        const itemType = payload?.item && typeof payload.item.type === 'string' ? payload.item.type : '(missing)';
        increment(itemCompletedTypes, itemType);
      } else if (readContentText(payload?.content ?? payload?.message ?? payload?.text)) {
        textualEvents.add(payloadType);
      }
      continue;
    }

    increment(counts, head === 'response_item'
      ? `response_item:${payload && typeof payload.type === 'string' ? payload.type : 'missing-type'}`
      : head);

    if (head !== 'response_item') {
      if (!KNOWN_TOP_LEVEL_METADATA.has(head)) {
        issues.push(`未分类顶层 type: ${head}`);
      }
      continue;
    }

    const payloadType = payload && typeof payload.type === 'string' ? payload.type : 'missing-type';

    if (payloadType === 'message') {
      const role = typeof payload.role === 'string' ? payload.role : '(missing)';
      increment(messageRoles, role);
      if (!KNOWN_MESSAGE_ROLES.has(role)) {
        if (KNOWN_UNRENDERED_ROLES.has(role)) increment(unrenderedRoles, role);
        else issues.push(`新 message.role: ${role}`);
      }

      const blocks = Array.isArray(payload.content) ? payload.content : [];
      for (const block of blocks) {
        const blockType = block && typeof block.type === 'string' ? block.type : '(missing)';
        increment(blockTypes, blockType);
      }

      if (role === 'user') {
        const text = readContentText(payload.content);
        if (SKILL_INVOCATION_RE.test(text)) {
          // 已由 readSkillInvocation 处理，不算注入，也不算普通用户文本。
          skillInvocations += 1;
        } else if (!text.trim()) {
          injection.rawEmpty += 1;
        } else {
          injection.total += 1;
          if (INJECTED_USER_MESSAGE_RE.test(text) || INSTRUCTIONS_FILE_MESSAGE_RE.test(text)) {
            injection.dropped += 1;
          } else {
            const cleaned = text
              .replace(WORKING_DIRECTORY_PREFIX_RE, '')
              .replace(USER_INSTRUCTIONS_BLOCK_RE, '')
              .trim();
            if (!cleaned) {
              injection.cleanedEmpty += 1;
            } else {
              injection.cleaned += 1;
              if (/^[<#]/.test(cleaned)) {
                issues.push('清洗后用户文本仍以 < 或 # 开头，可能是未识别的注入头');
              }
            }
          }
        }
      }
    } else if (payloadType === 'reasoning') {
      const blocks = Array.isArray(payload.content) ? payload.content : [];
      for (const block of blocks) {
        const blockType = block && typeof block.type === 'string' ? block.type : '(missing)';
        increment(blockTypes, blockType);
      }
      if (!readContentText(payload.summary) && !readContentText(payload.content)) {
        issues.push('reasoning 条目没有可读文本（summary/content 均空）');
      }
    } else if (payloadType === 'function_call' || payloadType === 'custom_tool_call') {
      const name = typeof payload.name === 'string' ? payload.name : '';
      increment(functionNames, name || '(missing name)');
      if (!name) toolFieldIssues.push(`${payloadType} 缺 name`);
      if (payload.arguments === undefined && payload.input === undefined) {
        toolFieldIssues.push(`${payloadType} 缺 arguments/input`);
      }
      if (!payload.call_id && !payload.id) toolFieldIssues.push(`${payloadType} 缺 call_id/id`);
    } else if (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output') {
      if (payload.output === undefined) toolFieldIssues.push(`${payloadType} 缺 output`);
      if (!payload.call_id && !payload.id) toolFieldIssues.push(`${payloadType} 缺 call_id/id`);
      if (Array.isArray(payload.output)) {
        for (const block of payload.output) {
          if (block && typeof block.type === 'string' && TOOL_IMAGE_BLOCKS.has(block.type)) {
            increment(toolImageBlocks, block.type);
          }
        }
      }
    } else if (payloadType !== 'missing-type') {
      // 其余 payload.type 没被读取，交给下面的对照逻辑标记 🆕，这里只记计数。
    }
  }

  return {
    counts,
    messageRoles,
    blockTypes,
    toolImageBlocks,
    eventTypes,
    textualEvents,
    unrenderedRoles,
    itemCompletedTypes,
    skillInvocations,
    functionNames,
    injection,
    issues,
    toolFieldIssues,
    badLines,
    tokenCount,
  };
}

function printReport(filePath, data, thread) {
  console.log('\n=== TRAE CLI rollout 格式兼容性检查 ===\n');
  console.log(`检查文件: ${filePath.replace(os.homedir(), '~')}`);
  if (thread) {
    console.log(`  线程: ${thread.id}`);
    console.log(`  cwd: ${thread.cwd}`);
    console.log(`  标题: ${thread.name ?? thread.title ?? thread.first_user_message ?? '(空)'}`);
    console.log(`  cli_version: ${thread.cli_version ?? '(未记录)'}`);
  }
  console.log(`文件修改时间: ${fs.statSync(filePath).mtime.toISOString()}`);
  if (data.badLines > 0) console.log(`  ℹ️  坏行: ${data.badLines}（readRollout 本就跳过）`);

  console.log('\n[事件结构]');
  for (const [signature, count] of [...data.counts.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(count).padStart(4)}  ${signature}`);
  }

  console.log('\n[与项目读取逻辑对照]');
  const unclassified = [];
  for (const [signature, count] of [...data.counts.entries()].sort((a, b) => b[1] - a[1])) {
    if (PROJECT_READ_SIGNATURES.has(signature)) continue;
    if (signature === 'response_item:missing-type') {
      unclassified.push([signature, count]);
      continue;
    }
    unclassified.push([signature, count]);
  }
  const missing = [...PROJECT_READS.entries()].filter(([signature]) => (data.counts.get(signature) ?? 0) === 0);

  if (missing.length > 0) {
    console.log('  项目读取但本样本缺失:');
    for (const [signature, label] of missing) {
      console.log(`    ℹ️  ${label}  (${signature}) — 该样本可能本就没有这类条目`);
    }
  }
  if (unclassified.length > 0) {
    console.log('  本样本存在但项目未读取:');
    for (const [signature, count] of unclassified) {
      const head = signature.split(':')[0];
      if (KNOWN_TOP_LEVEL_METADATA.has(signature)) {
        console.log(`    ℹ️  ${String(count).padStart(4)}  ${signature} — 已知元数据: ${KNOWN_TOP_LEVEL_METADATA.get(signature)}`);
      } else if (KNOWN_UNREAD_RESPONSE_ITEMS.has(signature)) {
        console.log(`    ℹ️  ${String(count).padStart(4)}  ${signature} — 已知不读: ${KNOWN_UNREAD_RESPONSE_ITEMS.get(signature)}`);
      } else if (head === 'event_msg') {
        const eventType = signature.slice('event_msg:'.length);
        if (data.textualEvents.has(eventType)) {
          console.log(`    ⚠️ ${String(count).padStart(4)}  ${signature} — 携带文本但当前只读 token_count，需评估`);
        } else if (KNOWN_EVENT_TYPES.has(eventType)) {
          console.log(`    ℹ️  ${String(count).padStart(4)}  ${signature} — 已知不读: ${KNOWN_EVENT_TYPES.get(eventType)}`);
        } else {
          console.log(`    ℹ️  ${String(count).padStart(4)}  ${signature} — 事件流，当前只读 token_count`);
        }
      } else {
        console.log(`    🆕 ${String(count).padStart(4)}  ${signature} — 需评估是否携带历史内容`);
      }
    }
  }

  const completedMessageItems = [...data.itemCompletedTypes.keys()]
    .filter((type) => /(?:UserMessage|AgentMessage|Reasoning)/.test(type));
  const responseItemMessages = data.counts.get('response_item:message') ?? 0;
  if (responseItemMessages === 0 && completedMessageItems.length > 0) {
    console.log(`  ⚠️ response_item:message 缺失，但 item_completed 携带 ${completedMessageItems.join('/')}`
      + ' — 疑似 Codex 式事件迁移，历史会整段消失');
  }
  if (missing.length === 0 && unclassified.length === 0) {
    console.log('  ✅ 本样本条目结构与项目读取逻辑完全匹配');
  }

  console.log('\n[消息与注入剥离]');
  const roles = [...data.messageRoles.entries()].map(([role, count]) => `${role}:${count}`).join(', ') || '(无)';
  console.log(`  message.role 分布: ${roles}`);
  if (data.unrenderedRoles.size > 0) {
    console.log(`  ℹ️ 已知不渲染 role: ${[...data.unrenderedRoles.entries()]
      .map(([role, count]) => `${role}(${count}) — ${KNOWN_UNRENDERED_ROLES.get(role)}`).join(', ')}`);
  }
  if (data.injection.rawEmpty > 0) {
    console.log(`  ℹ️ 空文本 user 消息 ${data.injection.rawEmpty} 条（provider 本就丢弃，不算注入异常）`);
  }
  console.log(`  user 消息 ${data.injection.total} 条：整条注入丢弃 ${data.injection.dropped}，`
    + `清洗后保留 ${data.injection.cleaned}，清洗后为空 ${data.injection.cleanedEmpty}`);
  if (data.skillInvocations > 0) {
    console.log(`  ✅ skill 展开行 ${data.skillInvocations} 条（渲染为斜杠命令，参数行单独保留）`);
  }
  if (data.injection.total > 0 && data.injection.cleaned === 0) {
    console.log('  ⚠️ 没有任何一条 user 消息清洗后留下内容，需确认是真无输入还是注入头变化');
  }
  if (data.injection.cleanedEmpty > 0) {
    console.log('  ⚠️ 有 user 消息清洗后为空，当前会被静默丢弃，需确认其是否含真实 prompt');
  }
  if (data.itemCompletedTypes.size > 0) {
    console.log(`  ℹ️ item_completed 条目类型（迁移观察）: ${[...data.itemCompletedTypes.entries()]
      .map(([type, count]) => `${type}(${count})`).join(', ')}`);
  }

  console.log('\n[content block]');
  const rendered = [];
  const unknownBlocks = [];
  for (const [blockType, count] of [...data.blockTypes.entries()].sort((a, b) => b[1] - a[1])) {
    if (RENDERED_BLOCKS.has(blockType)) rendered.push(`${blockType}(${count})`);
    else unknownBlocks.push([blockType, count]);
  }
  if (rendered.length) console.log(`  ✅ 已渲染: ${rendered.join(', ')}`);
  if (data.toolImageBlocks.size > 0) {
    console.log(`  ⚠️ 工具结果图片不渲染（工具卡片无图片通道）: ${[...data.toolImageBlocks.entries()]
      .map(([type, count]) => `${type}(${count})`).join(', ')}`);
  }
  for (const [blockType, count] of unknownBlocks) {
    console.log(`  🆕 需评估: ${blockType}(${count})`);
  }
  if (data.functionNames.size > 0) {
    console.log(`  ℹ️  function_call: ${[...data.functionNames.entries()].map(([name, count]) => `${name}(${count})`).join(', ')}`);
  }
  if (data.toolFieldIssues.length > 0) {
    console.log(`  ⚠️ 工具字段: ${[...new Set(data.toolFieldIssues)].join('；')}`);
  }
  if (data.tokenCount > 0) console.log(`  ℹ️  token_count 快照: ${data.tokenCount} 条`);

  if (data.issues.length > 0) {
    console.log('\n[需要确认的信号]');
    for (const issue of [...new Set(data.issues)]) console.log(`  ⚠️ ${issue}`);
  }

  console.log('\n[实时层]');
  console.log('  ℹ️  rollout 只覆盖历史；实时 ACP 帧（agent_message_chunk / agent_thought_chunk / tool_call*）');
  console.log('     不在本文件中。帧词汇变化需对照 traecli-runtime.provider.ts。');

  console.log('\n[下一步]');
  console.log('  1. 对照 🆕/⚠️ 项，判断是否携带需要展示的历史内容。');
  console.log('  2. 真实变化 → 在 traecli-sessions.provider.ts 的 normalizeRolloutEntry 补最小分支，保留旧分支。');
  console.log('  3. 同步检查同步器（threads 投影）与 watcher，别只改历史读取。');
  console.log('  4. 加 fixture + 单测，npm run typecheck 全绿后收工。');
  console.log('  5. 完整基线见 references/traecli.md。\n');

  const hasSignals = data.issues.length > 0
    || data.textualEvents.size > 0
    || unknownBlocks.length > 0
    || data.toolImageBlocks.size > 0
    || unclassified.some(([signature]) => signature.startsWith('response_item:')
      && signature !== 'response_item:missing-type'
      && !KNOWN_UNREAD_RESPONSE_ITEMS.has(signature))
    || (responseItemMessages === 0 && completedMessageItems.length > 0)
    || (data.injection.total > 0 && data.injection.cleaned === 0)
    || data.injection.cleanedEmpty > 0
    || data.toolFieldIssues.length > 0;
  return !hasSignals;
}

const args = process.argv.slice(2);
const allFlag = args.includes('--all');
const explicitPath = args.find((arg) => !arg.startsWith('--'));

let dbPath = null;
let rolloutArg = null;
if (explicitPath) {
  const resolved = path.resolve(explicitPath);
  if (resolved.endsWith('.jsonl')) rolloutArg = resolved;
  else dbPath = resolved;
}

if (!dbPath && !rolloutArg) {
  dbPath = stateDbPath();
  if (!dbPath) {
    console.log(`未找到 TRAE CLI 状态库（${CLI_DIR}/state_<n>.sqlite）。`);
    console.log('请先运行一次 TRAE CLI，或指定库/rollout：');
    console.log('  node .agents/skills/compat-check/scripts/check-traecli-format.mjs <state_N.sqlite|rollout.jsonl>');
    process.exit(1);
  }
}

let db = null;
let exitCode = 0;
try {
  if (dbPath) {
    if (!fs.existsSync(dbPath)) {
      console.error(`数据库不存在: ${dbPath}`);
      process.exit(1);
    }
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const schemaIssues = checkSchema(db);
    const fatalSchema = schemaIssues.filter((issue) => !issue.startsWith('optional:'));
    console.log('\n=== TRAE CLI 状态库结构检查 ===\n');
    console.log(`状态库: ${dbPath.replace(os.homedir(), '~')}`);
    if (fatalSchema.length > 0) {
      for (const issue of fatalSchema) console.log(`  ⚠️ ${issue}`);
      console.log('  ⚠️ 必需列缺失会直接让同步器或历史读取失效');
      exitCode = 2;
    } else {
      console.log('  ✅ 必需列齐全');
    }
    for (const issue of schemaIssues.filter((item) => item.startsWith('optional:'))) {
      console.log(`  ℹ️ ${issue.replace('optional:', '')}`);
    }
  }

  const targets = rolloutArg
    ? [{ rolloutPath: rolloutArg, thread: null }]
    : listThreads(db, allFlag ? 5 : 1).map((thread) => ({ rolloutPath: thread.rollout_path, thread }));

  if (targets.length === 0) {
    console.log('\n未找到未归档的 TRAE 线程。请先运行一次 TRAE CLI，或直接指定 rollout 文件。');
    process.exitCode = exitCode || 1;
  } else {
    for (const target of targets) {
      if (!target.rolloutPath || !fs.existsSync(target.rolloutPath)) {
        console.log(`\n⚠️ rollout 不存在或未落盘: ${target.rolloutPath ?? '(空)'}`);
        console.log('  线程已索引但历史为空，这可能是正常时序，不是格式问题。');
        exitCode = Math.max(exitCode, 2);
        continue;
      }
      const data = await analyzeRollout(target.rolloutPath);
      const compatible = printReport(target.rolloutPath, data, target.thread);
      if (!compatible) exitCode = Math.max(exitCode, 2);
    }
    process.exitCode = exitCode;
  }
} finally {
  db?.close();
}
