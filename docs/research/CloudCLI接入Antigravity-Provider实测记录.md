# Antigravity CLI 接入 CloudCLI 实测记录（P0）

> **状态**：P0 探针完成，结论可落地；待拍板项在 §8
> **日期**：2026-12-17
> **被测对象**：`agy` 1.5.32（`~/.local/bin/agy`），ACP `agentInfo.name = "Antigravity ACP Server"`
> **模型通道**：magpie 自定义模型（`modelProvider: "gemini"`），未使用 Google 账号登录
> **用途**：给 CloudCLI 新增 `antigravity` provider 提供事实底座。所有结论都带原始帧或命令输出，不写推测。

## 0. 结论速览

| 能力 | 结论 | 依据 |
|---|---|---|
| ACP 协议 | ✅ 完整可用，且是**唯一能带权限审批**的通道 | §2 |
| 模型选择 | ⚠️ **ACP 只能选 8 个硬编码 base id**，不读 `customModelsConfig` | §3 |
| 自定义模型 | ✅ 仅 headless 通道支持（`--settings` + `magpie/<provider>/<model>`） | §4 |
| 历史读取 | ✅ `session/load` 能完整回放（含工具调用）；本地库是 protobuf，不推荐 | §5 |
| 工具调用 | ✅ `session/request_permission` → `tool_call_update` 全链路 | §2.4 |
| MCP 注入 | ✅ 服务端接受 `mcpServers`，但本次未注入成功（`tools/list` 为空） | §6 |
| 并发 | ✅ 单进程多会话，互不串味 | §2.6 |
| fork / resume / close | ✅ 全部可用，fork 继承上下文 | §2.5 |

**一句话结论**：走 **ACP runtime + headless 兜底** 的混合方案；模型选择必须在 magpie 侧把 ACP 的 8 个 base id 勾选出来，CloudCLI 侧不能自定义模型名。

## 1. 二进制与调用

```
agy 1.5.32  →  ~/.local/bin/agy
agy acp     →  ACP stdio server（默认 --stdio）
```

`agy acp` 的 flag 全集（实测 `--help`）：

| flag | 作用 | 备注 |
|---|---|---|
| `--dangerously-skip-permissions` | 全部工具自动批准 | 实测生效：不再发 `session/request_permission` |
| `--process-per-session` | 每会话独立 worker 进程 | 未测 |
| `--sandbox` | 终端沙箱 | 未测 |
| `--login` | 交互式 Google 登录后退出 | 本方案不用 |
| `--log-file` / `--cli_log_file` | ACP 日志路径 | 默认写 `~/.gemini/antigravity-cli/log/acp-server-<ts>-<pid>.log` |
| `--app-data-dir` / `--gemini-dir` | 数据根目录 | 默认 `~/.gemini` |
| `--add-dir` | 追加工作目录（可重复） | 对应 `session/new` 的 `additionalDirectories` |
| `--agent` | 指定 agent | 未测 |

**关键否定结论**：`--settings` 和 `--model` **不是 `acp` 子命令的 flag**。

```
$ agy acp --settings '{"model":"magpie-ds"}'
Usage: agy acp [flags]        ← 直接退，BrokenPipe
```

即使把它们放在子命令之前（`agy --settings X acp`），进程能起来，但 **`session/new` 仍然只返回 25 个 gemini id、默认 `gemini-3.1-pro-low`**，`--settings` 被忽略。

## 2. ACP 能力（initialize 原文）

```json title=initialize-result
{
  "protocolVersion": 1,
  "agentCapabilities": {
    "loadSession": true,
    "load_session": true,
    "promptCapabilities": { "image": true, "audio": true, "embeddedContext": true },
    "sessionCapabilities": { "resume": {}, "close": {}, "load": {}, "list": {}, "additionalDirectories": {}, "fork": {} },
    "session_capabilities": { "resume": {}, "close": {}, "load": {}, "list": {}, "additionalDirectories": {}, "fork": {} },
    "mcpCapabilities": { "http": true },
    "mcp_capabilities": { "http": true },
    "auth": { "logout": {} },
    "_meta": { "antigravity": { "tier": true, "systemPrompt": { "append": true }, "autoReview": true, "turnUsage": true } }
  },
  "agentInfo": { "name": "Antigravity ACP Server", "version": "1.5.32" },
  "authMethods": [
    { "id": "oauth-personal", "name": "Continue with Google", "description": "Log in with your Google account" },
    { "id": "gemini-api-key", "name": "Gemini API key", "description": "Use an API key with Gemini Developer API" },
    { "id": "agent-platform", "name": "Gemini Enterprise Agent Platform", "description": "Use Gemini Enterprise Agent Platform (formerly Vertex AI) with Application Default Credentials" }
  ]
}
```

