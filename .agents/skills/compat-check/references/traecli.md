# TRAE CLI rollout 格式兼容性检查

> 统一入口与通用流程见 `../SKILL.md`；本文件只记录 traecli 的格式基线、项目读取位置与适配指引。

CloudCLI 只**读取** TRAE CLI 的两处输出，从不写入：历史来自 `<state root>/cli/state_<n>.sqlite`
中 `threads.rollout_path` 指向的 rollout JSONL，实时来自 `traecli acp serve` 的 ACP 帧。
TRAE CLI 是 Codex 衍生实现，rollout 沿用 `response_item` / `event_msg` 信封；升级可能改变事件结构、
注入头或状态库布局 —— 项目解析器不认识时，用户消息会**以注入上下文出现或整条消失**，历史读成空。

## 范围与不变量

- 数据源只读：`TRAE_HOME`（默认 `~/.trae`）下的状态库、WAL 与 rollout 文件一律不改。
- 检查目标是项目读取逻辑：
  - `server/modules/providers/list/traecli/traecli-sessions.provider.ts` → `normalizeRolloutEntry()` / `readRollout()` / `normalizeMessage()` / `readTraecliContentUpdatedAt()`
  - `server/modules/providers/list/traecli/traecli-session-synchronizer.provider.ts`（线程索引 / 会话名 / 归档过滤）
  - `server/modules/providers/list/traecli/traecli-models.provider.ts` → `getTraeStateDbPath()` / `listTraecliThreads()` / `readTraecliThread()` / `getTraeHomeDir()`
  - `server/modules/providers/list/traecli/traecli-runtime.provider.ts`（`traecli acp serve` 实时帧）
- 每个顶层 type / `payload.type` / role / content block 要么被项目读取或渲染，要么已确认无影响；
  未分类的就是升级信号。
- 以真实 rollout 与真实 ACP 会话为准；本机没有 TRAE 会话时，脚本只能验证库结构，不能代表格式兼容。

## 数据源定位

- 状态根：`TRAE_HOME` 非空则用它，否则 `~/.trae`（`getTraeHomeDir()`）。
- 状态库：`<root>/cli/state_<n>.sqlite`，**取编号最大的一个**（mtime 仅在编号相同时兜底）。
  上游会在升级时换号并迁移数据，写死文件名会让升级后的会话静默读成空。
- `threads` 表读取列：`id`、`rollout_path`、`cwd`、`title`、`name`、`first_user_message`、
  `model`、`created_at_ms`、`updated_at_ms`、`archived`。`archived = 0` 才索引；
  `id` / `rollout_path` / `cwd` 任一缺失的行会被整条丢弃（不进侧栏、历史读不到）。
- rollout 路径直接取自 `threads.rollout_path`，**不做根目录扫描兜底**。文件暂未落盘时历史为空，
  但线程仍会索引 —— 属于正常，不是兼容问题。
- 库里的 `cli_version` 记录写入该线程的 CLI 版本，跟着升级走属正常，不是格式世代号。

## 格式基线（接入时 TRAE CLI）

**rollout 行结构**：JSONL，每行 `{ type, payload, timestamp, ... }`，正文在 `payload` 子对象里。

**顶层 type**：

| type | 项目处理 |
|---|---|
| `response_item` | 模型侧条目，按 `payload.type` 分派（见下） |
| `event_msg` | 会话事件流；读 `token_count` 用量与子代理元数据（`CollabAgentToolCall.spawn_agent` / `SubAgentActivity` / `TaskNotification`），其余忽略 |
| `session_meta` / `turn_context` / `compacted` | 元数据，不读取 |
| `world_state` | 环境快照（cwd 等），每轮重发，不读取 |
| `token_usage_record` | token 用量记录，与 `event_msg:token_count` 重复，不读取 |

`event_msg` 中已确认无影响的事件：`item_completed`（普通条目内容与 `response_item.message` /
`reasoning` 重复，只有 `response_item` 丢失时才是迁移信号；**但子代理元数据只存在于
`item_completed`**：`CollabAgentToolCall` 的 `spawn_agent` 记录 child thread、`SubAgentActivity`
标记完成、`TaskNotification` 补充完成状态，项目已读取）、`task_started` / `task_complete` /
`thread_settings_applied`（生命周期）。当前版本每条用户轮次都会写 `item_completed`，
条目类型为 `UserMessage` / `AgentMessage` / `Reasoning` / `CommandExecution` / `FileRead` 等。

