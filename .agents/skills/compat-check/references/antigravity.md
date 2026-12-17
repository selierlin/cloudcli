# Antigravity CLI 会话格式兼容性检查

> 统一入口与通用流程见 `../SKILL.md`；本文件只记录 antigravity 的格式基线、项目读取位置与适配指引。

CloudCLI 通过 ACP 驱动 `agy`，只读它写在 `~/.gemini/antigravity-cli/` 下的会话状态，绝不修改。
与其它 provider 最大的不同：**没有可解析的 transcript**。一个会话是 SQLite 里一串 protobuf 步骤，
可读的只有摘要库 `conversation_summaries.db`；历史靠 CLI 自己用 `session/load` 回放，项目把回放
出来的 ACP 帧按实时流同一套逻辑归一化。

## Invariants

- 摘要库、单会话库、WAL 与 `~/.gemini/config/` 只读；不可修复、迁移或写入用户的 `~/.gemini`。
- 路径由 `getAntigravityCliDir()` / `getAntigravitySummariesDbPath()` 给出，默认
  `~/.gemini/antigravity-cli/`。
- 检查目标是 `antigravity-session-synchronizer.provider.ts`（索引与删除）、
  `antigravity-frames.ts`（ACP 帧 → 会话行）、`antigravity-runtime.provider.ts`（实时流与 configOptions）、
  `antigravity-history.ts`（`session/load` 回放读取历史）。
- 以本机真实数据为准；不为尚未出现的版本猜测格式。

## 格式基线（接入时 `agy` 1.5.32；1.6.0 复核一致）

### 摘要库 `conversation_summaries.db`

同步器只读这些列：

| 列 | 用途 |
|---|---|
| `conversation_id` | 会话 id，同时是单会话库文件名（`conversations/<uuid>.db`） |
| `preview` | 会话名来源（首条用户输入），经 `normalizeSessionName()` 裁剪 |
| `step_count` | 0 表示 `session/new` 开了库但还没有 prompt，同步器跳过（否则侧栏出现一排 `0001-01-01` 的 Untitled） |
| `last_modified_time` | `YYYY-MM-DD HH:MM:SS.ffffff+00:00`，同步器转 ISO 后作为创建/更新时间 |
| `workspace_uris` | JSON 数组，取第一个 `file://` 项解码为项目路径；没有则退回进程 cwd |
| `parent_conversation_id` / `nesting_depth` | 非空/大于 0 表示子代理会话，同步器跳过 |
| `title` | **恒为空**（AI 标题是独立可选步骤），所以不能用它命名 |

`conversations_fts`（FTS5）、`conversation_parents`、`search_schema_version` 是 CLI 自己的索引，
项目只在永久删除时清理 `conversations_fts` / `conversation_parents` / `conversation_summaries` 三张表。

两条与时间/计数有关的硬规则（都有单测兜着，改 SELECT 时别丢）：

- **增量游标必须 `datetime()` 两侧比较**：CLI 写的是空格分隔（`2026-12-17 03:30:42.269665+00:00`），
  `since` 是 ISO（`2026-12-17T06:50:54.241Z`）。SQLite 按字符串逐字符比，第 10 位空格（0x20）排在
  `T`（0x54）前面，裸 `>=` 会让游标当天的行全部判为更旧，增量扫描一条都读不到。
- **`step_count = 0` 一律跳过**：这类行是 `session/new` 先建库、prompt 还没落地，`preview` 空、
  时间写成 `0001-01-01`；索引了就在侧栏堆一排同名的 Untitled 会话，日期还是公元 1 年。

### 单会话库 `conversations/<uuid>.db`

表为 `steps`（`step_payload` 是 protobuf）、`trajectory_meta`、`gen_metadata`、`executor_metadata`、
`parent_references`、`trajectory_metadata_blob`、`battle_mode_infos`。项目**只存路径、不解析内容**，
新增表或 `step_type` 变化本身不影响历史——历史始终走 `session/load` 回放。

注意：`<uuid>.db` 自身的 mtime 不随对话推进（只有 `-wal` 会动），所以 antigravity 不在
`sessions.service.ts` 的 transcriptPath 缓存名单里，这是有意为之。

### 实时 / 回放 ACP 帧（`session/update` 的 `sessionUpdate`）

| 帧 | CloudCLI 处理 |
|---|---|
| `user_message_chunk` | 仅回放时出现，整条用户输入 → user 文本 |
| `agent_message_chunk` | 助手文本，按 `messageId` 累积后整段下发 |
| `agent_thought_chunk` | thinking，同上，id 加 `-thinking` 后缀 |
| `tool_call` | 工具卡片；`status` 已是 `completed`/`failed`（回放）时同时挂 tool_result |
| `tool_call_update` | 只有终态才产出 tool_result，进度帧丢弃 |
| `usage_update` | runtime 直接读成 `token_budget` 状态，不走 normalize |
| `available_commands_update` / `current_mode_update` / `config_option_update` | 回执类，项目不渲染 |

`session/new` 与 `session/load` 都会在响应里给 `configOptions`：`mode`（`default`/`accept-edits`/`plan`）、
`model`（8 个基础 id，`-(low|medium|high|xhigh)` 后缀是模型 id 的一部分，会被去掉去重）、
`thought_level`（只有 `low` / `high`）。`session/fork` 忽略所有锚点，只做整段 fork。

1.6.0 起 `agy models` 会额外打印一行网关自定义模型（id 就是 label，如 `Magpie DeepSeek V4.1 Flash`，
没有 effort 后缀），但 ACP 的 `model` 选项仍是上述 8 个基础 id，`set_config_option` 回
`Unknown model ID`。`antigravity-models.provider.ts` 的 `buildFamilyOptions()` 只收带 effort 后缀的行，
把它挡在目录之外（有单测兜着，别去掉这个过滤）。

## Workflow

```bash
node .agents/skills/compat-check/scripts/check-antigravity-format.mjs
node .agents/skills/compat-check/scripts/check-antigravity-format.mjs --all
node .agents/skills/compat-check/scripts/check-antigravity-format.mjs /path/to/conversation_summaries.db
```

报告 `🆕` 或 `⚠️` 时：

1. 缺摘要库字段：复核同步器 `readConversationRows()` 的 SELECT 与索引逻辑；新增但未读取的列本身无碍。
2. 新增 ACP 帧：确认字段后在 `antigravity-frames.ts` 的 `normalizeAntigravityUpdate()` 补分支；
   由 runtime 直接读的帧（用量、配置回执）改 `antigravity-runtime.provider.ts` 的 `handleRawUpdate()`。
3. 单会话库出现新表或新 `step_type`：只需记录，历史不依赖它；但要确认 `session/load` 回放仍能返回帧。
4. 用真实样本构造 fixture（`fixtures/antigravity-summaries.db` 为摘要库样本），补相关单测后运行
   `npm run typecheck` 与相关测试。
5. 确认后同步更新本基线及脚本 `KNOWN_*` 常量；保留旧格式分支。