要点：
- `authMethods` 里**没有** `terminal-login`，`--login` 走的是 ACP 之外的路径。
- `_meta.antigravity.autoReview` 存在，说明服务端支持自动审核策略（实测 `accept-edits` 下仍会 escalate，见 §2.4）。
- `promptCapabilities` 支持 image / audio / embeddedContext，CloudCLI 的 `buildAcpPromptBlocks` 可直接复用。

### 2.1 session/new 返回

```json title=session-new-result
{
  "sessionId": "<uuid>",
  "models": {
    "currentModelId": "gemini-3.1-pro-low",
    "availableModels": [ 25 个 gemini id，见 §3 ]
  },
  "modes": {
    "currentModeId": "default",
    "availableModes": [
      { "id": "default", "name": "Default", "description": "Ask before edits and commands, per your permission settings." },
      { "id": "accept-edits", "name": "Accept edits", "description": "Approve file edits in the workspace without asking." },
      { "id": "plan", "name": "Plan", "description": "Plan carefully before executing a task." }
    ]
  },
  "configOptions": [
    { "id": "model", "type": "select", "currentValue": "gemini-3.1-pro", "options": [8 个 base id] },
    { "id": "thought_level", "type": "select", "currentValue": "low", "options": [{"value":"low"},{"value":"high"}] },
    { "id": "mode", "type": "select", "currentValue": "default", "options": [3 个 mode] }
  ]
}
```

注意 **`models.availableModels` 是 25 个（带 `-high/-low` 后缀），而 `configOptions[model].options` 只有 8 个 base id**。`set_config_option` 只接受 8 个 base id。

### 2.2 session/list

```json title=session-list-result
{ "sessions": [ { "sessionId": "...", "cwd": "/tmp/agytest", "title": "第一条用户输入", "updatedAt": "2026-12-17T03:50:52Z" } ] }
```

- 传 `cwd` 会按目录过滤（实测 `/tmp/agytest` 命中 16 条），不传返回全部（19 条）。
- `title` 直接取首条用户输入，**没有 AI 生成的标题**（标题生成单独走 `gemini-3.1-flash-lite`，见 §3.3）。

### 2.3 流式帧

| `sessionUpdate` | 关键字段 | 用途 |
|---|---|---|
| `agent_message_chunk` | `content.text`、`messageId`（`step-N`） | 正文增量，**自带 messageId** |
| `agent_thought_chunk` | `content.text` | 思考增量 |
| `tool_call` | `toolCallId`、`name`、`args`、`kind`、`title`、`status` | 工具开始 |
| `tool_call_update` | 同 + `status`（`pending`/`in_progress`/`completed`）、`rawOutput`、`content` | 工具状态/结果 |
| `usage_update` | `used`、`size`（1048576） | 上下文占用 |
| `available_commands_update` | `availableCommands[]` | goal / compact / schedule / browser 等斜杠命令 |
| `config_option_update` | 同 configOptions | 配置变更回执 |
| `current_mode_update` | `currentModeId` | 模式变更回执 |

`agent_thought_chunk` 实测样例：

```
'**Inventorying declared tool names**\n\nI am cataloging the specific tool names from our declarations, noting functions like run_command, manage_task, file operations, subagent management, workflows, an...'
```

### 2.4 权限审批（关键）

`default` 模式下执行命令会发 `session/request_permission`：

```json title=request-permission
{
  "sessionId": "<uuid>",
  "toolCall": {
    "sessionUpdate": "tool_call", "toolCallId": "call_6053398709052907272",
    "name": "run_command",
    "args": { "CommandLine": "echo acp-tool-ok", "WaitMsBeforeAsync": 5000, "toolSummary": "Echo test command" },
    "status": "pending", "kind": "execute", "title": "echo acp-tool-ok"
  },
  "options": [
    { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
    { "optionId": "deny",  "name": "Deny",  "kind": "reject_once" }
  ]
}
```

客户端应答格式：

```json title=permission-response
{ "jsonrpc": "2.0", "id": <请求 id>, "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } }
```