**`response_item.payload.type`**：

| payload.type | 读取字段 | 输出 |
|---|---|---|
| `message` | `role`（`user` / `assistant`）、`content` | 文本消息 |
| `reasoning` | `summary` 或 `content` | thinking |
| `function_call` / `custom_tool_call` | `name`、`arguments`/`input`、`call_id`/`id` | tool_use |
| `function_call_output` / `custom_tool_call_output` | `output`、`call_id`/`id`、`is_error` | tool_result |
| `trae_extra_info` | — | 内部附加元数据，不读取 |
| 其他 | — | 未分类，需评估是否携带历史内容 |

`message.role` 已知有 `user` / `assistant` / `developer`。`developer` 是 CLI 注入的上下文，
`normalizeRolloutEntry` 只收前两个，不渲染属预期。

**content block**：`input_text`（user）、`output_text`（assistant）、`reasoning_text`（reasoning）；
`readContentText` 还接受纯字符串、`text` 字段，以及 ACP 下钻一层包裹的
`{ type: 'content', content: { type: 'text', text } }`。user 的 `content` 也可能是纯字符串。

**图片**：`message` 里的 `input_image` / `image` / `local_image` 已适配 —— `data:` URL 直接内联，
`traex-rollout-blob:v1:sha256:<hash>[:<size>]` 从同目录
`<rollout>.artifacts/rollout-blobs/sha256/<前2位>/<hash>` 读取（文件内容本身就是 `data:image/...`），
挂到用户消息的 `images`；纯图片消息不再整行丢弃。**工具结果图片仍未渲染**：TRAE 把
`input_image` 放在 `function_call_output.output` 数组里，而工具卡片没有图片通道，脚本按
⚠️「工具结果图片不渲染」报告。若要补，需要先给工具卡片加图片渲染，再在
`normalizeRolloutEntry` 的 `function_call_output` 分支提取图片。

**斜杠命令（skill 展开）**：用户输入 `/name 参数` 时，TRAE CLI 写两行 user 消息 ——
先是裸参数文本，再是 `<skill>` 行：

```xml
<skill>
<name>probe-skill</name>
<command-name>/probe-skill</command-name>
<path>…/SKILL.md</path>
…整份 SKILL.md…
</skill>
```

`readSkillInvocation()` 识别 `<skill>` 行并只保留 `<command-name>`；参数行由 `readRollout`
折回同一行，渲染为 `/probe-skill 参数`。参数**不在** `<command-args>` 里，别按标签去读。
`<skill>` 不是注入（不丢弃），也不该原样进用户气泡。只有 `/name` 的线程
`title` / `first_user_message` 为空，同步器必须用 rollout 首条输入兜底，否则显示 Untitled。

**注入剥离**（最高优先级信号）：

- 整条 user 消息以 `<system-reminder>` / `<environment_context>` / `<user_instructions>` 包裹 → 丢弃。
- user 消息以 `# AGENTS.md instructions for …` 或 `# CLAUDE.md instructions for …` 开头 → 丢弃。
- 真实消息内部的 `<user_instructions>…</user_instructions>` 块与 `[Working directory: …]` 前缀 → 剥离。
- 注入头变样时，要么注入内容被当成用户输入显示，要么真实 prompt 被整条丢弃。脚本会统计
  「整条注入」「清洗后仍有内容」「清洗后为空」三类；空文本行单独计数，不算注入异常。
  `AGENTS.override.md` 也走 `# AGENTS.md instructions for` 头，现有前缀已覆盖。

**token usage**：`event_msg` + `payload.type === 'token_count'`，读
`payload.info.total_token_usage.total_tokens` 与 `info.model_context_window`；取最后一条快照。
顶层的 `token_usage_record` 是同一数据的另一份记录，不必读。

**实时 ACP 帧**（`normalizeMessage()`）：`agent_message_chunk` → text、`agent_thought_chunk` → thinking、
`tool_call` → tool_use（`toolName` / `input` / `toolCallId`）、`tool_call_update` → tool_result
（`content` / `output` / `isError`）；未知帧返回 `[]`。ACP 的 tool update 内容可能比 message block
多包一层（`{type:'content',content:{type:'text',text}}`），`readContentText` 已处理。

## 项目读取位置