应答后工具执行并回传：

```json title=tool-call-update-completed
{
  "sessionUpdate": "tool_call_update",
  "toolCallId": "call_6053398709052907272",
  "status": "completed",
  "rawOutput": { "output": "Command exited with code 0.\n\nCommand output:\nacp-tool-ok\r\n", "exit_code": 0 },
  "content": [ { "type": "content", "content": { "type": "text", "text": "Command exited with code 0.\n\nCommand output:\nacp-tool-ok\r\n" } } ]
}
```

**只有 `allow` / `deny` 两个选项**（`allow_once` / `reject_once`），没有 `allow_always`。CloudCLI 的 `AcpPermissionOption` 结构可直接用。

`--dangerously-skip-permissions` 下实测**完全不发 `session/request_permission`**，工具直接执行：

```
permission requests: []
completed tools: ['echo skip-perm-ok']
assistant: 'Stdout: `skip-perm-ok`'
```

`accept-edits` 模式下，命令类工具仍会 escalate：

```json title=autoReview-escalated
"_meta": { "antigravity": { "autoReview": { "decision": "escalated", "mode": "accept-edits", "trigger": { "type": "default_fallback" } } } }
```

### 2.5 fork / resume / close

```
session/fork   {"sessionId": <base>, "cwd": ..., "mcpServers": []} → { "sessionId": <new uuid>, "models": {...} }
session/close  {"sessionId": ...} → {}
session/resume {"sessionId": ..., "cwd": ..., "mcpServers": []} → { "sessionId": ..., "models": {...} }
```

fork 实测继承上下文：对 fork 出的会话问「上一轮我让你回复什么」，答 `` `fork-base` ``。

`session/close` 之后 `session/resume` 仍能重新挂上（返回同一 sessionId）。

### 2.6 并发

单进程内 `session/new` 两次 → 两个不同 sessionId，并发 prompt 互不串味：

```
s1 reply: 'A-one' | s2 reply: 'B-two'
```

### 2.7 cancel

`session/cancel` → prompt 立即返回 `{ "stopReason": "cancelled" }`，无残留帧。

## 3. 模型选择（本方案的核心约束）

### 3.1 ACP 的模型列表是硬编码的

`configOptions[model].options` 恒为 8 个 base id：

```
gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen, gemini-4-argon,
gemini-3.8-flash, gemini-3.7-flash, gemini-3.6-flash, gemini-3.1-pro
```

`availableModels` 是这 8 个 × `high/low` 的展开（25 个，`gemini-4-neon` 缺 `low` 档共 25 个）。

**任何自定义模型名都会被拒**：

```
set 'magpie-ds'                        -> {"code": -32602, "message": "Unknown model ID: magpie-ds"}
set 'Magpie DeepSeek V4.1 Flash'       -> {"code": -32602, "message": "Unknown model ID: Magpie DeepSeek V4.1 Flash"}
set 'magpie-deepseek-v4.1-flash'       -> {"code": -32602, "message": "Unknown model ID: magpie-deepseek-v4.1-flash"}
set 'auto/deepseek-v4.1-flash'         -> {"code": -32602, "message": "Unknown model ID: auto/deepseek-v4.1-flash"}
set 'deepseek-v4.1-flash'              -> {"code": -32602, "message": "Unknown model ID: deepseek-v4.1-flash"}
```

`session/new` 的 `_meta.model` 也被忽略。

### 3.2 ACP 也不读 settings.json 的 customModelsConfig

决定性证据：settings.json 里配了 `gemini-4-neon → gemini-api://wuan/glm-5.3-flash`，ACP 选 `gemini-4-neon` 后，magpie 日志里收到的模型名是 **`gemini-4-neon`**（不是 `wuan/glm-5.3-flash`）：

```
12:02:04 | gemini-4-neon | 403
```

而 headless 走同一个 settings 文件时会正确解析成 `wuan/glm-5.3-flash`。所以：

> **ACP 直接把 base id 当模型名发给 `GOOGLE_GEMINI_BASE_URL`，`customModelsConfig` 只在 headless 生效。**

### 3.3 magpie 侧的正确配法

既然 ACP 发的是 base id，就**在 magpie 里把这 8 个 base id 勾选到某个 provider 下**，让网关认得它们。

magpie 的「午安 AI」provider 天然提供 4 个同名模型：

```bash
magpie provider models wuan +gemini-4-neon
magpie provider models wuan +gemini-4-carbon
magpie provider models wuan +gemini-4-hydrogen
magpie provider models wuan +gemini-3.8-flash
```

勾选后逐个实测（ACP 真实调用）：

| base id | magpie 结果 | ACP 回复 |
|---|---|---|
| `gemini-4-neon` | 200 | `ok` |
| `gemini-4-carbon` | 200 | `ok` |
| `gemini-4-hydrogen` | 200 | `ok` |
| `gemini-4-argon` | 200 | `ok` |
| `gemini-3.8-flash` | 200 | `ok` |
| `gemini-3.7-flash` | 403（无 provider 提供） | ⚠ 403 |
| `gemini-3.6-flash` | 403（无 provider 提供） | ⚠ 403 |
| `gemini-3.1-pro` | 404（实际发 `gemini-3.1-pro-preview`） | ⚠ 404 |

**未勾选时报错样例**（错误信息本身给出了解法）：

```
Error 403, Message: model gemini-4-hydrogen is not one of the models ticked for 午安 AI in magpie,
so magpie doesn't send it there; tick gemini-4-hydrogen in that provider's models to use it
```

**标题生成用的是另一个模型**：每次会话都会额外请求 `gemini-3.1-flash-lite`（失败不影响主流程，只是没有 AI 标题）：

```
W1217 11:43:04 conversation_title.go:219] Conversation title generation failed:
Error 404, Message: magpie knows no model "gemini-3.1-flash-lite"
```

### 3.4 结论：模型只能"预置"，不能"自定义"

| 通道 | 模型选择能力 |
|---|---|
| ACP | 只能选 8 个 base id；能用的子集取决于 magpie 里勾了哪些 |
| headless | `--model 'magpie/<provider>/<model>'` 任意自定义，配 `--settings magpie-settings.json` |

因此 CloudCLI 的模型目录（`models` facet）**应该直接读 ACP `session/new` 的 `configOptions[model].options`**，而不是自己编造模型列表；用户想用别的模型，得去 magpie 里勾选同名 base id。

## 4. headless 通道（备选 runtime）

### 4.1 单轮

```bash
export GEMINI_API_KEY=magpie-agy
export GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:3425
agy --settings ~/.gemini/antigravity-cli/magpie-settings.json \
    --model 'magpie/auto/deepseek-v4.1-flash' \
    -p "Reply with exactly: hs-ok" --output-format json
```

```json title=headless-json-result
{"conversation_id":"11e97b34-...","status":"SUCCESS","response":"hs-ok\n","duration_seconds":1.616514,"num_turns":1,"usage":{"input_tokens":6859,"output_tokens":4,"thinking_tokens":0,"cache_read_tokens":4096,"total_tokens":6863}}
```

### 4.2 stream-json 帧

```json title=headless-stream-json
{"event":"init","conversation_id":"...","init":{"model":"magpie/auto/deepseek-v4.1-flash","cwd":"/tmp/agytest","tools":[...61 个工具...],"permission_mode":"always-proceed"}}
{"event":"step_update","step_update":{"step_index":0,"state":"DONE","step_type":"user_input"}}
{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","usage":{...}}}
{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"parameters":{"CommandLine":"echo hi"}}}}
{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"tool","tool_info":{"output":"Command exited with code 0.\n\nCommand output:\nhi\r\n"}}}
{"event":"step_update","step_update":{"step_index":3,"state":"ACTIVE","step_type":"agent_response","text_delta":"stdout:\n\n```\nhi\n```"}}
{"event":"result","result":{"status":"SUCCESS","response":"...","num_turns":1,"usage":{...}}}
```

### 4.3 多轮（单进程）

`--input-format stream-json` 要求每行带 `event` 字段：

```bash
printf '%s\n%s\n' \
 '{"event":"user","message":{"role":"user","content":[{"type":"text","text":"Remember PINEAPPLE."}]}}' \
 '{"event":"user","message":{"role":"user","content":[{"type":"text","text":"What word?"}]}}' \
 | agy --settings "$MS" --model 'magpie/auto/deepseek-v4.1-flash' \
       --input-format stream-json --output-format stream-json --dangerously-skip-permissions
```

实测第二个 `result` 正确回答 `PINEAPPLE`，`num_turns: 2`。

**缺 `event` 字段会直接报错**：

```
{"event":"result","result":{"status":"ERROR","error":"stream input message is missing the \"event\" field",...}}
```