- `traecli-sessions.provider.ts` → `normalizeRolloutEntry(entry, index, sessionId, rolloutPath)`：只处理
  `type === 'response_item'`，按 `payload.type` 分支；tool 输出的结构化对象用 `JSON.stringify`
  兜底；`baseId = traecli-<行号>`，tool 消息再拼 `call_id`。user 消息额外调
  `readTraeMessageImages()` 读取图片（`data:` / `traex-rollout-blob:` / `local_image.path`）。
- `readRollout()`：逐行 parse，坏行跳过；`event_msg/token_count` 只更新 usage；
  `<skill>` 行先由 `readSkillInvocation()` 识别并折回上一行参数；其余交 `normalizeRolloutEntry`。
- `readTraecliIndexSummary()`：一次扫描返回 `{ updatedAt, firstUserText }` ——
  `updatedAt` 取 `response_item.message` 的最新 `timestamp`（未读水位），`firstUserText` 取首条
  真实 user 输入（跳过注入；`<skill>` 行取斜杠命令）。同步器只调它一次；`readTraecliContentUpdatedAt()`
  是同一实现的 wrapper。
- `normalizeMessage()`：实时 ACP 帧映射（见上）。
- `traecli-session-synchronizer.provider.ts`：`listTraecliThreads()` 取未归档线程，会话名依次取
  `name → title → first_user_message → rollout 首条输入`，`id` 作 provider_session_id，`cwd` 作
  project_path，`rollout_path` 记入会话索引。注意 `name_source` 固定 `provider_title`。
- `traecli-models.provider.ts`：`getTraeStateDbPath()` 按编号选库；`listTraecliThreads()`
  按 `updated_at_ms` 倒序；`readTraecliThread()` / `findTraecliThreadByRolloutPath()` 按 id / 路径取单行。

## Workflow

1. 先确认真实样本可用（脚本默认取最新线程；没有样本不代表兼容）。
2. 在仓库根目录运行：

```bash
node .agents/skills/compat-check/scripts/check-traecli-format.mjs
node .agents/skills/compat-check/scripts/check-traecli-format.mjs --all
node .agents/skills/compat-check/scripts/check-traecli-format.mjs /path/to/rollout.jsonl
node .agents/skills/compat-check/scripts/check-traecli-format.mjs /path/to/state_5.sqlite
```

3. 解读报告：
   - `[库结构]` ⚠️ 缺表/缺必需列 → 同步器或历史读取直接失效；`ℹ️ 可选列` 只是降级。
   - `⚠️ threads 缺 rollout_path/cwd` → 这些线程不进侧栏或历史为空。
   - `[与项目读取逻辑对照]` 标 `🆕` → 新条目类型，可能携带正文却没被读；`ℹ️` 是已登记的
     元数据 / 不读类型（`world_state`、`token_usage_record`、`trae_extra_info`、`item_completed` 等）。
     注意 `item_completed` 的**子代理元数据**（`CollabAgentToolCall` / `SubAgentActivity` / `TaskNotification`）
     是项目唯一来源，已读取；其余条目类型与 `response_item` 重复。
   - `[消息与注入剥离]` 标 `新 message.role` → 该 role 会被 `normalizeRolloutEntry` 直接丢弃；
     `developer` 已登记为不渲染。
   - `⚠️ response_item:message 缺失但 item_completed 携带 UserMessage/AgentMessage` →
     Codex 0.150 同款迁移风险，历史会整段消失，需要适配。
   - `[content block]` 标 `需评估` → 新 block 类型不会渲染（`readContentText` 只认 text/content 链）。
     标 `⚠️ 工具结果图片不渲染` → 工具结果里的图片块没有展示通道；用户消息图片已适配，不要混为一谈。
   - `[消息与注入剥离]` 清洗后为空的比例异常 → 注入头变了或真实 prompt 被误判。
   - `✅ skill 展开行` → 斜杠命令已按命令渲染；若 `skill 展开行` 为 0 而样本里有 `/xxx`，
     说明 `<skill>` 结构变了，会原样把 SKILL.md 塞进用户气泡。
4. 若发现真实变化：按「适配指引」改代码，加单测验证。
5. 更新本文件「格式基线」并同步脚本 `KNOWN_*` 常量。

## 适配指引

1. **新 `response_item.payload.type`**：确认是否携带展示内容。渲染型在 `normalizeRolloutEntry`
   加分支（仿 `message` / `reasoning`）；元数据型登记到脚本 `KNOWN_NOT_READ`，不改代码。