### 4.4 headless 的权限

`--dangerously-skip-permissions` 下 `init.permission_mode = "always-proceed"`，工具全部自动执行。不加该 flag 时，`run_command` 会被拒：

```
"permission check failed ... headless mode cannot prompt"
```

**headless 没有权限审批通道**，只能全开或全拒。这是它相对 ACP 的硬伤。

## 5. 历史存储

### 5.1 目录

```
~/.gemini/antigravity-cli/
├── conversations/<uuid>.db        # 每会话一个 SQLite，steps.step_payload 是 protobuf
├── conversation_summaries.db      # 汇总表 + FTS5 全文索引（明文！）
├── cache/last_conversations.json
├── cache/conversation_metadata.json
├── brain/ cache/ log/ presence/ implicit/ builtin/ updater/ crashes/
├── jetski_state.pbtxt
└── settings.json
```

### 5.2 每会话 DB 是 protobuf

```sql title=conversation-db-schema.sql
CREATE TABLE `steps` (
  `idx` integer, `step_type` integer NOT NULL DEFAULT 0, `status` integer NOT NULL DEFAULT 0,
  `has_subtrajectory` numeric NOT NULL DEFAULT false,
  `metadata` blob, `error_details` blob, `permissions` blob, `task_details` blob,
  `render_info` blob, `step_payload` blob, `step_format` integer NOT NULL DEFAULT 0,
  PRIMARY KEY (`idx`)
);
```

`step_payload` 是 protobuf 二进制（能读到明文片段 `Reply with exactly: pong`，但结构需要 proto 定义才能解）。**不推荐走这条路。**

### 5.3 汇总库有明文全文

```sql title=conversation-summaries-schema.sql
CREATE TABLE conversation_summaries (
  conversation_id text PRIMARY KEY, title text, preview text, step_count integer,
  last_modified_time datetime, workspace_uris text, status text, source text,
  project_id text, agent_name text, parent_conversation_id text, nesting_depth integer,
  last_user_input_time datetime, last_user_input_step_index integer, app_data_dir text, raw_summary blob
);
CREATE VIRTUAL TABLE conversations_fts USING fts5(
  conversation_id UNINDEXED, chunk_index UNINDEXED, chunk_first_step UNINDEXED,
  chunk_last_step UNINDEXED, last_modified_time UNINDEXED, step_count UNINDEXED,
  title, workspace, project, user_body, agent_body
);
```

`conversations_fts` 里 `user_body` / `agent_body` 是**明文**，但**只存正文，不含工具调用**：

```
conversation_id                          | chunk | user_len | agent_len
de30a7d6-...                             | 0     | 158      | 205
3261d57b-...                             | 0     | 71       | 15
```

### 5.4 推荐：用 `session/load` 回放

`session/load` 会把历史作为标准 ACP 帧逐条重放，**连工具调用都在**：

```
user_message_chunk | {"content":{"type":"text","text":"Run exactly this shell command..."}}
tool_call          | {"toolCallId":"call_605...","name":"run_command","status":"completed","title":"echo acp-tool-ok","rawInput":{...}}
agent_message_chunk| {"content":{"type":"text","text":"`acp-tool-ok`"},"messageId":"step-3"}
result             | {"sessionId":"...","models":{...}}
usage_update       | {"used":13422,"size":1048576}
```

因此 sessions facet 的策略：**列表读 `session/list` + `conversation_summaries.db`，详情走 `session/load` 回放**，完全不碰 protobuf。

## 6. MCP

- `session/new` 接受 `mcpServers: [{ name, type: "http", url, headers }]`，服务端日志确认 `Preloading 1 MCP servers of the session`。
- 但实测把 magpie 的 `http://127.0.0.1:3425/mcp/magpie/tools` 注入后，模型回答「None.」——因为该端点 `tools/list` 返回空（magpie 未装任何插件）：

```json title=magpie-mcp-tools-empty
{"id":2,"jsonrpc":"2.0","result":{"tools":[]}}
```

- **结论**：注入通道可用，本次没验出工具是因为 magpie 侧无工具。CloudCLI 侧按 traecli 的 `mcp` facet 结构写即可，`mcpCapabilities.http = true`。

## 7. 与 CloudCLI 现有 provider 的对照

| 维度 | traecli（模板） | antigravity |
|---|---|---|
| 协议 | ACP stdio | ACP stdio（同构） |
| 进程模型 | 单 child 服务全部会话 | 同；另有 `--process-per-session` 可选 |
| 模型配置 | `setConfigOption('model', id)` | 同，但 id 只有 8 个 base id |
| 权限 | `mode` 选项 + `request_permission` | 同，`default`/`accept-edits`/`plan` |
| 消息 id | 帧不带，runtime 自造 | **帧自带 `messageId: step-N`** |
| 历史 | 读本地 store | `session/load` 回放 |
| fork | 支持 | 支持，且继承上下文 |
| 关键差异 | — | **模型名不能自定义**，必须靠 magpie 勾选 base id |

**可直接复用的代码**：`shared/acp/acp.client.ts`（660 行，零依赖）、`shared/acp/acp-prompt.ts`。

**必须新写的差异点**：
1. `models` facet 读 `configOptions[model].options`，不要自造模型表。
2. runtime 启动时**显式注入** `GEMINI_API_KEY` 和 `GOOGLE_GEMINI_BASE_URL` 到 child env —— magpie 的 shell 函数不会被 daemon 继承。实测不注入直接报：

```
session/new -> {"code": -32000, "message": "Authentication required"}
```

3. 历史详情走 `session/load`，不要解 protobuf。

## 8. 待拍板（P1 前必须定）

| # | 决策点 | 选项 | 我的建议 |
|---|---|---|---|
| 1 | runtime 走 ACP 还是 headless | ACP（有权限审批）/ headless（有自定义模型） | **ACP**，模型限制用 magpie 勾选补 |
| 2 | 模型目录来源 | ACP `configOptions` / 自己读 magpie | **ACP `configOptions`**，单一真值 |
| 3 | 未勾选的模型怎么表现 | 隐藏 / 显示但报错 | **显示但标灰**，报错文案透传 magpie 原文 |
| 4 | `GEMINI_API_KEY` 从哪来 | 环境变量 / CloudCLI 设置页 / 读 magpie 配置 | 读 `~/.config/magpie/` 或让用户在设置页填 |
| 5 | 历史列表来源 | `session/list` / `conversation_summaries.db` | 两者合并：list 给 cwd 过滤，DB 给 step_count |
| 6 | 是否需要 headless 兜底 | 要 / 不要 | **要**，给「自定义模型 + 无审批」场景留口子 |

## 9. 下一步（P1）

1. 按 traecli 模板起 `server/modules/providers/list/antigravity/`，先只做 `runtime + models + sessions`。
2. `provider-capabilities.service.ts` 加 `antigravity` 条目（exhaustive，缺了就编译不过）。
3. `check-antigravity-format.mjs` + `references/antigravity.md` 补进 compat-check。
4. 全仓 provider id 触点扫（`server/shared/types.ts`、`src/types/app.ts`、`provider.routes.ts`、`agent.routes.ts`、`server/index.ts`、`public/api-docs.html`、`useChatProviderState.ts`、`ProviderSelectionEmptyState.tsx`、`ProviderLoginModal.tsx`）。

## 附：本次探针脚本

| 脚本 | 用途 |
|---|---|
| `/tmp/acp_probe6.py` | `session/load` 回放验证 |
| `/tmp/acp_probe7.py` | 自定义模型名各种拼法 |
| `/tmp/acp_probe8.py` | base id 键映射到 magpie 路由 |
| `/tmp/acp_probe9.py` | 默认模型继承 + 工具调用（无权限应答） |
| `/tmp/acp_probe10.py` | 工具调用 + autoReview escalate |
| `/tmp/acp_probe11.py` | 完整权限审批链路 |
| `/tmp/acp_probe12.py` | 多轮 / cancel / session-list / MCP 注入 |
| `/tmp/acp_probe13.py` | fork / resume / close |
| `/tmp/acp_probe14.py` | mode 取值枚举 |
| `/tmp/acp_probe15.py` | `--dangerously-skip-permissions` / 缺 env |
| `/tmp/acp_probe16.py` | `acp --settings` 被拒 |
| `/tmp/acp_probe17.py` | 全局 `--settings` 对 ACP 无效 |
| `/tmp/acp_probe18.py` | 多自定义模型映射 |
| `/tmp/acp_probe19.py` | 8 个 base id × effort 全量映射 |

原始帧：`/tmp/acp_frames_full.txt`、`/tmp/acp_frames_permission.txt`、`/tmp/acp_frames_sweep.txt`。