2. **新顶层 type**：先判断是否历史正文；是则在 `readRollout` 的 `response_item` 之外补处理，
   否则登记为元数据。
3. **新 content block**：在 `readContentText` 支持的字段旁扩展（注意别退回只读顶层 `text`），
   前端渲染按统一消息结构走。
4. **注入头变样**：同步 `INJECTED_USER_MESSAGE_RE` / `INSTRUCTIONS_FILE_MESSAGE_RE` /
   `USER_INSTRUCTIONS_BLOCK_RE` / `WORKING_DIRECTORY_PREFIX_RE`，并核对同步器的会话名兜底
   （`first_user_message` 可能带着注入）。
5. **`<skill>` 结构变样**：同步 `readSkillInvocation()` 与脚本的 `SKILL_INVOCATION_RE`；确认参数行
   仍能折回同一行。命令名取不到时 `readRollout` 会退回原样渲染整份 SKILL.md。
6. **状态库换号或表结构变化**：同时改 `getTraeStateDbPath()`、`THREAD_COLUMNS`、同步器投影与
   watcher 过滤；只改历史读取不够。
7. **测试**：`server/modules/providers/tests/traecli-sessions.test.ts`（rollout 丢弃注入、保留真实
   轮次、`<skill>` 合并、index summary、ACP 帧映射）与 `traecli-session-synchronizer.test.ts`
   （删除线程、空标题用 rollout 兜底）。构造新格式 fixture 后：

```bash
npx tsx --tsconfig server/tsconfig.json --test \
  server/modules/providers/tests/traecli-sessions.test.ts \
  server/modules/providers/tests/traecli-session-synchronizer.test.ts
npm run typecheck
```

8. **保留既有分支** —— 老 rollout 仍是旧格式，删除旧分支会导致历史回归。

## MCP 与 Skills 适配评估（2026-12，TRAE CLI 0.221.0）

### MCP

- 配置读取可行：全局 `~/.trae/traecli.toml` 的 `[mcp_servers.<name>]`（`enabled` / `command` /
  `args` / `url`），项目级 sidecar `<workspace>/.mcp.json` / `mcp.yaml`，运行时可用
  `traecli mcp list --json` 核对。读取实现可参考 `CodexMcpProvider`。
- 当前 `traecli-mcp.provider.ts` 的 `readScopedServers` 返回空、`writeScopedServers` 抛
  `TRAECLI_MCP_NOT_MANAGED`，即 CloudCLI 不展示也不改写 TRAE 的 MCP。**写入属产品决策**，
  不要为了"完整"直接开放。

### Skills

- 用户根：`<state root>/skills` 与共享 `~/.agents/skills`。本机 `~/.agents` 是 dotfiles 软链，
  真实源为 `dotfiles/agents/.agents/skills`；TRAE CLI 在账号启用该资源目录时会扫描它。
- 本机 `~/.trae/skills` 是 dotfiles 包目录，用户技能逐项软链到 `~/.agents/skills` 真源；
  `skills/.system` 仍是 TRAE 专属内置技能（`traecli-guide` 等），不与 Codex 共用。
  CloudCLI 的 `SkillsProvider` 按 realpath 与 `scope:name` 去重，读两个根不会重复列出。
- 项目根：`<workspace>/.trae/skills/`。command 为 `/${name}`，支持 `/name 参数` 与
  `disable-model-invocation`。
- 仍未覆盖：`resource_dirs` 指向的其它扩展根，以及插件提供的技能；这两类目前会漏列。
- 调用历史已适配：`<skill>` 展开行渲染为斜杠命令，见上文「斜杠命令」。

## 相关资产

- 代码基线：`traecli-sessions.provider.ts` 的 `normalizeRolloutEntry`（约 line 161）/
  `readRollout`（约 line 259）/ `readTraecliIndexSummary`（约 line 342）/ `normalizeMessage`（约 line 405）；
  `traecli-models.provider.ts` 的 `getTraeStateDbPath` 与 `THREAD_COLUMNS`；
  `traecli-session-synchronizer.provider.ts` 的 `indexThread` / `readThreadTitle`。
- 测试基线：`traecli-sessions.test.ts`、`traecli-session-synchronizer.test.ts`。
- 真实样本：本机运行过 TRAE CLI 后，`~/.trae/cli/state_<n>.sqlite` 的 `threads` 行指向 rollout 文件。
  当前机器尚无会话时，检查器只报告库结构并退出。
