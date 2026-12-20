# CloudCLI Agent MCP 跨 Harness 调度技术方案（三审定稿）

> **状态**：三审定稿（吸收两轮审阅 + 三点定向复核，冲突项已裁定）· **日期**：2026-12-17 / 2026-12-18 · **范围**：`server/`（后端）、`shared/`（类型）、CLI 子命令；**前端无改动**
> **目标读者**：参与批阅的 AI / 工程师
> **决策背景**：用户希望 CloudCLI 里的任一 agent 能像 V2EX 讨论的 cospan 那样，用 `send / wait / continue` 调度另一个（不同 provider 的）会话干活。先做性价比最高的一步：把现有 Agent API 包成 MCP 工具，复用现有运行原语，不引入编排状态机。
> **参考文档**：
> - `docs/research/CloudCLI借鉴Orca能力-方案.md`（「多评审扇出」定义 §四；B 编排包本期 CUT §WorkBuddy 决策）
> - `docs/research/CloudCLI借鉴T3Code能力-方案.md`（A3：不做 durable workflow）
> - 会话 `01a2817f-d909-7467-82d4-e68cc26a5d9d`（V2EX 第 1/2/3 代 agent 协作方案整理）
> - 本文末「审阅批注」与「审阅意见处理结果（二审）」：逐条核实记录

> **二审主要修订**：provider 由 11 家更正为 **12 家**（补 `antigravity`）；§5.4 权限默认表按各 runtime 的 `unattended` 实际行为重写（`plan` 在 claude 被降级、在 traecli/antigravity/opencode 不可用，dsh/openclaw 的 `bypassPermissions` 会被降级并挂起）；`agent_spawn` 增加启动失败前置校验与启动结果确认；`agent_wait` 增加 `aborted` 判定、native id 解析、结果缓冲截断回落；路由改挂 `validateApiKey` 之前；catalog 启动时 upsert + resync 自愈；desktop 打包版 stdio command 补 `ELECTRON_RUN_AS_NODE`；移除自造 `delegations` Map，改用 `onRunSettled`；显式补会话广播与 `permissionMode` 持久化说明。
> **三审定稿修订**：① 新增硬规则「调用 runtime 的 `clientOptions.permissionMode` 必须显式非空」；② 补 `workbuddy/pi/zcode/omp` 四家的有效模式（DSH 与 Claude 分歧裁定：**开放 + 采用保守档位 + M0 e2e 写操作拦截作为放行门槛**）；③ MCP 执行类错误改为 `isError: true` + 结构化 `{code,message,retryable,hint}`，仅协议错误用 JSON-RPC error；④ `agent_continue` 省略 `permissionMode` 时读会话行，非法则返回 `PERMISSION_MODE_REQUIRED`（不沿用、不回退）；⑤ 启动确认改为确定性检查；⑥ 启动失败会话清理、`timeoutMs=0`、`checkInstalled` 缓存等细节定稿。

---

## 0. 结论摘要（TL;DR）

**新增一个 `cloudcli-agent` MCP 服务**，向 harness 暴露 4 个工具：

| 工具 | 对应 cospan 原语 | 作用 |
|---|---|---|
| `agent_list_providers` | — | 列出可用的 provider、安装状态、MCP 有效权限模式与默认模式 |
| `agent_spawn` | `send` | 在指定 provider 上新建一个会话并**后台起跑**，立即返回 `sessionId` |
| `agent_wait` | `wait` | 长轮询等待该会话结束，返回状态 + 截断后的最终回复 |
| `agent_continue` | `continue` | 往同一会话续发一条消息 |

实现上**不新造执行引擎**：复用 Agent API 已有的 provider 白名单（`agent.routes.ts:11`，**12 家**）、`runDetachedChatTurn`（`chat-websocket.service.ts:907`）、`chatRunRegistry` / `onRunSettled`、`sessionsService.createAppSession/fetchHistory`，以及 `browser-use` 已跑通的 **stdio MCP 桥 + 受管 catalog 条目** 形态（`browser-use.service.ts:577-591,598-600`、`browser-use-mcp.ts`）。权限模式校验不直接照搬 `AGENT_PERMISSION_MODES`，而是维护一份「MCP 在 `unattended: true` 下的有效模式表」（§5.4）。

**不做**：编排状态机 / DAG、worktree 自动隔离、轮次上限服务端硬约束、前端新页面、数据库 schema 变更。这些全部留给后续 P2 或已定义的「多评审扇出」小项。

预计工作量：**约 3.5 人日**（M0 实测 0.5 天 + M1 实现 2 天 + M2 测试与接入验证 1 天，较初稿 +0.5 天用于二审补充项）。

---

## 1. 背景与目标

### 1.1 来自于 V2EX 会话的 3 代做法

| 代际 | 代表 | 核心机理 | CloudCLI 对应能力 |
|---|---|---|---|
| 第 0 代 | 人肉复制粘贴 | 人搬运 review 意见 | 无（不解决） |
| 第 1 代 | 原生 sub-agent | harness 自己派生、独立上下文 | 已有展示/跟踪/停止（`WorkflowPanel`、`readWorkflowAgentActivity`、`stopBackgroundTask`） |
| 第 2 代 | cc-pair、claude-gpt-workflow、oh-my-opencode | 跨模型互审、往返落盘、轮次上限 | 有多 provider / fork / worktree / Agent API，缺统一发起入口；社区插件 CoAgent / ccx 已部分覆盖 |
| 第 3 代 | cospan、Dudu | 只调官方 headless CLI，`send → wait → continue`；子任务 trajectory 留在仓库外，主上下文只收摘要；有轮次上限 | **缺**：Agent API 只能在 CloudCLI 外部被调用，CloudCLI 内的 agent 没有工具能调它 |

本方案补齐第 3 代在 CloudCLI 内的「调用入口」：让正在 CloudCLI 会话里运行的 agent，可以主动拉起另一个 provider 的 CloudCLI 会话、等它跑完、拿回摘要、再续问。

### 1.2 目标

1. CloudCLI 内任一已接入 MCP 的 harness 会话，都能调用 `agent_spawn / agent_wait / agent_continue` 调度另一 provider 的独立 CloudCLI 会话。
2. 子会话是**正常 CloudCLI 会话**：出现在侧边栏、可实时打开观看、可在 UI 中止、历史照常持久化。
3. 父 agent 只拿回**截断后的最终回复**（默认 8000 字符），子会话的探索过程不回灌主上下文（对齐 cospan 的上下文卫生）。
4. 鉴权与凭据不进入 transcript；复用 MCP catalog 的按 harness 开关（Settings 的 MCP Matrix），前端零改动。
5. 不触碰既有 Agent API、定时任务、聊天协议的对外契约。

### 1.3 非目标（本期明确不做）

- 不做 Task/Dispatch/DAG、任务状态机、双 ID 完成权威（Orca B 包仍 CUT）。
- 不做自动 worktree 隔离与合并（P2；v1 只接受调用方传入的 `projectPath`）。
- 不做服务端轮次上限 / 递归深度追踪硬约束（先写进工具描述与使用约定 + 每进程 spawn 总次数兜底；P2 再评估）。
- 不做 `agent_cancel` 工具（用户可在 UI 中止子会话；P2 再补）。
- 不做 fan-out 汇总 UI（那是已定义的「多评审扇出」小项，3–5 人日，可在本方案之上再做）。
- 不做 durable workflow / 跨重启恢复的任务表。

---

## 2. 已确认事实（代码依据）

> 以下均为当前仓库实测/已读代码，不是推测。

### 2.1 Agent API 已有能力

- provider 白名单：`server/modules/agent/agent.routes.ts:11`（`AGENT_RUN_PROVIDERS`，**12 个 provider**：`claude/cursor/codex/opencode/dsh/workbuddy/pi/zcode/omp/openclaw/traecli/antigravity`）。
- 权限模式表：`agent.routes.ts:32-39`（`AGENT_PERMISSION_MODES`）。有 6 家显式列条：`claude`（`bypassPermissions/default/acceptEdits/plan`）、`codex`（`bypassPermissions/acceptEdits`）、`opencode`（`bypassPermissions/default`）、`traecli`（`auto/default/bypassPermissions/plan`）、`antigravity`（`auto/default/acceptEdits/plan`）、`cursor`（仅 `bypassPermissions`）。
  - ⚠️ 其余 6 家（`dsh/workbuddy/pi/zcode/omp/openclaw`）不在表里，Agent API 回落为 `['bypassPermissions']`，且 `query*` 调用处硬编码 `permissionMode: 'bypassPermissions'`。**这不代表 runtime 按 bypass 执行**（见 §5.4）。本方案不改 Agent API。
- 已有三个端点：
  - `GET /api/agent/capabilities` → `{ permissionModes, unattended: true, sessionStatus: true }`（`:999`）
  - `GET /api/agent/sessions/:sessionId` → `{ sessionId, providerSessionId, provider, processing }`（`:1007`）
  - `POST /api/agent` → 新建或续跑（传 `sessionId`），支持 `projectPath|githubUrl`、`provider/model/effort/permissionMode`、`stream`、`unattended`、`createBranch/createPR`（`:1021` 起）；解析会话 id 用 `getSessionById(id) ?? getSessionByProviderSessionId(id)`（`:1076`）。
- 非流式响应收集器已有跨 provider 的助手文本提取逻辑 `ResponseCollector.getAssistantMessages()`（`agent.routes.ts:656`）：处理 `kind==='text' && role==='assistant'`、`stream_delta`（仅 `text` 通道，跳过 `thinking`）+ `stream_end` 聚合；**`stream_end` 不判断 channel**（thinking 的 `stream_end` 也会 flush text pending），这是现状行为，抽函数时不得顺手改（`agent.routes.ts:668`）。

### 2.2 可复用的无头执行原语

- `runDetachedChatTurn(input, { runtime })`（`chat-websocket.service.ts:907`，经 `websocket/index.ts` 导出）：
  - 在 `chatRunRegistry` 里注册成一次**标准 run**：侧边栏可见、可打开观看、可被 UI abort；`dispatchRun` 里无条件 `recordSessionSelection`（`:326-330`，异常被 catch 吞掉）。
  - 返回 `Promise<{ started: boolean; error: string | null }>`，**等 run 完全结束才 resolve**；`started: false` 的早期失败分支（`hasRuntime` 不成立、`startRun` 返回 null）不会阻塞到结束，但不能靠 `await` 它来判断启动（`await` 会等到结束）。
  - `unattended: true` 的实际效果按各 provider runtime 而异（§5.4），**不是统一的「自动拒绝审批」**。
- `chatRunRegistry`（`websocket/index.ts:3` 导出 `chatRunRegistry`、`onRunSettled`）：
  - `getRun(sessionId)` / `isProcessing(sessionId)` / `listRunningRuns()`；**只按 app session id 索引**；
  - `ChatRun`（`chat-run-registry.service.ts:26-61`）只有 `status: 'running' | 'completed'`、`exitCode`、`lastError`，**没有 `aborted` 字段**；`aborted` 只在 `complete` 事件的 `aborted` 字段里；`handleChatAbort`（`chat-websocket.service.ts:720-723`）传 `{ exitCode: success ? 0 : 1, aborted: true }`，中止时 `exitCode` 可能为 0；
  - `run.events` 按 `seq` 缓存，上限 `MAX_BUFFERED_EVENTS_PER_RUN = 5000`（`:77`），超限 `splice` 丢最早的（`:161`）；`hasReplayGap(appSessionId, afterSeq)`（`:380-385`）判断缓冲是否已丢帧：`events[0].seq > afterSeq + 1`（传 `afterSeq: 0` 即 `oldestSeq > 1`）；完成态保留 5 分钟；
  - `onRunSettled(listener: (appSessionId: string) => void)`（`:178-183`）在 `complete` 事件到达时触发，覆盖 UI 中止、runtime 崩溃与非本服务发起的 run；返回取消订阅函数。
- 会话操作：
  - `sessionsService.createAppSession(provider, projectPath, initialMessage)`（`sessions.service.ts:679-706`）→ 建 app 会话行（默认名字 `buildCloudCliSessionName(initialMessage)`），**只写库不广播**；
  - `sessionsService.renameSessionById(sessionId, name)`（`:1468`）→ 写 `custom_name` 且 `name_source = 'manual_rename'`（`sessions.db.ts:1143-1155`）；`name_source = manual_rename` 后 `canWriteTitle`（`session-title.service.ts:82`）返回 false，AI 自动标题不再生效；同样不广播；
  - `sessionsService.fetchHistory(sessionId, { limit, offset, ... })`（`:1085`）；`sliceTailPage` 语义：`limit: N, offset: 0` 取最新 N 条；
  - `sessionsService.setSessionParent`（`:600-628`）限制「同项目、父不能有父、子不能有子」，**不能表示多层树深度**；
  - 侧边栏更新靠 `broadcastSessionUpserted(sessionIdOrProviderSessionId, change)`（`session-upsert-broadcast.service.ts:113`，`websocket/index.ts:7` 导出），`change` 为 `'metadata' | 'content'`。
- provider 可用性：`providerRuntimeService.hasRuntime(provider)`（`provider-runtime.service.ts:94-100`）只是 `Boolean(resolveProvider(name).runtime)`，注册过就为 true，**不能代表 CLI 已安装**；真实安装状态读 `providerRegistry.resolveProvider(id).auth.checkInstalled()`（`CliVersionProbe = { installed, exitCode, version }`，`server/shared/types.ts:1288-1292`）。
- 默认模型：`providerModelsService.resolveResumeModel`（`provider-models.service.ts:612-626`）顺序是「**会话行记录的 model** → 请求 model → undefined」；Agent API 则显式 `model || providerModels?.DEFAULT`（`agent.routes.ts:1224`）。两条路径**不等价**（Cursor 自定义模型 / `CUSTOM_MODELS_ONLY` 场景尤其明显），MCP service 需自行补 `model || providerModels.DEFAULT`。

### 2.3 现成的 MCP 接入形态（browser-use 模板）

- **stdio MCP 脚本** `server/modules/browser-use/browser-use-mcp.ts`：换行分隔 JSON-RPC，实现 `initialize`（`protocolVersion: 2024-11-05`）、`tools/list`、`tools/call`；通过 `fetch` 转发到本机 HTTP 工具路由，环境变量 `CLOUDCLI_BROWSER_USE_MCP_TOKEN` / `CLOUDCLI_BROWSER_USE_API_URL`（`:57-58`），`API_TIMEOUT_MS` 默认 60000（`:59`）。
- **HTTP 工具路由** `browser-use-mcp.routes.ts`：`POST /tools/:toolName`，Bearer 或 `x-browser-use-mcp-token` 头，token 来自 `app_config` 自动生成（key `browser_use_mcp_token`），`secretsMatch` 比较；返回 `{ success, data }`。
  - ⚠️ `server/index.ts:263` 有全局 `app.use('/api', validateApiKey)`，位置在 317 行挂载 `/api/browser-use-mcp` **之前**；`validateApiKey`（`auth.middleware.ts:14-24`）在 `process.env.API_KEY` 存在时强制要求 `x-api-key`，否则 401。新路由必须避开或兼容这一层。
- **受管 MCP catalog 条目**：`mcpCatalogService.upsertManagedEntry()`（`mcp-catalog.service.ts:517`）只写 catalog 不投影；`cloudcli-` 前缀（`:93`）由 CloudCLI 拥有、矩阵里只能开关不能编辑；`resyncCatalogToProviders()`（`:597`）对已启用该条目的 harness 做幂等投影校验/修复（两成本 `browser-use.service.ts:577-591` `getCatalogDraft` 与 `:598-600` `syncCatalogEntry`）。
- **CLI 子命令**：`cli.service.ts:238` 有 `browser-use-mcp` case；`cli.module.ts:90-92` 懒加载 `../browser-use/index.js` 的 `startBrowserUseMcp()`；`browser-use/index.ts` 内部 `await import('./browser-use-mcp.js')`（保证先加载 env）。
- **脚本定位兜底**：`browser-use.service.ts:145-159` `getMcpCommand()` 优先 `process.execPath + path.join(__dirname, 'browser-use-mcp.js')`，不存在时回落 `cloudcli browser-use-mcp`。
  - ⚠️ 桌面打包版中 `process.execPath` 是 Electron 二进制；`electron/localServer.js:107-127` 启动 server 时用 `getNodeRuntime()` 给它加了 `ELECTRON_RUN_AS_NODE: '1'`（`:118`）。`getMcpCommand()` 没带这个 env，打包版会拉起 Electron 而不是 node——新方案的 draft 必须处理。

### 2.4 确认不存在的

- 没有任何给 harness 暴露「起 CloudCLI 会话 / 续跑会话」的 MCP 工具（唯一内建 MCP 是 browser-use）。
- 无会话级并发上限（`scheduled-tasks` 的 `MAX_CONCURRENT_RUNS = 2` 是定时任务模块自己的，`scheduled-task-dispatcher.service.ts:32`）。
- Goal 统一功能只有方案文档（`CloudCLI多Harness-Goal功能接入实施方案.md`，状态待评审），代码中无 `supportsGoal` / `chat.goal`。

---

## 3. 方案总览

```mermaid title=Agent-MCP调度链路
---
title: Agent-MCP 调度链路
---
flowchart LR
  A[父会话<br/>Claude / Codex / 任一 harness] -->|MCP stdio JSON-RPC| B[cloudcli-agent<br/>agent-mcp stdio 桥]
  B -->|POST /api/agent-mcp/tools/:name<br/>Bearer token| C[agent-mcp.routes]
  C --> D[agent-mcp.service]
  D -->|createAppSession / rename / broadcast| E[sessionsService]
  D -->|runDetachedChatTurn unattended| F[providerRuntimeService]
  F --> G[子会话<br/>另一个 provider CLI]
  G -->|标准 chat run：侧边栏可见 / 可 Abort| H[chatRunRegistry]
  D -->|agent_wait 读 complete/events 或 fetchHistory| H
```

> 说明：代码块 `title=` 按工作台 Markdown 规范保留；为确保 GitHub / Obsidian 的 mermaid 渲染器识别标题，图内另用 mermaid frontmatter `title:`。

### 3.1 设计取舍

| 决策 | 选择 | 理由 |
|---|---|---|
| MCP 形态 | 对齐 browser-use：**stdio 桥 + 本机 HTTP 工具路由** | 现有模板可抄，token 不进 transcript，不依赖 harness 对远程 MCP 的支持差异 |
| 启动语义 | **异步 `spawn` + 独立 `wait` 长轮询** | MCP 工具调用可能受 harness 超时限制；子 agent 可能跑数分钟，不能让一次 tool call 一直阻塞 |
| 执行路径 | `runDetachedChatTurn`（非 Agent API 路由内部代码） | 标准 run 注册，UI 可见可 abort；复用定时任务已跑通的 detached 路径；避免复制 1600 行 agent.routes 的分支 |
| 鉴权 | 专用受管 token（`app_config` key `agent_mcp_token`） | 不要求用户把个人 API key 写进 MCP 配置；与 browser-use 同安全模型 |
| 投放方式 | `cloudcli-agent` 受管 catalog 条目 + MCP Matrix 开关 + 启动 resync 自愈 | 用户自行决定哪几个 harness 拿到工具；前端零改动 |
| 结果提取 | 优先 `chatRunRegistry.getRun().events`（复用 `getAssistantMessages` 口径；`hasReplayGap` 时回落 `fetchHistory` 翻页） | 结果与 Agent API 一致；避免全量拉 transcript；规避 5000 条缓冲截断 |
| 数据库 | 无 schema 变更 | 子会话就是普通 session 行；无状态表 |

---

## 4. MCP 工具契约

> 工具名统一 `agent_*`；在 harness 内实际显示为 `mcp__cloudcli-agent__agent_spawn` 等。成功返回 `content: [{ type: 'text', text: JSON.stringify(data) }]`。
>
> **错误分两层（不沿用 browser-use 的 `throw` 模板）**：
> - **执行类错误**（参数非法、`SESSION_BUSY`、`PROVIDER_NOT_INSTALLED`、权限模式不合法、并发/总量超限、启动失败等）：返回 MCP tool result 的 `isError: true`，`content` 为结构化 JSON `{ code, message, retryable, hint, ... }`，模型可直接读取判断是否重试（`agent_spawn` 非幂等，不能触发客户端自动重试）；HTTP 层返回 `{ success: false, error: { code, message, ... } }`，stdio 桥映射为 `isError: true` 结果，**只对协议层错误（鉴权失败、未知方法/未知工具、JSON 不可解析）返回 JSON-RPC error**。
> - 错误码最小集合：`INVALID_ARGUMENT`、`PROVIDER_NOT_FOUND`、`PROVIDER_NOT_INSTALLED`、`PERMISSION_MODE_NOT_ALLOWED`、`PERMISSION_MODE_REQUIRED`、`PROJECT_NOT_FOUND`、`SESSION_NOT_FOUND`、`SESSION_BUSY`（`retryable: true`）、`CONCURRENCY_LIMIT`、`SPAWN_TOTAL_LIMIT`、`SPAWN_FAILED`、`TOOL_NOT_FOUND`。

### 4.1 `agent_list_providers`

- 入参：无。
- 返回：

```json title=agent_list_providers 响应示例
{
  "providers": [
    {
      "id": "claude",
      "installed": true,
      "version": "2.x.y",
      "permissionModes": ["acceptEdits", "bypassPermissions"],
      "defaultPermissionMode": "acceptEdits"
    },
    {
      "id": "dsh",
      "installed": false,
      "version": null,
      "permissionModes": ["auto"],
      "defaultPermissionMode": "auto"
    }
  ]
}
```

- 说明：
  - 列出 `AGENT_RUN_PROVIDERS` 全部 **12 家**（12 家均按 §5.4 表开放；任一家在 M0 的 V3 e2e 不通过则从响应与 spawn 白名单中移除）；
  - `installed` / `version` 来自 `auth.checkInstalled()`（`CliVersionProbe`），不用 `hasRuntime`（它恒为 true）；该探测结果在 list 中用进程内 **30 秒 TTL 缓存**，`agent_spawn` 时用新鲜探测兜底；
  - `permissionModes` / `defaultPermissionMode` 来自 **MCP 有效模式表**（§5.4），不是 `AGENT_PERMISSION_MODES` 原表；工具描述中注明「仅为 `unattended: true` 下实际可用/可预期的模式」。

### 4.2 `agent_spawn`

| 参数 | 类型 | 必填 | 约束 / 默认 | 说明 |
|---|---|---|---|---|
| `message` | string | 是 | 1–100000 字符 | 给子会话的首条指令 |
| `provider` | string | 否 | 默认 `claude`；必须在 `AGENT_RUN_PROVIDERS` 内 | 子会话的 harness |
| `projectPath` | string | 否 | 默认取 stdio 桥的 `process.cwd()`（M0 V1 实测；不可靠则改必填） | 必须是已存在目录；服务端 `normalizeProjectPath` + 存在性检查；**拒绝 `/`、`~`、用户 home 目录本身** |
| `model` | string | 否 | 服务端显式 `model || providerModelsService.getProviderModels(provider).DEFAULT` | 与 `POST /api/agent` 口径一致（补齐 detached 路径缺的这层，见 §2.2、V4） |
| `effort` | string | 否 | 传给 runtime | 同 Agent API |
| `permissionMode` | string | 否 | 必须在该 provider 的 **MCP 有效模式表**（§5.4）内；默认见表；**省略时取有效模式表默认值并显式写入 `clientOptions.permissionMode`，禁止把 `undefined` 透传给 runtime** | 不再接受在 unattended 下被降级/拒绝的模式（如 claude/traecli/antigravity 的 `plan`） |
| `name` | string | 否 | ≤ 120 字符 | 传了则调 `renameSessionById`，写入 `name_source = 'manual_rename'`，此后 AI 不再自动改名；不传则用 `buildCloudCliSessionName(message)` 默认名 |

- 行为：
  1. 校验 provider / permissionMode / projectPath / `checkInstalled().installed` / 并发与总量上限；
  2. `createAppSession` → 可选 `renameSessionById` → **`await broadcastSessionUpserted(sessionId, 'metadata')`**（保证侧边栏立刻出现）；
  3. 发起 `runDetachedChatTurn({ sessionId, userId, content: message, options, unattended: true })`：**不把它整体 await 到结束**，但要确认「已启动」——
     - 发起前再做 `hasRuntime(provider)`、（新会话）`isProcessing(sessionId)` 前置校验；`clientOptions.permissionMode` 已显式非空（§5.4 硬规则）；
     - `dispatchRun` 在第一个 `await` 之前已同步调用 `chatRunRegistry.startRun`，因此**不做固定 300ms 等待**：调用后在 `setImmediate`/微任务后直接读 `chatRunRegistry.getRun(sessionId)`；同时在同一 promise 上挂 `.then/.catch` 记录终态 `{ started, error }`；
     - 判定：没有 run，或 promise 已 settle 且 `started: false` → **当场返回 `SPAWN_FAILED`**；run 处于 `running` → 返回 `running`；极快已经结束 → 按终态返回（`completed`/`failed`）。
     - 仅当「从未真正起跑」（`started: false` / registry 无 run）时清理：`deleteOrArchiveSessionById(sessionId, { force: true, deletedFromDisk: false })` + 广播 `session_removed`（需从 websocket barrel 导出 `broadcastSessionRemoved`），并释放计数；**已 `started: true` 后结束或报错的保留会话**，便于查看失败原因。
  4. 返回中包含实际生效的 `permissionMode`（`recordSessionSelection` 会把它写进 session 行，见 §5.6）。
- 返回：

```json title=agent_spawn 响应示例
{
  "sessionId": "0bb5f0fa-...",
  "provider": "codex",
  "projectPath": "/Users/me/projects/demo",
  "permissionMode": "acceptEdits",
  "model": "gpt-5-codex",
  "status": "running",
  "hint": "Call agent_wait with this sessionId before agent_continue."
}
```

- 错误（均以 `isError: true` + 结构化 `{code,message,retryable,hint}` 返回）：`INVALID_ARGUMENT`、`PROVIDER_NOT_FOUND`、`PROVIDER_NOT_INSTALLED`、`PERMISSION_MODE_NOT_ALLOWED`、`PROJECT_NOT_FOUND`、`CONCURRENCY_LIMIT`、`SPAWN_TOTAL_LIMIT`、`SPAWN_FAILED`；同会话已有 run 仅 continue 触发 `SESSION_BUSY`（`retryable: true`）。

### 4.3 `agent_wait`

| 参数 | 类型 | 必填 | 约束 / 默认 | 说明 |
|---|---|---|---|---|
| `sessionId` | string | 是 | | `agent_spawn` / `agent_continue` 返回的 app 会话 id；也接受 provider-native id，但**先解析**（见行为 1） |
| `timeoutMs` | number | 否 | 默认 30000，范围 0–120000；`0` = 只检查一次立即返回 | 本轮最多阻塞等待多久；到点未结束返回 `running` |
| `maxChars` | number | 否 | 默认 8000，范围 500–32000 | 最终回复截断上限（对齐 cospan `observe` 的 ≤8KiB 思路） |

- 行为：
  1. **先解析成 app id**：`const appId = getSessionById(input) ?? getSessionByProviderSessionId(input)`；之后所有 `chatRunRegistry` / `fetchHistory` / 广播调用**只用 `appId`**（registry 只认 app id，直接传 native id 会误判为未运行）。
  2. 若 `isProcessing(appId)`：主路径通过 `onRunSettled` 等待该 `appId` settle，`isProcessing` 轮询只作兜底（间隔 1 秒）；`onRunSettled` 已在模块初始化时订阅一次，维护 `Map<appId, Set<resolver>>` 即可，不另造 delegations 状态。
  3. 超时仍 `isProcessing` → 返回 `status: "running"`。
  4. 已结束（或本来就不是本进程的 run）：判定状态与结果。
- 状态判定优先级（**必须按此顺序**）：
  1. 有 `chatRunRegistry.getRun(appId)`：先查 `run.events` 中 `complete` 事件的 `aborted === true` → **`cancelled`**（即使 `exitCode === 0`）；
  2. `run.status === 'completed'` 且 `run.exitCode !== 0` → `failed`，`error = run.lastError`；
  3. 否则 `completed`；
  4. run 不存在且 `!isProcessing(appId)`（5 分钟保留期已过 / 服务重启 / 非本服务发起）：**一律返回 `status: "unknown"` + `hint`**，不再靠历史尾行猜 `completed`；可选附带已提取到的最后一条 assistant 文本但标注 `status: unknown`。
- 结果提取：
  - 优先从 `run.events` 用共享函数 `getAssistantMessagesFromEvents(events)` 取**最后一条** assistant 文本；
  - 若 `chatRunRegistry.hasReplayGap(appId, 0)` 为 true（`events[0].seq > 1`，5000 条缓冲已丢最早的帧）→ 视为不可信，**回落 `fetchHistory`**；
  - `fetchHistory(appId, { limit, offset })` 从尾部往回翻页（每页 50 条，最多 5 页），找最后一条 `kind==='text'` 且 `role==='assistant'` 且非空的 `content`；找不到返回 `result: null`；
  - 截断到 `maxChars`，返回 `truncated: true/false` 与 `chars`（原始长度）。
- 返回：

```json title=agent_wait 响应示例
{
  "sessionId": "0bb5f0fa-...",
  "provider": "codex",
  "status": "completed",
  "permissionMode": "acceptEdits",
  "result": "……最终回复正文……",
  "truncated": false,
  "chars": 1234
}
```

### 4.4 `agent_continue`

| 参数 | 类型 | 必填 | 约束 / 默认 | 说明 |
|---|---|---|---|---|
| `sessionId` | string | 是 | 已存在会话（app id 或 native id，同样先解析成 app id） | provider 由会话行决定，不允许切换（与 Agent API 一致） |
| `message` | string | 是 | 1–100000 字符 | 续发消息（例如让 reviewer 补充意见） |
| `model` | string | 否 | 省略时沿用会话行已记录的 model；会话行没有记录则取 `providerModels.DEFAULT`，并显式传给 runtime | 显式传入则覆盖；注意 `recordSessionSelection` 写入失败会被吞（§2.2），仍有「会话行优先」的既有局限 |
| `effort` | string | 否 | 省略时不传（沿用/无额外 effort） | 显式传入覆盖 |
| `permissionMode` | string | 否 | 省略时先读会话行 `permission_mode`：① 在 MCP 有效模式表内 → 显式注入该值；② 有记录但不在表内（如用户 UI 设过 `plan`）→ 返回 `PERMISSION_MODE_REQUIRED`，带 `provider`、`recordedMode`、`recordedModeSource`、`allowedModes`，**不沿用、不静默回退**；③ 无记录 → 用该 provider 的 MCP 默认值；三步结果都必须显式写入 `clientOptions.permissionMode` | detached 路径不读会话行，必须由 service 主动解析后显式传入 |

- 行为：会话不存在或正在跑 → 结构化报错（`SESSION_NOT_FOUND` / `SESSION_BUSY`）；否则同 spawn 的启动确认流程起下一轮 detached turn，返回同 `agent_spawn`；同样回显 `permissionMode`。
- 工具描述与报错 hint 写明：遇到 `PERMISSION_MODE_REQUIRED` 时，调用方从 `allowedModes` 里显式选一个重试即可继续。
- 工具描述中写明协作约定（非服务端强制）：**每个子任务默认最多续问 3 轮，达上限或双方无分歧变化就停下来把结论交回父会话**（来自 cc-pair 的轮次上限经验）。

---

## 5. 服务端设计

### 5.1 模块边界与文件清单

遵循 `backend-module-standards`：新建功能模块 `agent-mcp`，路由只做解析/校验/响应，业务在 service；跨模块只走 `index.ts` barrel。

**新建 `server/modules/agent-mcp/`**

| 文件 | 职责 | 模板 |
|---|---|---|
| `agent-mcp.ts` | stdio MCP 可执行入口：`initialize / tools/list / tools/call`，转发 HTTP 工具路由；顶部 `import '../../load-env.js'`；按请求动态算 HTTP timeout（≥ `timeoutMs + 15000`）；**执行类错误映射为 `isError: true` 工具结果，不照抄 browser-use 的 `throw` 模板** | `browser-use/browser-use-mcp.ts` |
| `agent-mcp.routes.ts` | `POST /tools/:toolName`；token 鉴权（Bearer / `x-agent-mcp-token`，`secretsMatch`）；协议层错误走 JSON-RPC/401/404，执行类错误返回 `{ success: false, error: { code, message, ... } }` 由桥转 `isError: true`；按工具名解析入参调 service | `browser-use/browser-use-mcp.routes.ts` |
| `agent-mcp.service.ts` | token 生成与读取、受管 catalog 草稿与同步（upsert + resync）、`listProviders / spawn / wait / continue`、有效权限模式表（含四家新 provider）、默认 model 解析、continue 的会话行权限解析、并发/总量计数、启动失败清理、结果提取与翻页 | 新写（可注入依赖，便于测试） |
| `agent-mcp.module.ts` | 组装生产依赖：fs、appConfig、sessions、models、runtime、run registry（`onRunSettled`）、`runDetachedChatTurn`、`broadcastSessionUpserted`、agent 常量 | `agent/agent.module.ts` |
| `index.ts` | barrel：`createAgentMcpModule`、`createAgentMcpRouter`、`startAgentMcp`（懒 `import('./agent-mcp.js')`）、`syncAgentMcpCatalogEntry` | `browser-use/index.ts` |
| `tests/` | service / routes / 结果提取 / 权限模式测试 | 现有模块测试 |

**修改（后端触点，逐处最小改动）**

| 文件 | 改动 |
|---|---|
| `server/index.ts` | `app.use('/api/agent-mcp', parsePublicBody, agentMcpRouter)` **挂在 `app.use('/api', validateApiKey)`（第 263 行）之前**（与 `/api/auth` 同层），避免 `API_KEY` 环境下被全局校验 401；启动时调一次 `syncAgentMcpCatalogEntry()`（upsert + resync） |
| `server/modules/cli/cli.service.ts` | 增 `agent-mcp` 子命令与 help 文案（照 `browser-use-mcp` 第 140/238 行） |
| `server/modules/cli/cli.module.ts` | 增 `startAgentMcp` 依赖（照第 90-92 行懒加载） |
| `server/modules/agent/index.ts` | 从 barrel 导出 `AGENT_RUN_PROVIDERS`、`AGENT_PERMISSION_MODES`（消费者：`agent-mcp` 模块，需按规范补注释）；或者复制到 `server/shared/types.ts` 单一来源——建议前者，避免动 Agent API 路由实现 |
| `server/modules/agent/agent.routes.ts` | 仅把 `ResponseCollector.getAssistantMessages`（`:656`）内的消息提取逻辑抽成可复用函数（放 `server/shared/utils.ts`，两个消费者：Agent API 与 agent-mcp），**行为不变**（保留 `stream_end` 不判 channel 的现状）；`AGENT_RUN_PROVIDERS` 改为 `export const` |

**不改**：`src/` 任何文件、数据库 schema / migration、Agent API 的请求响应结构、定时任务模块、browser-use 模块（packaged 的 Electron 坑只在 agent-mcp 新 draft 里处理，另记待修）。

### 5.2 结果提取（统一口径）

把 `agent.routes.ts:656` `getAssistantMessages()` 的遍历规则（`kind==='text' && role==='assistant'`；`stream_delta` 仅 `text` 通道拼接，`stream_end` 终结；末尾 flush pending；容忍非 `kind` 字符串的 route status 消息）抽成 `server/shared/utils.ts` 的 `getAssistantMessagesFromEvents(events)`：

- Agent API 的 `ResponseCollector.getAssistantMessages()` 改为调用它；
- `agent-mcp.service` 对 `chatRunRegistry.getRun(appId).events` 调用同一函数，取最后一条 `content`；
- **不顺手修改** `stream_end` 不分 channel 的行为（Agent API 现有契约，改需单独一笔 + 回归）；
- 两侧输入不同构：Agent API 的 `messages` 含 route 自己发的不带 `kind` 的消息；registry 的 `events` 全是 `NormalizedMessage` 且可能被 5000 条上限截断——截断判断在调用方做（`hasReplayGap(appId, 0)`），函数本身只负责提取；
- run 缓冲过保留期（5 分钟）、有 replay gap 或不存在时，回落 `fetchHistory` 尾部翻页（每页 50、最多 5 页）提取最后一条 assistant 文本。

### 5.3 Token 与 MCP Catalog 投放

镜像 browser-use，并修正两处跟模板不同的点：

1. `app_config` key `agent_mcp_token`：首次需要时 `randomBytes(32).toString('hex')` 生成并持久化。
2. `getCatalogDraft()`：`name: 'cloudcli-agent'`、`transport: 'stdio'`、`config: { command, args: [<moduleDir>/agent-mcp.js], env: { CLOUDCLI_AGENT_MCP_TOKEN, CLOUDCLI_AGENT_MCP_API_URL: http://127.0.0.1:<port>/api/agent-mcp, ... } }`；脚本不存在时回落 `command: 'cloudcli', args: ['agent-mcp']`。
   - **桌面打包版**：当 `process.env.ELECTRON_RUN_AS_NODE === '1'` 或 `process.versions.electron` 存在（由 `electron/localServer.js:107-127` `getNodeRuntime()` 启动）时，stdio command 的 env 必须带 `ELECTRON_RUN_AS_NODE: '1'`，否则 `process.execPath` 是 Electron 二进制，桥起不来；在 packaged 环境不要走 `cloudcli` 回落（或确认 PATH 里有对应二进制）。
3. 启动时 `syncAgentMcpCatalogEntry()`：`upsertManagedEntry(draft)`（只写 catalog，`:517`）+ **`await mcpCatalogService.resyncCatalogToProviders()`**（`:597`，对已启用该条目的 harness 做幂等投影校验/修复；无启用条目的 harness 自动跳过）。条目不默认投放到任何 harness，由用户在 Settings MCP Matrix 逐个打开。`cloudcli-` 前缀自动受保护、不可编辑删除。
4. **挂载顺序**：`/api/agent-mcp` 必须在 `app.use('/api', validateApiKey)` 之前挂载；HTTP 路由自身做 token 校验（Bearer / `x-agent-mcp-token`），与 Agent API 的 `api_keys`、用户登录态无关。这样 `API_KEY` 配置与否都能用。
5. 桥的 HTTP 超时：**按请求动态计算** `timeoutMs + 15_000`（`agent_wait` 默认 30s → 45s，最大 120s → 135s；其他工具用固定 60s），不能用固定的 `API_TIMEOUT_MS` 默认 60s，否则 `timeoutMs=120000` 会在 60s 被桥自己掐断并抛 JSON-RPC error。

### 5.4 权限模式默认值（按 runtime 实际行为修订）

`agent_spawn` / `agent_continue` 的 `permissionMode` 由 **MCP 自己的有效模式表**校验与默认，不直接沿用 `AGENT_PERMISSION_MODES` 的「列表第一项」。以下全部基于当前 runtime 代码核实（`unattended: true` 下）：

| provider | MCP 默认 | MCP 允许模式 | 说明（代码依据） |
|---|---|---|---|
| `claude` | `acceptEdits` | `acceptEdits`, `bypassPermissions` | `claude-runtime.provider.ts:363`：`unattended && plan` 会被改写成 `default`；且 detached 路径不传 `enforcePermissionMode`，`default` 会退回用户全局 settings，结果不可预期。故 **`plan` 不在 MCP 允许表**，`default` 也不作为默认；`acceptEdits` 是唯一可预期的保守模式，要写文件放宽显式传 `bypassPermissions` |
| `codex` | `acceptEdits` | `acceptEdits`, `bypassPermissions` | `codex-runtime.provider.ts:485-545`：`acceptEdits` → `workspace-write` + `approvalPolicy: 'never'`；`bypassPermissions` → `danger-full-access` + `on-request` + `BYPASS_APPROVAL_ANSWERS`。⚠️ `never` 会让 Codex **自动 decline 所有 MCP elicitation**（`:502-507`），子会话若也需要调 MCP 工具须显式 `bypassPermissions` |
| `traecli` | `auto` | `auto`, `bypassPermissions` | `traecli-runtime.provider.ts:289-294`：仅 `auto`/`bypassPermissions` 自动应答；`default`/`plan` 在 `run.unattended` 下直接 `respond({ outcome: 'cancelled' })` 拒绝请求，MCP 不提供 |
| `antigravity` | `auto` | `auto` | `antigravity-runtime.provider.ts:265-276`：`auto` 自动应答；其余模式在 unattended 下直接 `cancelled`；`:439-443` 的 ACP mode 映射也不含 `bypassPermissions`。只开放 `auto` |
| `opencode` | `bypassPermissions` | `bypassPermissions` | `opencode-runtime.provider.ts` 不读 `unattended`；`:252 resolveAutomaticPermissionReply` 仅 `bypassPermissions` 全放行、`acceptEdits` 只放行 edit；其余审批请求等 `TOOL_APPROVAL_TIMEOUT_MS`（`:151`，默认 55s）后拒绝——委托下基本不可用。故只开放 `bypassPermissions` |
| `cursor` | `bypassPermissions` | `bypassPermissions` | 唯一可用模式 |
| `dsh` | `auto` | `auto` | `dsh-runtime.provider.ts:780`：`permissionMode: options.permissionMode === 'auto' ? 'auto' : 'default'`——传 `bypassPermissions` 被降级为 `default`；`handleAcpPermissionRequest`（`:182-207`）只有 `auto` 自动应答分支，其余挂 `pendingPermissions` 等 UI、无 `unattended` 判断，一直挂到 ACP `promptTimeoutMs`（`acp.client.ts:130` 默认 3,600,000，dsh `:620` 显式 3,600,000）后失败 |
| `openclaw` | `auto` | `auto` | `openclaw-runtime.provider.ts:502` 同一行逻辑；`handleAcpPermissionRequest`（`:202-232`）同样只有 `auto` 自动应答 |
| `pi` | `readonly` | `readonly`, `bypassPermissions` | `pi-runtime.provider.ts:108-113`：`readonly` → `--tools read,grep,find,ls`（真正的只读工具白名单）；其他任何值（含 `default`、`bypassPermissions`）→ `--no-approve` 全自主运行。`readonly` 前端已声明（`src/shared/permissionModes.ts:22`），Agent API 未暴露 |
| `omp` | `readonly` | `readonly`, `bypassPermissions` | `omp-runtime.provider.ts:116-121`：同样的只读白名单机制，其他值全自主；默认 `readonly` |
| `zcode` | `acceptEdits` | `acceptEdits`, `bypassPermissions` | `zcode-runtime.provider.ts:36-52`：`acceptEdits→guarded`（跑普通工具、拒绝危险命令），`bypassPermissions→yolo`，`default→build` 在 headless 下连普通命令都拒并 3 次熔断；默认 `guarded` |
| `workbuddy` | `auto` | `auto`, `bypassPermissions` | `workbuddy-runtime.provider.ts:43,172-183`：`default/acceptEdits/plan` 直接发 error + `complete(exitCode:1)`；`auto` 进程内批准保留护栏，`bypassPermissions` 放开；默认 `auto` |

> **硬规则**：`detached` 路径不读会话行——`dispatchRun` 只把 `clientOptions` 摊进 `runtimeOptions`，runtime 只看 `options.permissionMode`；若省略该字段，claude 会落到用户全局 `permissions.defaultMode`，可能直接全权限。因此 `agent-mcp.service` **必须在调用 `runDetachedChatTurn` 前把最终模式显式写入 `clientOptions.permissionMode`，禁止透传 `undefined`**（spawn 取表默认；continue 按 §4.4 先读会话行，非法则报 `PERMISSION_MODE_REQUIRED`）。
>
> 说明：Agent API 的 `AGENT_PERMISSION_MODES` 与硬编码 bypass 是现状，本方案不改它；上表只约束 MCP 入口。显式传入不在 MCP 允许表内的值（如 claude 的 `plan`、dsh 的 `bypassPermissions`）直接返回结构化 `PERMISSION_MODE_NOT_ALLOWED`，不静默改写。**DSH 与 Claude 的分歧已裁定**：这四家开放并采用上表保守档位（`readonly`/`guarded`/`auto` 比原 `bypassPermissions` 更安全），但 M0 必须通过 V3 e2e（只读/守卫档位写文件必须失败、`auto` 能正常结束），不通过则移除该 provider 的开放资格。

### 5.5 并发、生命周期与重启

- **不自造 `delegations: Map`**：`chatRunRegistry` 本身是权威，配合模块初始化时订阅一次的 `onRunSettled(listener)` 维护 `waiters: Map<appId, Set<() => void>>` 和并发计数；`runDetachedChatTurn` 的 promise 仍然挂 `.then/.catch` 仅用于「启动失败（`started: false`）识别 + 兜底释放计数」，两处释放用幂等 `Set/appId` 防重复。
- 并发上限：`CLOUDCLI_AGENT_MCP_MAX_CONCURRENT`（默认 4；仅统计本服务发起的活跃 run，spawn 确认 started 后 +1，在 `onRunSettled` / 兜底回调中 -1）；超过时 `agent_spawn` 返回明确错误（提示先 `agent_wait` 或等子会话结束），不排队。与定时任务的 `MAX_CONCURRENT_RUNS = 2` 互不干扰。
- 每进程 spawn 总次数上限：`CLOUDCLI_AGENT_MCP_MAX_SPAWN_TOTAL`（默认 100），防止递归派生无限串行；**不采用 `parent_session_id` 追踪深度**——`setSessionParent` 同项目/父不能有父/子不能有子，且 stdio 桥无法可靠传父会话 id，多层树无法表达。
- `agent_continue` 遇到会话已有进行中 run：返回明确的 `SESSION_BUSY` 错误（不自动中断；与 `runDetachedChatTurn` 默认行为一致）。
- 服务重启：`chatRunRegistry` 与计数清空，进行中的子 run 随 provider 进程结束而中断；`agent_wait` 对无 run 的会话一律返回 `unknown` + hint（不猜 `completed`），写进工具描述，不承诺自动恢复。

### 5.6 安全与权限

- **信任边界**：能调用 MCP 工具的 harness 会话等价于持有调用者权限；`cloudcli-agent` 默认**不在任何 harness 打开**，由用户通过 MCP Matrix 显式启用（建议先只对 Claude/Codex 开）。
- **token 不进 transcript**：token 只存在 server 端 `app_config` 与 harness 的 MCP 配置 env 中，stdio 桥从 env 读取后放 HTTP 头，不打印、不返回在工具结果里。
- **路径**：`projectPath` 必须存在且做 `normalizeProjectPath`；拒绝 `/`、`~`、用户 home 根目录；沿用 Agent API 的「本地单用户可信」口径，不做目录白名单（若后续公网多用户化，再收敛到已登记项目路径）。
- **权限持久化副作用**：`dispatchRun` 无条件 `recordSessionSelection`（`chat-websocket.service.ts:326-330`），会把本轮 `permissionMode` 写入 `sessions.permission_mode`（`provider-models.service.ts:488-502`，`:499-501`）。委托会话在 UI 里继续聊会继承该权限。**选择方案 (a)**：接受该行为，但 `agent_spawn` / `agent_continue` 返回中显式回显实际 `permissionMode`（§4.2），并在工具描述与文档中注明；不做事后还原（避免与用户手动切换/UI 输入竞态）。
- **递归派生风险**：子会话若也配了 `cloudcli-agent` 可再派生。v1 依靠工具描述约定「被委托会话不要再派生」+ 并发上限 + 每进程 spawn 总量上限兜底；深度追踪见 §5.5（不做）。
- **成本/失控**：无服务端轮次上限，靠工具描述里的「默认 ≤3 轮」约定与 UI 手动 Abort 兜底；P2 再评估服务端轮次计数（需会话归属标记）。

---

## 6. 工具描述约定（写进 `agent-mcp.ts` 的 description）

1. 先 `agent_list_providers` 再 `agent_spawn`（看 `installed` 与 `permissionModes`）；`provider` 不传默认 `claude`。
2. `agent_spawn` 返回后必须 `agent_wait` 再 `agent_continue`；不要在一个子任务上无限续问，**默认最多 3 轮**，无新结论就停下汇报。
3. 只读评审：`pi`/`omp` 用 `readonly`（真正的只读工具白名单）；`claude`/`codex` 用 `acceptEdits`（codex 注意事项见下）；`zcode` 用 `acceptEdits`（guarded 守卫）；`traecli`/`antigravity`/`dsh`/`openclaw`/`workbuddy` 用 `auto`；**不要再传 `plan`**（claude 下会被降级为不可预期的 `default`，traecli/antigravity/opencode 下会被取消/拒绝）。不要在没有必要的情况下用 `bypassPermissions`。
4. **codex + `acceptEdits`**：`approvalPolicy: 'never'` 会自动 decline 所有 MCP elicitation；若子会话也需要调用 MCP 工具，显式传 `bypassPermissions`。
5. 执行类错误（`isError: true`）返回 `{ code, message, retryable, hint }`：`SESSION_BUSY` 标 `retryable: true`，先 `agent_wait` 再重试；`PERMISSION_MODE_REQUIRED` 按返回的 `allowedModes` 显式选模式重试；`SPAWN_FAILED` 不要自动重试，先查原因。
6. 子会话的完整过程留在它自己的会话里（侧边栏可查看），父会话只依赖 `agent_wait` 返回的截断摘要，不要要求子会话回传全量 transcript。
7. 每个 `agent_wait` 调用有 `timeoutMs` 上限 120 秒，超时返回 `running` 时继续调 `agent_wait`。
8. `projectPath` 不传时用 stdio 桥的 cwd（M0 V1 实测；若怀疑不对，显式传当前项目绝对路径；服务端拒绝 `/`、`~`）。
9. `permissionMode` 会随子会话持久化（侧边栏继续聊会沿用）；传 `name` 会使会话变为手动命名，AI 不再自动生成标题。
10. 被委托的子会话不要再调用 `cloudcli-agent` 派生下一层。

---

## 7. 测试与验收

### 7.1 单元 / 路由测试

- `agent-mcp.service`：
  - `listProviders` 返回 **12 家**、`installed/version`（来自 checkInstalled stub；list 30s 缓存，spawn 新鲜探测）、有效模式与默认模式（claude/codex/zcode=acceptEdits、pi/omp=readonly、antigravity/dsh/openclaw/workbuddy=auto、traecli=auto、opencode/cursor=bypassPermissions）。
  - `spawn`：provider 白名单校验、CLI 未安装 → `PROVIDER_NOT_INSTALLED`、MCP 允许表外权限模式（如 claude `plan`、dsh `bypassPermissions`）→ `PERMISSION_MODE_NOT_ALLOWED`、projectPath 不存在/为 `/` 或 `~` → `PROJECT_NOT_FOUND`、成功建会话 + `renameSessionById`（仅传 name 时）+ `broadcastSessionUpserted(appId, 'metadata')`、默认 model 落 `DEFAULT`、**`clientOptions.permissionMode` 恒为非空**（省略时不传 undefined）、调用 `runDetachedChatTurn`（注入 fake，断言 `unattended: true`、options 正确）、**确定性启动确认**（`setImmediate` 后查 registry，`started:false`/无 run → `SPAWN_FAILED` 而非 running，并 force delete 会话 + 广播删除 + 释放计数）、并发与总量上限。
  - `wait`：native id 先解析为 app id；`timeoutMs=0` 只检查一次；超时返回 `running`；settle 后：`complete.aborted === true` 且 `exitCode === 0` → **`cancelled`**；`exitCode !== 0` → `failed`；否则 `completed`；结果截断到 `maxChars` 且 `truncated/chars` 正确；`hasReplayGap` 为 true 时回落 `fetchHistory`；`fetchHistory` 尾页不足时翻页命中；无 run → `unknown`（不判 `completed`）；未知 sessionId → 错误。
  - `continue`：复用会话行 provider 与 projectPath；会话不存在 → `SESSION_NOT_FOUND`、正忙 → `SESSION_BUSY`（`retryable: true`）；不允许换 provider；省略 model 沿用会话行/默认；`permissionMode` 省略时：行内合法则注入该值，行内有记录但非法 → `PERMISSION_MODE_REQUIRED`（带 `recordedMode`、`allowedModes`），无记录用默认；所有路径 `clientOptions.permissionMode` 非空；回显 permissionMode。
  - `getAssistantMessagesFromEvents`：`text` 行、`stream_delta`/`stream_end` 聚合、`thinking` 跳过、`stream_end` 不判 channel 的现状、末尾无 `stream_end` flush、容忍非 `kind` 消息（沿用 Agent API 现有测试口径，确保 Agent API 行为不回归）。
- `agent-mcp.routes`：缺/错 token → 401；未知工具 → 404；**协议层**错误走相应状态；**执行类**错误 → HTTP 200 `{ success: false, error: { code, message, retryable, hint } }`，桥将其转成 MCP `isError: true` 的文本结果；断言 `SESSION_BUSY.retryable === true`、`PERMISSION_MODE_REQUIRED` 字段齐全。
- 桥：`agent_wait` 请求动态 timeout = `timeoutMs + 15000`（单测校验 header/AbortSignal 逻辑或无固定 60s 截断）；执行类错误输出 `isError: true`，不抛 JSON-RPC error。
- 权限持久化：spawn 返回的 permissionMode 与 `sessions.permission_mode` 一致；continue 非法记录模式不会改写会话行。

### 7.2 接入验证（手工 + 真实 harness）

1. `npm run build:server` 后重启 daemon；打开 Settings 的 MCP Matrix，能看到且仅能开关 `cloudcli-agent`；在 `claude`、`codex` 上打开。
2. Claude 会话里让模型调用 `mcp__cloudcli-agent__agent_list_providers` —— 返回 **12 家** provider、安装状态与有效权限模式。
3. 让 Claude 会话调用 `agent_spawn` 起一个 `codex` 子会话做只读评审（`permissionMode: "acceptEdits"`），`agent_wait` 拿到结果；**spawn 后不打开任何标签页，侧边栏应立刻出现该会话**，打开可见流式输出、运行中显示状态、可手动 Abort。
4. `agent_continue` 续问一轮；`agent_wait` 拿到第二轮结果；验证同一会话不回退。
5. 不带 token 的**请求头**直接 POST `/api/agent-mcp/tools/agent_spawn` → 401；**设置 `API_KEY` 环境变量后**，stdio 桥带 Bearer token 的全链路仍正常（不被全局 `validateApiKey` 拦）。
6. 检查 harness 配置与子会话 transcript：无 token 明文进入 transcript（配置 env 除外，属预期）。
7. 并发上限：同时 spawn 超过 4 个 → 第 5 个明确报错；等一个结束可再起、计数回落；总量上限生效。
8. 中途重启 daemon：子会话被中断，`agent_wait` 不卡死，返回 `unknown` + hint。
9. UI 手动 Abort 运行中的子会话：`agent_wait` 返回 `cancelled`，不是 `completed`。
10. 手动删掉 harness 配置里的 `cloudcli-agent` 条目后重启，matrix 里仍开着 → 启动 resync 自动修回。
11. **桌面打包版（`desktop:pack`）** 下重复第 1–4 步（验证 `ELECTRON_RUN_AS_NODE` 的 stdio bridge 能启动）；dev `node dist-server` 通过不算完成。
12. 权限默认验证：`dsh`/`openclaw` 用 `auto` 起子会话（需要审批的工具能自动通过并正常结束，不挂 1 小时）；`traecli`/`antigravity`/`workbuddy` 用 `auto`；`claude`/`codex`/`zcode` 不传 `permissionMode` 实际为 `acceptEdits`；`pi`/`omp` 不传实际为 `readonly`。
13. **V3 e2e 放行门槛**：分别在 `pi`/`omp`（`readonly`）、`zcode`（`acceptEdits`）下让子会话尝试写文件，必须被拒绝/失败；`workbuddy`（`auto`）能正常完成一次需要审批的任务。任一家不通过 → 从 MCP 开放名单移除并在文档注明。
14. `agent_continue` 的权限解析：对 UI 里把会话设为 `plan` 的会话调用续问，应返回 `PERMISSION_MODE_REQUIRED`（带 `allowedModes`），按提示显式传模式后成功；不传模式时不会把 `undefined` 漏给 runtime。
15. 错误返回：触发 `SESSION_BUSY` / 非法参数，harness 侧看到的是 `isError: true` 的结构化 JSON（而非 transport 故障），且不会自动重试 `agent_spawn`。
16. 回归：现有 `POST /api/agent` 行为、定时任务、browser-use MCP 回归通过；`npm run typecheck`、`npm run lint`、相关 `node --test` 通过。

### 7.3 验收标准

- Claude 会话可完成一次「调 Codex 子会话评审 → 取回摘要 → 续问一轮」全链路。
- 子会话在 CloudCLI UI 中可见（spawn 后立即可见）、可实时查看、可 Abort，Abort 被判为 `cancelled`。
- 没有 schema 迁移、没有前端改动；既有 Agent API/定时任务测试不回归。
- 打包版桌面端全链路通过；设置 `API_KEY` 的环境下全链路通过。

---

## 8. 实施分期

| 阶段 | 内容 | 估时 | 产出 |
|---|---|---|---|
| **M0 实测** | 见 §9 待验证项（cwd、harness MCP 工具超时、未覆盖 provider 的权限行为、catalog 投放、打包版桥启动、`API_KEY` 环境透传） | 0.5 天 | 实测结论回填本文 |
| **M1 实现** | `agent-mcp` 模块（service / routes / stdio / module）、有效权限模式表、默认 model 解析、CLI 子命令、server 挂载（validateApiKey 之前）与 catalog upsert+resync、常量与提取函数抽取、会话广播与启动确认 | 2 天 | 代码 + 单测 |
| **M2 验证** | 接入 Claude/Codex 真机全链路、desktop:pack 验证、回归与文档（本方案 + 使用说明） | 1 天 | 验收记录 |

**P2（本期不做，留口子）**：`projectPath` → 自动 worktree 创建与合并；`agent_cancel` 工具（走 `runtime.abort` + 合成 complete）；轮次计数/告警；多评审扇出服务与汇总 UI；webhook 回调作为 `wait` 的事件源。另：browser-use 的打包版 `ELECTRON_RUN_AS_NODE` 既有隐患，抽公共 stdio node command 解析后**单独一笔 commit 修**，不混入本功能。

---

## 9. 待实测项与已结案结论

### 9.1 已由代码核实的结论（原 V3 / V4，不再列为待实测）

| 原项 | 结论 | 代码依据 | 方案落点 |
|---|---|---|---|
| V3（claude/traecli/antigravity/dsh/openclaw/opencode unattended 权限行为） | claude `plan`→`default`（且受用户 settings 影响）；traecli `default`/`plan` 拒绝；antigravity 非 `auto` 拒绝；dsh/openclaw 仅 `auto` 生效，其他值挂 1 小时；opencode 不读 `unattended`，非 bypass 等 55s 后拒 | 见 §5.4 各条 | §5.4 重写 |
| V3 补充（workbuddy/pi/zcode/omp 代码行为） | `pi/omp` 仅 `readonly` 走只读工具白名单（其他值全自主）；`zcode` `acceptEdits→guarded`、`bypassPermissions→yolo`、`default→build` headless 拒绝；`workbuddy` `default/acceptEdits/plan` 直接失败退出，`auto`/`bypassPermissions` 可用 | `pi-runtime.provider.ts:108-113`、`omp-runtime.provider.ts:116-121`、`zcode-runtime.provider.ts:36-52`、`workbuddy-runtime.provider.ts:43,172-183` | §5.4 增四行，默认分别为 `readonly`/`readonly`/`acceptEdits`/`auto`；M0 用 V3 e2e 验证写操作拦截后再放行 |
| V4（detached 与 Agent API 默认 model 等价性） | **不等价**：detached 走 `resolveResumeModel`（会话行优先→请求→undefined），Agent API 显式 `model \|\| DEFAULT` | §2.2 | service 内显式补 `model \|\| providerModels.DEFAULT` |

### 9.2 仍需 M0 实测

| # | 待验证 | 为什么会影响方案 | 若假设不成立怎么办 |
|---|---|---|---|
| V1 | harness 启动 stdio MCP 子进程时的 cwd 是否等于当前项目目录（至少 Claude Code、Codex） | 决定 `projectPath` 能否缺省为 `process.cwd()` | 改成 `projectPath` 必填，或 stdio 桥从自身 cwd 之外再探测（不可靠则必填） |
| V2 | Claude Code / Codex / 其他目标 harness 对单个 MCP 工具调用的默认超时 | 决定 `agent_wait` 默认/最大 `timeoutMs`（当前 30s/120s；桥动态 timeout = timeoutMs+15s） | 若 harness 超时 < 135s，下调 `timeoutMs` 上限，让调用方多轮 `agent_wait` |
| V3 | **e2e 放行门槛**：`pi`/`omp` 的 `readonly`、`zcode` 的 `acceptEdits` 在真实 `unattended` 子会话里确实挡住写操作；`workbuddy` 的 `auto` 能正常完成需审批任务且不挂起 | 四家按代码读出的保守档位开放，但行为未经真实 harness 验证 | 任一家不通过：从 MCP 开放名单移除并在 §5.4/§4.1 注明；不退回 `bypassPermissions` |
| V5 | `cloudcli-agent` 受管 catalog 条目投放到各 harness 的 user scope 是否都成功（至少 claude/codex/traecli），以及 **desktop:pack 打包版**下 stdio 桥能否启动（`ELECTRON_RUN_AS_NODE`） | 决定工具是否所有目标 harness 可用 | 对该 harness 禁用并在文档注明；打包版桥失败则修正 command/env 后复测 |
| V6 | 完成 run 的 5 分钟保留窗口与 `agent_wait` 调用节奏是否够用；`hasReplayGap`/翻页 `fetchHistory` 在各 provider 是否都取到最后一条 assistant 文本 | 决定结果提取主/备路径可靠性 | 延长保留窗口或改为始终 `fetchHistory` + 轮询 |
| V7 | 同时 spawn 多个 provider 时 `recordSessionSelection` 写入的 permissionMode 与返回回显一致；`API_KEY` 环境下路由不被全局中间件拦截 | 验证权限持久化与鉴权顺序 | 调整挂载顺序/回显逻辑 |

---

## 10. 决策点（请批阅时拍板）

| # | 决策 | 选项 | 建议 |
|---|---|---|---|
| Q1 | MCP 的默认权限模式 | ① 按 §5.4 修订后的有效模式表（保守优先） ② 与 Agent API 一致取列表第一项 | **①**：委托场景默认更保守，且已排除 unattended 下的假值 |
| Q2 | `agent_spawn` 是否同步等结果 | ① 异步 spawn + wait 长轮询 ② 一次 tool call 阻塞到结束 | **①**：避免 harness MCP 超时 |
| Q3 | MCP 委托并发上限 | ① 默认 4、超限拒绝 ② 不设上限 ③ 默认 2 与定时任务对齐 | **①**（env 可调）；另加每进程 spawn 总量上限 100 |
| Q4 | v1 是否带 worktree 自动隔离 | ① 不带，只收 `projectPath` ② 带 | **①**：worktree 绑定与合并串行化成本高，留给 P2 |
| Q5 | 轮次上限/递归派生 | ① 先工具描述约定 + 并发/总量兜底，服务端不做深度追踪 ② 本期就做服务端计数/深度 | **①**：`parent_session_id` 无法表达多层树，先跑通，P2 视真实用量再硬化 |
| Q6 | token 鉴权方式 | ① 专用受管 token（照 browser-use） ② 要求用户配 API key | **①**：零配置、不暴露用户 API key；路由挂 `validateApiKey` 之前 |

---

## 审阅批注

### Claude · `0bb5f0fa-bb94-4a47-aad1-62598a36130d`

> [!CAUTION] §5.4 权限模式表在 `claude` 与 `traecli` 上不成立：`plan` 会被 runtime 主动降级
> `claude-runtime.provider.ts:363` 有一行 `unattended && permissionMode === 'plan' ? 'default' : permissionMode`，注释写明「plan 模式会无限等待 `ExitPlanMode`，无人值守时会把任务永久挂住」。而 `runDetachedChatTurn` 的委托 run **全部**带 `unattended: true`（§4.2、§5.4 均已如此设计）。
>
> 后果：§5.4 表里 `claude` 默认 `plan`、`traecli` 默认 `plan` 在 MCP 委托场景下**根本到不了 provider**，claude 实际跑的是 `default`；而 `enforcePermissionMode` 未传（`runDetachedChatTurn` 不设这个选项，只有 `agent.routes.ts:1221` 会传），于是 `default` 又会退回「用户 settings 的 `permissions.defaultMode` 说了算」——子会话的实际权限由用户全局配置决定，父 agent 完全不可预期。traecli 侧 `traecli-runtime.provider.ts:289` 同样在 unattended 下改写审批行为。
>
> 这是**事实性错误**，不是待实测项。建议：把 §5.4 表里 claude/traecli 的「只读优先」改为 `acceptEdits` 或 `default` 并在文档里写明「unattended 下 plan 不可用」，同时把「`permissionMode: plan` 用于只读评审」这条从 §6 工具描述约定里删掉或改成 `acceptEdits`——否则调用方会以为自己拿到了只读会话，实际拿到的是写权限会话。

> [!CAUTION] §4.2 `agent_spawn` 不 await 启动，会把启动失败静默报成 `status: "running"`
> `runDetachedChatTurn` 的两个失败分支都发生在 `dispatchRun` 早期：`runtime.hasRuntime(provider)` 为 false、`startRun` 返回 null（会话已有 run）。这两条都只体现在返回值的 `started: false` 上。方案要求 spawn「**不 await** 地启动 → 立即返回」，那么 `hasRuntime` 不成立时 spawn 照样回 `{"status": "running"}`，父 agent 拿到一个永不完成的会话，后续 `agent_wait` 只能等到超时或 `unknown`。
>
> §4.2 的错误列表写了「runtime 不可用」，但没写实现上怎么保证它能在返回前被捕获。建议：spawn 里**先自行校验** `providerRuntimeService.hasRuntime(provider)` + 目标会话 `isProcessing`，再发起 run；或者启动后 yield 一个 tick（`await new Promise(r => setImmediate(r))`）再查一次 `chatRunRegistry.isProcessing(sessionId)`，为 false 就当场报错。这一条不修，子会话起不来时会表现为「等两分钟然后拿不到结果」，最难排查。

> [!WARNING] §4.3 状态判定：UI 中止的 run `exitCode` 是 **0**，只看 exitCode 会把 cancelled 判成 completed
> `handleChatAbort`（`chat-websocket.service.ts:720-723`）用的是 `completeRunIfCurrent(run, { exitCode: success ? 0 : 1, aborted: true })`——用户主动中止时 `exitCode === 0`。方案写的是「`run.status === 'completed'` 且 `run.exitCode !== 0` → failed；中止 → cancelled」，但 `ChatRun` 类型（`chat-run-registry.service.ts:26-61`）里**没有 `aborted` 字段**，`status` 只有 `'running' | 'completed'` 两态。
>
> 也就是说 `aborted` 只能从 `run.events` 里最后一条 `complete` 事件的 `aborted` 字段读出来（`createCompleteMessage` 确实写了它）。方案需要显式写出这一点，否则实现者照着 §4.3 写，用户手动 Abort 的子会话会被报成 `completed`，父 agent 拿着一句半截输出当结论。建议判定顺序改为：先扫 `complete` 事件的 `aborted` → `cancelled`，再判 `exitCode !== 0` → `failed`。

> [!WARNING] §5.3 / §4.3 桥的 HTTP 超时会小于 `timeoutMs` 上限
> 照抄的 `browser-use-mcp.ts:59` 是 `CLOUDCLI_BROWSER_USE_API_TIMEOUT_MS || 60000`，而 §4.3 给 `agent_wait` 的 `timeoutMs` 上限是 **120000**。如果 agent-mcp 桥沿用 60s 默认，`agent_wait(timeoutMs: 120000)` 会在第 60 秒被桥自己 `AbortSignal.timeout` 掐断，抛出的是 JSON-RPC error 而不是 `status: "running"`，调用方无法按 §6 第 5 条「超时返回 running 就继续调」的逻辑重试。
>
> 建议：桥的 HTTP 超时必须 ≥ `timeoutMs` 上限 + 余量（如 `timeoutMs + 15000`），并且按请求动态算，不能用固定 env 值。同时 V2 要一并确认 harness 侧 MCP 工具超时——若 harness 超时低于 120s，那 §4.3 的默认 30000 / 上限 120000 就应整体下调，否则调用方拿到的是 harness 的报错，不是我们的 `running`。

> [!WARNING] §4.2 / §5.5 副作用未记录：`permissionMode` 会被写进子会话的会话行
> `dispatchRun` 里无条件调用 `providerModelsService.recordSessionSelection(provider, sessionId, clientOptions)`（`chat-websocket.service.ts:326-330`），而它会把 `permissionMode` 落到 `sessions.permission_mode`（`provider-models.service.ts:499-501`）。委托 run 走的是同一条路径，所以 spawn 传的 `bypassPermissions` 会**持久化在子会话上**。
>
> 影响：用户在侧边栏打开这个子会话接着聊，composer 会恢复 `bypassPermissions` 继续跑——MCP 的一次性委托变成了一个长期 bypass 的会话。§1.2 目标 2 说「子会话是正常 CloudCLI 会话，可实时打开观看」，这个「正常」正好把权限也继承过去了。
>
> 建议二选一：(a) 接受它，但在 `agent_spawn` 返回值里显式回显实际生效的 `permissionMode`，让父 agent 和用户都看得见；(b) 在 agent-mcp.service 里启动前记录、启动后还原会话行的 `permission_mode`。至少要写进已知限制，不能完全不提。

> [!TIP] §5.5 不需要自造 `delegations: Map` —— `onRunSettled` 已经是现成的
> `chat-run-registry.service.ts:178` 导出了 `onRunSettled(listener)`，`session-title.service.ts:378` 和 `scheduled-message-dispatcher.service.ts:272` 都在用。它比自造 promise map 强的地方是：**它由 registry 在 `complete` 事件到达时触发，覆盖 UI 中止、runtime 崩溃、以及非本服务发起的 run**，而 `delegations` 只能记住本进程自己 spawn 的那些。
>
> §4.3 现在是「有委托跟踪项就等 promise，否则轮询 `isProcessing`」两套逻辑，其实一套 `onRunSettled` + `isProcessing` 就够。删掉 `delegations` 能省掉 §5.5 的整个生命周期管理，也顺手解决了「重启后 delegations 清空」的分支。

> [!TIP] §4.3 第 1 步需要写死：registry 只认 app session id
> 方案说 `agent_wait` 也接受 provider-native id（与 Agent API 一致）。但 `chatRunRegistry` 是按 **app session id** 索引的，`isProcessing(providerNativeId)` 永远返回 false——如果不先做 `getSessionById(id) ?? getSessionByProviderSessionId(id)` 解析（`agent.routes.ts:1076` 就是这个写法），传 native id 会立刻被判成「没在跑」，然后走 `fetchHistory` 兜底，拿到一个可能还没写完的 transcript。建议把「先解析成 app id，之后所有 registry 调用都用它」写成第 1 步的硬要求。

> [!NOTE] §5.4 opencode 的结论可以提前给出，不必等 M0
> opencode runtime **不读 `unattended`**（全仓 `opencode-runtime.provider.ts` 无此选项），审批一律走 `TOOL_APPROVAL_TIMEOUT_MS`（默认 55s，`opencode-runtime.provider.ts:151`），超时后拒绝。`resolveAutomaticPermissionReply` 在 `default` / `plan` 下返回 null，即必然触发等待。
>
> 所以「opencode 默认 `default` 会不会卡死」的答案是：**不会卡死，但每次需要审批的工具都会白等 55 秒然后被拒**。委托场景下这基本等于不可用。建议直接把 §5.4 表里 opencode 的 MCP 默认改成 `bypassPermissions`（或 `acceptEdits`），别留成待验证项。

> [!NOTE] §5.2 抽共享函数时不要「顺手修正」`stream_end` 不分通道的问题
> 现有 `getAssistantMessages`（`agent.routes.ts:668`）对 `stream_end` 不判断 channel：thinking 通道的 `stream_end` 也会把 text 的 pending flush 掉。这看起来像 bug，但它是 Agent API 当前的实际行为，`§7.1` 也要求「沿用 Agent API 现有测试口径，确保不回归」。
>
> 批注这点是为了防止实现者抽函数时顺手加上 `streamChannel === 'text'` 的判断——那会让 Agent API 的结果提取行为发生变化。要改就单独开一笔，带上回归验证。

> [!NOTE] §4.3 结果提取的两处稳健性问题
> 1. `fetchHistory(sessionId, { limit: 20, offset: 0 })`：一轮 tool-heavy 的 run 里，尾部 20 条很可能全是工具事件，找不到 assistant 文本。建议改成往回翻页直到命中（最多 3–5 页），或直接用 `sessionHistoryCache`。
> 2. 重启场景：§4.3 说「无进行中 run 且会话存在 → 以历史最后一条是否为 assistant 文本判定 `completed`」。provider 进程被 kill 时 transcript 可能未 flush，这时判 `completed` 会让父 agent 把半截输出当结论。建议重启后一律返回 `unknown` + hint，让调用方自己决定要不要重跑——这比猜错便宜。

> [!NOTE] 两处小问题
> 1. §7.2 第 5 条「消息带着未配置 token 的**邮件头**」应为「**请求头**」。
> 2. §4.2 说 `name` 缺省时「由首条消息生成后按 provider 规则截断」，实际 `createAppSession` 走的是 `buildCloudCliSessionName(initialMessage)`，不涉及 provider 规则。另外传了 `name` 时 `renameSessionById` 会写入 `name_source = 'manual_rename'`，AI 自动标题从此不再生效（`canWriteTitle` 对它返回 false）——这个行为是对的，但值得在工具描述里说清，避免调用方以为 `name` 只是「提示词」。另外 `projectPath` 缺省为 `process.cwd()` 时，建议对 `/`、`~` 这类目录直接拒绝，否则 harness 的 cwd 一旦不是项目目录，子会话就跑到 home 里去了。

### DSH · `4e444f02-2bfc-44f6-a632-b56b5afcf344`

> [!CAUTION] §2.1 / §5.4 provider 清单少了一家 `antigravity`，而它恰好是唯一会让「默认表」和「校验表」互相打架的 provider
> `AGENT_RUN_PROVIDERS`（`agent.routes.ts:11`）实际是 **12 项**，最后一项是 `'antigravity'`；`AGENT_PERMISSION_MODES`（`:32-39`）里也有 `antigravity: ['auto', 'default', 'acceptEdits', 'plan']`。文档 §2.1 写「11 个 provider」、§2.1 说「其余 6 家（dsh/workbuddy/pi/zcode/omp/openclaw）」、§5.4 的表也完全没提 antigravity，§7.2 第 2 条还写「返回 11 家 provider」。
>
> 这不是数字笔误，会直接炸实现：§4.2 要求 `permissionMode` 按 `AGENT_PERMISSION_MODES` 校验，而 §5.4 要求「不在表里的 provider 默认 `bypassPermissions`」。antigravity **在**校验表里，但它的允许列表 `['auto','default','acceptEdits','plan']` **不含 `bypassPermissions`**。于是 `agent_spawn({provider:'antigravity'})` 不传 `permissionMode` 时，实现者照 §5.4 兜底成 `bypassPermissions` → 被自己 §4.2 的校验拒掉；换成不校验又会让 antigravity 走 `resolveAntigravityAcpMode` 的 `default` 分支，而它的 `handleAcpPermissionRequest`（`antigravity-runtime.provider.ts:276`）在 unattended 下直接 `cancelled`——每次要审批的工具都被拒。
>
> 建议：§2.1/§4.1/§7.2 的数字和清单全部改成 12 家并补上 antigravity；§5.4 表补一行 `antigravity → auto`（`auto` 是它的 ACP 自动应答模式，`antigravity-runtime.provider.ts:265-271`），和 `traecli` 的处理保持对称。

> [!CAUTION] §5.4 表里 `dsh` / `openclaw` 的 `bypassPermissions` 是个假值，实际效果是「挂满一小时然后超时」
> 这两家的 runtime **完全不认 `bypassPermissions`**：
> - `dsh-runtime.provider.ts:780`：`permissionMode: options.permissionMode === 'auto' ? 'auto' : 'default'` —— 传 `bypassPermissions` 落到 `'default'`；
> - `openclaw-runtime.provider.ts:502`：同一行逻辑。
>
> 而它们的 `handleAcpPermissionRequest`（dsh `:182-207`、openclaw `:202-232`）只有 `auto` 一个自动应答分支，其余一律挂进 `pendingPermissions` 等 UI 回答，**既没有 `unattended` 判断，也没有自己的超时**。委托 run 全带 `unattended: true`（§4.2、§5.4），所以：子会话发起第一个需要审批的工具 → 请求被挂起 → 没人回答 → 一直挂到 ACP 的 `promptTimeoutMs`（`acp.client.ts:130` 默认 `3_600_000`，dsh 显式设为 3,600,000）→ 一小时后 `complete(exitCode:1)`。
>
> 后果正好是最坏的那种：`agent_wait` 每 30 秒返回一次 `running`，父 agent 一直等，用户以为在跑，一小时后拿到失败。§5.4 表里这行「`bypassPermissions`（Agent API 对它们只能 bypass）」的描述也是错的——Agent API 那边硬编码 `permissionMode: 'bypassPermissions'`（`agent.routes.ts:1275`、`:1331`）同样落进 `default`，所以这个坑是既有的，但方案不该把它当既定事实抄进默认表。
>
> 建议：§5.4 把 dsh/openclaw 的 MCP 默认改成 `auto`（这是它们唯一能自动应答的值），并在 §9 加一条 M0：验证 `auto` 下 dsh/openclaw 的 unattended 委托能正常结束。顺便把「Agent API 对它们只能 bypass」这句改成「Agent API 传的 bypassPermissions 在 runtime 侧被降级为 default」。

> [!CAUTION] §5.3 抄 `process.execPath` 作 MCP command，在**桌面打包版**里会拉起 Electron 而不是 node
> 方案 §5.3 第 2 条照抄 `browser-use.service.ts` 的 `getMcpCommand()`（`:145-159`）：`command: process.execPath, args: [<moduleDir>/agent-mcp.js]`。但桌面端是这么起的 server 的：`electron/localServer.js:107-127` 的 `getNodeRuntime()`——打包后 `process.execPath` 是 **Electron 二进制**，必须同时带 `ELECTRON_RUN_AS_NODE: '1'` 才当 node 用（`localServer.js:118` 就是这么做的）。
>
> 也就是说：`getMcpCommand()` 这套在打包版里给 harness 的 stdio command 是「Electron 可执行文件 + 一个 js 路径」，Electron 会把它当 app 入口尝试启动 → 桥起不来 → harness 侧表现为 MCP server 连接失败，工具列表为空。而这个坑在 browser-use 上**本来就存在**，方案把它描述成「已跑通的模板」（§0、§2.3）并据此估时。
>
> 建议：(a) `getCatalogDraft` 里补 `env: { ELECTRON_RUN_AS_NODE: '1', ... }`（Electron 打包时），或者复用 `localServer.js` 的 `getNodeRuntime()` 逻辑决定 command/env；(b) §9 V5 明确把「桌面打包版（`desktop:pack`）」列为必测环境，不能只在 dev 的 `node dist-server` 下验。这一条不补，M1 做完是「dev 能用、打包版全废」，验收清单里看不出问题。

> [!CAUTION] §5.3 的 `/api/agent-mcp` 会被全局 `validateApiKey` 拦掉——只要用户配了 `API_KEY`，桥的所有请求都是 401
> `server/index.ts:263` 有一行 `app.use('/api', validateApiKey)`，位置在 319 行挂载 `browser-use-mcp` **之前**。`validateApiKey`（`auth.middleware.ts:14-24`）的逻辑是「`process.env.API_KEY` 没配就放行，配了就要求 `x-api-key` 完全匹配」。
>
> 方案 §5.3 第 4 条说「HTTP 路由 token 鉴权与 browser-use 同款；与 Agent API 的 `api_keys` 完全独立，不经过用户登录态」——但这条路径上**还有一层与用户无关的全局 `API_KEY` 检查**。用户一旦设了 `API_KEY`（`validateApiKey` 存在的目的就是让公网部署能用），stdio 桥只带 `Authorization: Bearer <agent token>`，没有 `x-api-key` → 全部 401，`agent_spawn` 直接失败。
>
> §7.2 第 5 条只测「不带 token → 401」，测不出这个（它测的正是 401）。建议：把 agent-mcp 路由挂在 `app.use('/api', validateApiKey)` **之前**（和 `/api/auth` 同层），或者在该 router 里同时接受 `x-api-key`。同时 §7.2 加一条「配置了 `API_KEY` 的环境下全链路通过」。

> [!WARNING] §4.1 的 `runtimeAvailable` 用 `hasRuntime` 会恒为 `true`，字段没有信息量
> 方案 §4.1 示例里返回 `runtimeAvailable: true`，§2.2 末尾说「`providerRuntimeService.hasRuntime(provider)` 可用于校验可用性」。但 `hasRuntime`（`provider-runtime.service.ts:94-100`）只做一件事：`Boolean(dependencies.resolveProvider(providerName).runtime)`——只要 provider 在 registry 里注册过就返回 `true`，**CLI 有没有装它完全不知道**。
>
> 后果：父 agent 看到 12 家全 `runtimeAvailable: true`，spawn 一个没装 CLI 的 provider → 子会话起来立刻失败（或 dsh/openclaw 那种挂住）→ 又是一次「等两分钟拿不到结果」。
>
> 建议：`agent_list_providers` 改用 `providerRegistry.resolveProvider(id).auth.checkInstalled()`（`provider-cli.service.ts:412` 就是这么读安装状态的），返回 `{ installed, installedVersion }`；把 `hasRuntime` 只留作 spawn 的内部前置校验。§4.1 的响应示例一并改。

> [!WARNING] §4.2 / §9 V4 的「默认 model 与 Agent API 一致」可以提前结案：**不等价**
> §4.2 表里 `model` 缺省写「默认按 Agent API 规则取 `providerModelsService.getProviderModels(provider).DEFAULT`」，§9 V4 把它列为待实测。代码已经把答案写死了：
> - Agent API 是显式取目录默认值：`agent.routes.ts:1224` `model: model || providerModels?.DEFAULT`；
> - detached 路径没有这一层：`runDetachedChatTurn` → `dispatchRun` 只把 `clientOptions` 原样塞进 `runtimeOptions`（`chat-websocket.service.ts:307-318`），runtime 内部走 `context.resolveResumeModel(sessionId, options.model)`（claude `:1450`、codex `:678`），而 `resolveResumeModel`（`provider-models.service.ts:612-626`）的顺序是「**会话行记录的 model** → 请求里的 model → undefined」，最后 `mapCliOptionsToSDK` 兜 `CLAUDE_PREDEFINED_MODELS.DEFAULT`（claude `:402`）。
>
> 两个实际差异：(a) 自定义模型场景（`CUSTOM_MODELS_ONLY`，cursor 走的就是这条）下，MCP 子会话会退到硬编码 DEFAULT 而不是用户目录里的默认项；(b) 更隐蔽的是 `resolveResumeModel` **优先读会话行**——`agent_continue` 在同一个会话上改传 `model: 'haiku'` 时，`recordSessionSelection` 先写行、runtime 再读行，能生效；但如果这一轮 `recordSessionSelection` 抛错被吞掉（`chat-websocket.service.ts:326-330` 明确 catch 掉），改 model 会静默不生效。
>
> 建议：把 V4 从「待实测」改成「已知不等价」，并在 `agent-mcp.service` 里补上 Agent API 那层 `model || providerModels.DEFAULT` 解析（顺便 §5.4 的默认表也可以同一处解析）。§8 的估时要算进这一块。

> [!WARNING] §1.2 目标 2「子会话出现在侧边栏」缺一步：`createAppSession` 不广播
> `sessionsService.createAppSession`（`sessions.service.ts:679-706`）只写库，**不调 `broadcastSessionUpserted`**。对比同文件里所有会改变侧边栏的路径——`setSessionParent`（`:627`）、`forkSessionById`（`:783`）、`clearProviderSessionContext`（`:1079`）——都显式广播了。
>
> 子会话能出现在侧边栏，实际靠的是 `chatRunRegistry` 在 runtime 首次报出 provider-native id 时那次 `broadcastSessionUpserted(run.appSessionId, 'content')`（`chat-run-registry.service.ts:228`）。这条依赖链意味着：**provider 一直没报 native id（启动失败、CLI 没装、第一帧很晚）时，用户在侧边栏根本看不到这个子会话**，而 `agent_spawn` 已经回了 `status: "running"`。这与 §1.2 目标 2、§7.3 验收标准「子会话在 CloudCLI UI 中可见」直接冲突，而且是最难解释的一种：父 agent 说有会话，用户找不到。
>
> 建议：`agent-mcp.service.spawn` 在 `createAppSession` + `renameSessionById` 之后显式 `await broadcastSessionUpserted(sessionId, 'metadata')`（`websocket/index.ts:7` 已导出）。§7.2 加一条「spawn 后不打开任何标签页，侧边栏应立刻出现该会话」。

> [!WARNING] §5.3 的 catalog 同步只做 upsert，没有 browser-use 那套自愈
> §5.3 第 3 条只写「启动时调用 `upsertManagedEntry(draft)` 一次」。但 `upsertManagedEntry`（`mcp-catalog.service.ts:517-523`）**只更新 catalog 行，不投影到任何 harness**（这一点文档说对了）。问题在于投影是用户手动开关触发的，一旦某次升级/重装把 harness 配置文件重置、或投影写入失败，matrix 里开关显示「开」而 harness 里实际没有这条 server——用户看到「已启用」却拿不到工具。
>
> browser-use 那边是有自愈的：`ensureMcpDefinitionWhenReady`（`browser-use.service.ts:562-569`）+ 一次性 `reconcile` 迁移 + `unregisterAgentMcp`。方案 §5.3 一条都没提。
>
> 建议：至少补一个「启动时对已启用该条目的 harness 做一次 `resyncCatalogToProviders` 的幂等校验」，或者直接把 `ensureMcpDefinition` 的形态照搬。§7.2 加一条「手动删掉 harness 配置里的 `cloudcli-agent` 条目后重启，开关应自动修回」。

> [!TIP] §5.6 的「递归派生无法追踪」结论下得太早，`parent_session_id` 现成可用
> 方案说「不在服务端做深度追踪（harness 无法可靠传递调用深度）」。这句话的后半段是对的——stdio 桥确实拿不到父会话 id。但前半段的推论不成立：**不需要 harness 传深度**。
>
> `sessions` 表有 `parent_session_id`，`sessionsService.setSessionParent`（`sessions.service.ts:600-628`）已经在用它做「会话归档到父会话下」，`getRecentSessionsPage`（`sessions.db.ts:1291-1321`）也会带出 `parentTitle`。所以 `agent_spawn` 可以：
> 1. 由桥把「我自己是哪个会话」传下来——做不到；
> 2. 但可以退一步：`agent-mcp.service` 里维护「本进程内 spawn 出的 sessionId 集合」，当某次 `agent_spawn` 的目标 `projectPath` 已经在该集合的子树里时，把新会话的 `parent_session_id` 指向它，深度就等于沿 `parent_session_id` 上溯的长度。
>
> 这不完美（跨进程重启会丢），但比「完全不追踪」强，而且成本极低——`setSessionParent` 已有校验（同 project、父不能有父、子不能有子），直接复用即可。§5.6 现在把「递归失控」全部押在 `MAX_CONCURRENT=4` 上，但那个计数**随 run 结束就释放**，无限递归可以一直跑下去（每层只占 1 个并发位，深度 4 就饱和，但串行递归可以无限长）。建议至少加一个「每进程 spawn 总次数上限」或「同 projectPath 的派生深度上限」，作为 §5.6 的兜底。

> [!NOTE] §2.3 / §2.1 的几处行号偏差（不影响结论，实现时按符号找）
> - §2.1 说 `AGENT_PERMISSION_MODES` 在 `agent.routes.ts:29-59`，实际 `:32-39`；
> - §2.1 说 `getAssistantMessages()` 在 `agent.routes.ts:650`，实际 `:656`；
> - §2.3 说 `MANAGED_NAME_PREFIX` 的前缀规则在 `mcp-catalog.service.ts:86`，实际 `:93`；
> - §2.3 说 `browser-use.service.ts:577-599` 是 catalog 条目定义，实际 `getCatalogDraft` 在 `:577-591`、`syncCatalogEntry` 在 `:598-600`。
>
> 另外 §3 的 mermaid 用了 ` ```mermaid title=Agent-MCP调度链路 `，这个 info string 在 GitHub / Obsidian 的 mermaid 渲染器里不会被识别成标题（会被忽略），其他方案文档也没用这个写法。要么删掉 `title=`，要么用 mermaid 的 frontmatter 块。

> [!NOTE] §4.2 的 codex 默认 `acceptEdits` 需要说清它到底「放行」了什么
> 文档把 `acceptEdits` 描述成「workspace-write 沙箱；要完全放开显式传 `bypassPermissions`」，方向对，但漏了关键的一半：`mapPermissionModeToCodexOptions`（`codex-runtime.provider.ts:489-519`）里 `acceptEdits` 映射的是 `approvalPolicy: 'never'`，而 `bypassPermissions` 映射的是 `'on-request'` + `BYPASS_APPROVAL_ANSWERS`（`:535-540`）。
>
> `'never'` 的副作用在源码注释里写得很清楚（`:502-507`）：Codex 会把它理解成「别打扰客户端」，于是**自己 decline 掉所有 MCP elicitation**。对「只读评审」这个用例反而是好事（子会话不会卡在别人的 MCP 表单上），但如果子会话也需要调 MCP 工具（比如它也装了 `cloudcli-agent`），那些调用会被 Codex 静默拒绝，父 agent 只会看到子会话「没做那件事」。
>
> 建议：§6 工具描述第 3 条补一句——codex + `acceptEdits` 下子会话的 MCP 工具调用会被自动拒绝，需要 MCP 的委托请显式用 `bypassPermissions`。

> [!NOTE] §5.2 抽共享函数时，`ResponseCollector` 的 `messages` 是流式累积的，和 registry 的 `run.events` 不完全同构
> §5.2 说「把 `getAssistantMessages()` 的遍历规则抽成 `getAssistantMessagesFromEvents(events)`，Agent API 和 agent-mcp 两个消费者」。方向没问题，但要注意两边的输入差异：
> - Agent API 侧 `this.messages`（`agent.routes.ts:656` 所在类）是 `ResponseCollector` 自己 push 的全量消息，包含 route 自己发的 `{ type: 'status', ... }`（函数里 `typeof msg.kind !== 'string'` 就是为它兜的）；
> - registry 侧 `run.events`（`chat-run-registry.service.ts:63`）是 `NormalizedMessage[]`，全部有 `kind`，且**已被 `MAX_BUFFERED_EVENTS_PER_RUN = 5000` 截断过**（`:77`，超限时 `splice` 丢最早的）。
>
> 也就是说：一次 tool-heavy 的长 run 里，registry 的 `events` 可能把开头的 assistant 文本已经丢掉了。抽函数本身不受影响（它只取「最后一条」），但 §4.3 的「优先从 `run.events` 取」在主路径上就有静默丢内容的可能。建议 §4.3 把「取最后一条」改成「取最后一条 + 若 `events[0].seq > 1` 则视为缓冲被截断，直接回落 `fetchHistory`」——`hasReplayGap`（`:380-385`）已经有这个语义，可以直接复用。

### DSH · `4e444f02-2bfc-44f6-a632-b56b5afcf344` · 三点定向复核

> 范围限定：只复核 §4（`agent_continue` 的权限省略语义）、§4/§5 的 MCP 错误返回形态、§5.4/§9.2 V3 的「未验证 provider 是否先关闭」三个点，不重审整份方案。

> [!CAUTION] §4.4 「省略 `permissionMode`」的语义没定义，而按现码省略 = 把权限交给用户全局 settings
> `readSessionPermissionMode` 全仓只有一个消费者：`provider.routes.ts:1071` 的 GET（给前端 composer 回填）。detached 路径**从不读会话行**——`dispatchRun` 只把 `clientOptions` 摊进 `runtimeOptions`（`chat-websocket.service.ts:307-318`），runtime 只看 `options.permissionMode`。所以「省略该字段」= `undefined` → claude 侧 `requestedPermissionMode` 为空 → `sdkOptions.permissionMode` 不设 → **SDK 应用用户全局 `permissions.defaultMode`**（`claude-runtime.provider.ts:363-371` 注释明说），用户若设过 bypass，委托就是全权限。
>
> 这直接让 §5.4 的「保守默认表」只在文档里成立。**修法**：`agent-mcp.service` 必须在调用 `runDetachedChatTurn` 前把有效模式表的默认值**显式写进 `clientOptions.permissionMode`**，禁止把 `undefined` 透传给 runtime；§4.2 / §4.4 各加一句「省略时取有效模式表默认值，不透传空值」；§7.1 补一条单测断言 `clientOptions.permissionMode` 恒为非空。

> [!IMPORTANT] §4.4 会话行 `permission_mode` 不在 MCP 有效模式表时的三种选项：**采纳 A**，但理由要换
> 结论：**A（明确报错要求显式传允许的模式）**。B「沿用记录值」在现有代码下不是默认行为，而是额外注入动作，且解决不了问题；C 属静默换语义，最差。
>
> 理由：既然 detached 路径根本不读会话行（见上），「沿用」就得先主动 `readSessionPermissionMode(sessionId)` 再把一个已被判定非法的值塞回 `clientOptions`；而这个值照样会被 runtime 处理掉——claude 的 `plan` 在 unattended 下被改写成 `default`（`:363`），又落回用户全局 settings；`acceptEdits`/`plan` 在 traecli/antigravity 下直接 cancelled；dsh/openclaw 只认 `auto`，其余降级 `default` 并挂到 1 小时超时。也就是说 B 既不安全也不可预期。C 则让父 agent 看不到「权限被替换」，违反 §6 自定的协作约定。
>
> 建议错误体带结构：`{code:'PERMISSION_MODE_REQUIRED', sessionPermissionMode:'plan', sessionPermissionModeSource:'ui', allowed:[…]}`，父 agent 一次重试即可。MCP 自己 spawn 的会话行必然合法（写的是有效模式），不受影响；只有用户在 UI 里手改过的会话会撞到，这也正是该报错的场景。

> [!WARNING] §4 / §5.1 的 MCP 错误返回形态：执行类错误该用 `isError: true` + 结构化 text，**不要照抄 browser-use 的 `throw Error`**
> 结论：**执行类错误（参数非法、SESSION_BUSY、PROVIDER_NOT_INSTALLED、并发超限、权限模式不合法）用 `content[]` 文本里的结构化 JSON + `isError: true`；只有协议层（鉴权失败、未知工具、入参 JSON 不可解析）用 JSON-RPC error。** browser-use 模板把两者都做成 JSON-RPC error，是**不应该沿用**的部分。
>
> 三条理由：
> 1. **重试风险（最要命）**：SDK `client.callTool` 收到 JSON-RPC error 会抛 `McpError`（`@modelcontextprotocol/sdk/dist/esm/client/index.js:495`），客户端普遍按「server 故障」处理——可能标记 server 不健康甚至自动重试。而 `agent_spawn` **非幂等**，重试 = 多起一个会话。
> 2. **模型可读性**：`isError` 的 `content` 原样进上下文，模型能读到 `code` 自己判断可不可重试；JSON-RPC error 到模型手里通常只剩一句通用报错。
> 3. **规范豁免**：`CallToolResultSchema` 对 `isError` 结果跳过 `structuredContent` 校验（`client/index.js:500` 的 `&& !result.isError`），结构化错误体不会触发 schema 报错。
>
> 建议：content 里放 `{code, message, retryable, hint}`；`SESSION_BUSY` 标 `retryable: true` + hint「先 `agent_wait`」。§4 要显式写明「**不沿用** browser-use 的 throw 模板」，否则实现者照桥照抄就全走 JSON-RPC error，与本节要求相反。§7.1 加两条：结构化错误体字段断言；`SESSION_BUSY` 的 `retryable` 标志。

> [!WARNING] §5.4 / §9.2 V3：workbuddy / pi / zcode / omp **不必先关闭**，但要改默认值——对这四家，`bypassPermissions` 不是保守选项
> 结论：**不关闭**。四家都不会像 dsh/openclaw 那样「挂到超时」，风险性质是「降级为全自主」而非挂死，代价差一个数量级；而且其中两家的只读模式是全仓仅有的真只读选项，关掉等于砍掉最合适的评审 provider。
>
> | provider | 代码实际行为 | 更适合的 MCP 默认 |
> |---|---|---|
> | `pi` | `permissionMode==='readonly'` → `--tools read,grep,find,ls`；否则 `--no-approve`（`pi-runtime.provider.ts:108,113`） | **`readonly`** |
> | `omp` | 同上，`--auto-approve`（`omp-runtime.provider.ts:116,121`） | **`readonly`** |
> | `zcode` | `bypassPermissions→yolo`、`acceptEdits→guarded`（跑普通工具、拒危险命令）、`default→build` 全拒并 3 次熔断（`zcode-runtime.provider.ts:36-52`） | **`acceptEdits`** |
> | `workbuddy` | `default/acceptEdits/plan` 直接发 error + `complete(exitCode:1)`，不挂；`bypassPermissions`/`auto` 可用（`workbuddy-runtime.provider.ts:43,172-183`） | **`auto`**（进程内批准，保留护栏） |
>
> 补充：pi/omp 的 `readonly` 在 `src/shared/permissionModes.ts:22,24` 已有声明（前端有、Agent API 无），正好证明「MCP 有效模式表独立于 `AGENT_PERMISSION_MODES`」是对的。
>
> 建议：四家开放，按上表设默认，`bypassPermissions` 仅留显式请求；M0 用一条 e2e 替代逐家实测——**只读模式下让子会话写文件，必须失败**。§9.2 V3 改成「验证 4 家只读/守卫档位真的挡住写操作」而不是「验证是否可用」。

---

## 审阅意见处理结果（二审）

> 核实方式：逐条对照当前仓库源码（`agent.routes.ts`、各 `*-runtime.provider.ts`、`chat-websocket.service.ts`、`chat-run-registry.service.ts`、`sessions.service.ts`、`sessions.db.ts`、`provider-models.service.ts`、`mcp-catalog.service.ts`、`browser-use.service.ts`、`electron/localServer.js`、`server/index.ts`、`auth.middleware.ts` 等），均已复现或确认。

### Claude 批注

| # | 意见 | 核实结论 | 处理 | 落点 |
|---|---|---|---|---|
| C1 | §5.4 claude/traecli 的 `plan` 在 unattended 下不成立 | **属实**：`claude-runtime.provider.ts:363` 将 `plan` 改写成 `default`；detached 不传 `enforcePermissionMode`，`default` 回退用户 settings；`traecli-runtime.provider.ts:289-294` 在 unattended 下对 `default/plan` 直接 cancelled | **已采纳**：claude 默认改 `acceptEdits`、traecli 默认 `auto`；MCP 有效模式表排除 `plan`；§6 删除 `plan` 建议 | §5.4、§4.1、§4.2、§6 |
| C2 | §4.2 spawn 不 await 启动会把启动失败报成 running | **属实**：`runDetachedChatTurn` 的 `started:false` 只在返回值的 promise 里，且该 promise 到 run 结束才 resolve | **已采纳（调整实现方式）**：前置 `hasRuntime` + 已安装检查；发起后用短暂 race/yield 查 `started:false` 或 `chatRunRegistry.isProcessing`，失败当场报错并回滚计数 | §4.2、§5.5、§7.1 |
| C3 | §4.3 中止时 `exitCode === 0`，`ChatRun` 无 `aborted` 字段 | **属实**：`chat-websocket.service.ts:720-723`；`chat-run-registry.service.ts:26-61` | **已采纳**：先查 `complete` 事件 `aborted` → `cancelled`，再判 `exitCode !== 0` → `failed` | §4.3、§7.1、§7.2 |
| C4 | 桥 HTTP 超时 60s < `timeoutMs` 上限 120s | **属实**：`browser-use-mcp.ts:59` | **已采纳**：按请求动态 `timeoutMs + 15000`；V2 同时核实 harness 工具超时 | §4.3、§5.3、§7.1、§7.2、§9.2 V2 |
| C5 | `permissionMode` 被 `recordSessionSelection` 持久化到会话行 | **属实**：`chat-websocket.service.ts:326-330`、`provider-models.service.ts:499-501` | **已采纳方案 (a)**：spawn/continue 返回回显实际 `permissionMode`，工具描述与 §5.6 写明；不做启动后还原（避免与用户操作竞态） | §4.2、§4.4、§5.6、§6 |
| C6 | 不需要自造 `delegations: Map`，用 `onRunSettled` | **属实**：`chat-run-registry.service.ts:178-183` 已导出 | **已采纳**：改为 `onRunSettled` + `isProcessing`，`waiters` 仅存 resolver；spawn 的 promise 只做启动失败识别与兜底释放 | §5.5、§4.3 |
| C7 | `chatRunRegistry` 只认 app session id，wait 必须先解析 | **属实**：registry `runs` 按 appSessionId 索引；Agent API `:1076` 有解析写法 | **已采纳**：§4.3 行为第 1 步写死解析，之后只用 appId | §4.3、§4.4、§7.1 |
| C8 | opencode `default` 结论可提前给：不挂死但每个审批等 55s 后拒 | **属实**：`opencode-runtime.provider.ts:151`、`:252` 仅 bypass 全放行；runtime 不读 unattended | **已采纳**：opencode MCP 默认/唯一允许 `bypassPermissions`，不再列为 V3 | §5.4、§9.1 |
| C9 | 抽共享函数不要顺手修正 `stream_end` 不分 channel | **属实**：`:668` 现状行为 | **已采纳**：§5.2 与 §7.1 明确保留现状、不得顺手改 | §5.2、§7.1 |
| C10 | `fetchHistory` 尾 20 条找不到 assistant 文本；重启不应猜 completed | **属实**：tool-heavy 一轮事件多；重启时 transcript 可能未 flush | **已采纳**：翻页（每页 50，最多 5 页）；无 run 一律 `unknown` + hint | §4.3、§7.1、§7.2、§9.2 V6 |
| C11 | 「邮件头」应为「请求头」；`name` 缺省用 `buildCloudCliSessionName`；传 `name` 后 `manual_rename`；`projectPath` 拒绝 `/`、`~` | **属实**：`sessions.service.ts:679-706,1468`、`sessions.db.ts:1143-1155`、`session-title.service.ts:82` | **已采纳**：全部修订并写入工具描述 | §4.2、§6、§7.2 |

### DSH 批注

| # | 意见 | 核实结论 | 处理 | 落点 |
|---|---|---|---|---|
| D1 | provider 漏 `antigravity`，共 12 家，且其允许列表无 `bypassPermissions`，默认/校验表打架 | **属实**：`agent.routes.ts:11` 为 12 项；`:32-39` 含 `antigravity: ['auto','default','acceptEdits','plan']`；runtime `:265-276`、`:439-443` | **已采纳**：全文 11→12 并补清单；新增 MCP 有效模式表（antigravity 仅 `auto`，默认 `auto`），与 Agent API 校验表解耦，消除打架 | §0、§2.1、§4.1、§5.4、§7.2、§9.1 |
| D2 | dsh/openclaw 不认 `bypassPermissions`，会被降级为 `default` 并挂 1 小时 | **属实**：`dsh-runtime.provider.ts:780,182-207,620`；`openclaw-runtime.provider.ts:502,202-232`；`acp.client.ts:130` 3,600,000ms | **已采纳**：默认与唯一允许均为 `auto`；修正「Agent API 只能 bypass」措辞为「runtime 侧被降级为 default」；M0 验证 auto 能正常结束 | §5.4、§7.2、§9.1 |
| D3 | `process.execPath` 在打包版是 Electron，stdio command 需 `ELECTRON_RUN_AS_NODE` | **属实**：`electron/localServer.js:107-127,118` 给 server 子进程带该 env；`browser-use.service.ts:145-159` 的 `getMcpCommand` 没带（既有隐患） | **已采纳**：draft 的 stdio env 在 Electron 环境补 `ELECTRON_RUN_AS_NODE: '1'`；`desktop:pack` 列为必测；browser-use 既有隐患不在本期顺手改，已在文中标注 | §2.3、§5.3、§7.2、§9.2 V5 |
| D4 | `/api/agent-mcp` 会被全局 `validateApiKey` 拦掉（设置了 `API_KEY` 时 401） | **属实**：`server/index.ts:263` 在 317 行之前；`auth.middleware.ts:14-24` | **已采纳**：路由挂在第 263 行之前；加「设置 `API_KEY` 全链路通过」验收 | §2.3、§5.1、§5.3、§7.2、§9.2 V7 |
| D5 | `runtimeAvailable` 用 `hasRuntime` 恒为 true，无信息量 | **属实**：`provider-runtime.service.ts:94-100`；安装状态在 `auth.checkInstalled()`（`CliVersionProbe: { installed, exitCode, version }`） | **已采纳**：`agent_list_providers` 改返回 `installed`/`version`；`hasRuntime` 仅作 spawn 内部前置校验 | §2.2、§4.1、§4.2 |
| D6 | 默认 model detached 与 Agent API 不等价（V4 可结案） | **属实**：`resolveResumeModel`（`provider-models.service.ts:612-626`）会话行优先；Agent API `:1224` 显式 `model \|\| DEFAULT` | **已采纳**：V4 移入「已结案」；service 显式补 `model \|\| providerModels.DEFAULT` | §2.2、§4.2、§4.4、§9.1 |
| D7 | `createAppSession` 不广播，侧边栏立即可见缺一步 | **属实**：`sessions.service.ts:679-706` 无广播；`broadcastSessionUpserted`（`session-upsert-broadcast.service.ts:113`）由 `websocket/index.ts:7` 导出 | **已采纳**：spawn 建会话/改名后 `await broadcastSessionUpserted(appId, 'metadata')`；加验收「spawn 后不打开标签页侧边栏立刻出现」 | §4.2、§5.1、§7.1、§7.2 |
| D8 | catalog 只 upsert 不投影，缺 browser-use 那套自愈 | **属实**：`mcp-catalog.service.ts:517` 只写 catalog；`:597 resyncCatalogToProviders()` 可幂等投影（仅访问有启用条目的 harness） | **已采纳**：启动 `syncAgentMcpCatalogEntry` = upsert + `resyncCatalogToProviders()`；加验收「手动删 harness 配置条目后重启自动修回」 | §5.1、§5.3、§7.1、§7.2 |
| D9 | `parent_session_id` 现成可追踪递归深度 | **部分属实，结论不采纳**：`setSessionParent`（`sessions.service.ts:600-628`）校验「同项目、父不能有父、子不能有子」，**无法表达多层树**；stdio 桥也拿不到调用方会话 id。但「MAX_CONCURRENT 随结束释放、串行递归可无限长」的担忧属实 | **部分采纳**：不采用 `parent_session_id` 深度追踪；新增「每进程 spawn 总次数上限」`CLOUDCLI_AGENT_MCP_MAX_SPAWN_TOTAL`（默认 100）作为兜底，并写明 `parent_session_id` 不可用原因 | §1.3、§5.5、§5.6、§10 Q5 |
| D10 | 行号偏差（`:32-39`、`:656`、`:93`、`:577-591/:598-600`）；mermaid `title=` 渲染器不识别 | **属实** | **已采纳行号**；**mermaid 部分采纳**：工作台全局规则要求 `.md` 代码块必须带 `title=`，故 fence 保留 `title=`，同时在 mermaid 图内加 YAML frontmatter `title:` 让渲染器显示 | §2.1、§2.3、§3 |
| D11 | codex `acceptEdits` 下 `approvalPolicy: 'never'` 自动 decline MCP elicitation | **属实**：`codex-runtime.provider.ts:485-545`、`:502-507` | **已采纳**：§5.4 codex 行与 §6 第 4 条补充说明；需要 MCP 的委托显式 `bypassPermissions` | §5.4、§6 |
| D12 | `ResponseCollector.messages` 与 `run.events` 不同构；`run.events` 有 5000 条截断，应用 `hasReplayGap` 判断并回落 | **属实**：`agent.routes.ts:656` 容忍非 kind 消息；`chat-run-registry.service.ts:63,77,161,380-385` | **已采纳**：`hasReplayGap(appId, 0)`（`events[0].seq > 1`）为 true 时回落 `fetchHistory`；抽函数保持容错且不改 `stream_end` 行为 | §4.3、§5.2、§7.1 |

---

### Claude · `0bb5f0fa-bb94-4a47-aad1-62598a36130d` · 三点定向复核

> 范围限定：只复核三个点——`agent_continue` 省略 `permissionMode` 且会话行记录值不在 MCP 有效模式表内时的处置、MCP 执行类错误的返回形态、未验证的 workbuddy/pi/zcode/omp 是否先关闭。不重审整份方案。

> [!IMPORTANT] 点 1：采纳 A（明确报错，要求显式传允许的模式）
> **结论：A。** 报错体需带 `recordedMode`、`allowedModes`、`provider`（及 `recordedModeSource`），让父 agent 能直接换模式重试。
>
> 理由：B「沿用记录值」在现码下不是默认行为，而是额外注入动作——detached 路径从不读会话行，`dispatchRun` 只透传 `clientOptions`；且被判定非法的值（如 UI 设的 `plan`）到 runtime 侧照样会被改写（claude `plan→default`、traecli/antigravity 非自动模式 cancelled、dsh/openclaw 只认 `auto`、opencode 非 bypass 等 55s），等于双重静默改权限。C 回退 provider 默认最差，调用方看不到权限被替换，违反 §6 协作约定。
>
> 唯一要防的是「该会话不可继续」的死局：错误消息里写明「请显式传 `<allowedModes>` 之一」即可，父 agent 一次重试就能继续。

> [!TIP] 点 1 附加风险：显式传入的 `permissionMode` 仍会被回写到会话行
> `recordSessionSelection` 会在每轮写入 `sessions.permission_mode`（省略字段时不清旧值），所以 MCP 显式传的模式会被 UI 侧后续续聊继承。A 本身不静默，但这个副作用要让人看见：建议 `agent_spawn` / `agent_continue` 返回体**回显实际生效的 `permissionMode`**，并在 §6 工具描述中写明「该模式会记录在子会话上，用户在 UI 打开该会话将沿用它」。

> [!IMPORTANT] 点 2：采纳 `isError: true` + 结构化 JSON，不要照抄 browser-use 的 `throw`
> **结论：** 执行类错误（参数非法、`SESSION_BUSY`、`PROVIDER_NOT_INSTALLED`、并发超限、权限模式不允许）用 MCP `result` 的 `isError: true` + `content` 里结构化 `{code, message, retryable, hint}`；仅协议层错误（未知方法、未知工具名、请求格式不可解析、token 鉴权失败）用 JSON-RPC error。
>
> 理由：MCP 规范把工具执行失败定义为 `result` + `isError`；Claude Code / Codex 把 `isError` 结果当 `tool_result.is_error` 交给模型，模型能读到 `code` 自行判断重试（如 `SESSION_BUSY` 标 `retryable: true`、hint 先 `agent_wait`）。JSON-RPC error 会被客户端当服务端/传输故障，`agent_spawn` **非幂等**，部分客户端自动重试等于多起一个会话。另：`CallToolResultSchema` 对 `isError` 结果跳过 `structuredContent` 校验。
>
> 实现上 stdio 桥需改掉现有 `throw` 模板：routes 用 `{ success: false, error: { code, message, ... } }`，桥映射成 `isError: true` 的文本结果；不要照抄 browser-use-mcp.ts 的 `throw new Error(...)`（`browser-use-mcp.ts:66-75`）。§4 与 §7.1 应显式写明，否则实现者按模板照抄会全走 JSON-RPC error。

> [!WARNING] 点 3：采纳「v1 先关闭」，但别用 `permissionModes: []` 列出
> **结论：** 先不开放 workbuddy / pi / zcode / omp 的 spawn。`agent_list_providers` 的 `providers` 数组只返回已验证的 provider；这四家另设 `unverified: [{ id, reason: '权限行为待 M0 实测' }]` 仅作信息，**不要**放进 `providers` 带空数组——空 `permissionModes` 会被模型读成「无限制」或直接尝试调用，制造无效调用。
>
> 评估是否过于保守：不算。已验证的 claude / codex / cursor / opencode / traecli 已覆盖跨 harness 主场景；未验证的 4 家在 unattended 下的真实权限行为未知（尤其 workbuddy/pi 等），在「unattended + 无深度上限 + 无轮次上限」的组合下开放未知默认值，成本与权限失控风险远大于暂时少四家。`spawn` 对未验证 provider 直接拒绝并回结构化错误码（`PROVIDER_UNVERIFIED`），M0 实测后再逐个放行。
>
> 与 DSH 批注对点 3 的「不关闭、改默认值」建议并存——分歧点在是否信任「由代码读出的默认值」；本文采纳先关闭的保守方案，建议牵头 harness 按 M0 实测结果决定。

> [!WARNING] 与 DSH 批注的重叠说明
> DSH 的「三点定向复核」（上文）在点 1（采纳 A）、点 2（`isError` + 结构化）与本文一致；点 3 结论不同：DSH 主张开放并给出四家推荐默认（pi/omp `readonly`、zcode `acceptEdits`、workbuddy `auto`），本文主张先关闭。两方依据均来自代码，但「未验证行为」的判据不同：本文按题设「workbuddy/pi/zcode/omp 在 unattended 下的真实权限行为未验证」取保守，请牵头 harness 裁定。

---

## 定向复核处理结果（三审）

> 核实方式：对照 `pi-runtime.provider.ts`、`omp-runtime.provider.ts`、`zcode-runtime.provider.ts`、`workbuddy-runtime.provider.ts`、`src/shared/permissionModes.ts`、`chat-websocket.service.ts` 与 `provider-models.service.ts` 逐条复核；两方定向复核结论如下。

| # | 复核点 | 核实结论 | 最终处理 | 落点 |
|---|---|---|---|---|
| T1 | `agent_continue` 省略 `permissionMode` 且会话行记录模式非法 | **两位均采纳 A**；核实确认 detached 路径**绝不读会话行**（`dispatchRun` 只透传 `clientOptions`，runtime 只看 `options.permissionMode`），省略即 `undefined` → claude 会落到用户全局 `permissions.defaultMode`。我之前提出的「省略时沿用会话行」只在 service 主动读行并显式注入时才成立 | **定稿**：① 调用 runtime 前 `clientOptions.permissionMode` 必须显式非空；② continue 省略时读会话行：合法→注入；有记录但非法→返回 `PERMISSION_MODE_REQUIRED`（带 `provider`/`recordedMode`/`recordedModeSource`/`allowedModes`）；无记录→用 MCP 默认；③ spawn 省略直接用默认并写入。错误 hint 提示按 `allowedModes` 重试 | §4.2、§4.4、§5.4 硬规则、§6、§7.1 |
| T2 | MCP 执行类错误形态 | **两位均采纳 `isError: true` + 结构化 JSON**；JSON-RPC error 会被 SDK 当传输/服务故障，`agent_spawn` 非幂等有自动重试风险；`isError` 结果原样进模型上下文 | **定稿**：执行类错误用 `isError: true` + `{code,message,retryable,hint}`；协议层（鉴权失败、未知方法/工具、JSON 解析失败）才用 JSON-RPC error；不沿用 browser-use 的 `throw` 模板；最小错误码集与 `SESSION_BUSY.retryable=true` 写入 §4 | §4 开头、§4.2、§4.4、§5.1、§6、§7.1、§7.2 |
| T3 | `workbuddy/pi/zcode/omp` 是否 v1 关闭 | **DSH 的代码事实属实**：`pi/omp` `readonly` 才走只读工具白名单（`pi-runtime.provider.ts:108-113`、`omp-runtime.provider.ts:116-121`）；`zcode` `acceptEdits→guarded`、`bypassPermissions→yolo`、`default→build` headless 拒（`zcode-runtime.provider.ts:36-52`）；`workbuddy` 仅 `auto`/`bypassPermissions` 可用，其余直接失败退出（`workbuddy-runtime.provider.ts:43,172-183`）；`src/shared/permissionModes.ts:22,24` 也声明了 pi/omp 的 `readonly`。Claude 的「空 `permissionModes` 会被模型误读」与保守理由成立，但直接关闭会砍掉仅有的两个真只读 provider | **裁定（折中采纳双方）**：**不关闭，按 DSH 表开放并设保守默认**（pi/omp=`readonly`、zcode=`acceptEdits`、workbuddy=`auto`），`bypassPermissions` 仅显式请求；同时把 **M0 V3 e2e 设为放行门槛**——真实子会话里只读/守卫档位写文件必须失败、workbuddy `auto` 能正常结束，不通过则该 provider 从 MCP 开放名单移除（不退回 bypass）。这样既保留真只读能力，又保证未经真机验证的 provider 不会进入 M1 交付 | §5.4 四行、§6 第 3 条、§7.2 第 12–13 条、§9.1、§9.2 V3 |
| T4 | 其余细节（实现层） | 复核确认 `dispatchRun` 在第一个 `await` 前同步 `chatRunRegistry.startRun`，无需 300ms 经验等待 | **定稿**：① 启动确认改 `setImmediate` 后直接查 registry + promise 终态；从未起跑时 force delete 新会话 + `broadcastSessionRemoved` + 释放计数，已起跑后失败保留会话；② `timeoutMs=0` 只检查一次；兜底轮询 1s；③ `checkInstalled` list 30s TTL 缓存、spawn 新鲜探测；④ continue 省略 model 用会话行记录/默认并显式传；⑤ browser-use Electron 既有隐患单独 commit 修 | §4.2、§4.3、§4.4、§7.1、§8 |

> **对三审前的自我修正**：此前建议「continue 省略 `permissionMode` 沿用会话行」时，未核实 detached 路径不读会话行；定向复核指出后已改为「service 主动解析 + 显式注入 + 非法报错」，特此记录。

---

## 实现与验证记录（2026-12-19）

### M0 实测结论（V1–V3 部分）

- **V1 通过**：Claude/Codex 启动 stdio MCP bridge 时 `process.cwd()` 等于当前项目目录，`agent_spawn` 可缺省使用 bridge cwd 作为 `projectPath`。
- **V2 通过**：Claude/Codex 单次 MCP 工具调用 70s/125s 均成功；`agent_wait` 上限 120s + bridge 动态 HTTP 超时 15s 余量（135s）可用。
- **权限行为**：Codex 在 `never` 审批策略下拒绝 MCP 工具（确认需按 §5.4 处理）；`pi --tools read,grep,find,ls` 无法创建文件（`readonly` 只读有效）。
- **V3 未全部完成**：本机 `omp`、`zcode` 未安装，无法做只读/守卫档位写操作拦截实测；`workbuddy` 现已探测为 installed（2.137.1），但其 `auto` 需审批任务 e2e 尚未执行。按三审 T3 放行门槛，这三家在 M2 补测前视为待验证项（不因代码默认值宣称通过）。

### M1 实现与检查

- 新增 `server/modules/agent-mcp/`：`agent-mcp.service.ts`、`agent-mcp.routes.ts`、`agent-mcp.module.ts`、`agent-mcp.ts`、`index.ts` 及三组 tests。
- 共享引用抽取：`getAssistantMessagesFromEvents` 从 `ResponseCollector` 抽出并保持现状语义（含 `stream_end` 不判 channel）；`AGENT_RUN_PROVIDERS` 从 Agent routes barrel 导出；Agent API 行为不变。
- CLI 新增 `agent-mcp` 子命令（`cli.service.ts` / `cli.module.ts`）；`server/index.ts` 在 `validateApiKey` 前挂载 `/api/agent-mcp`，启动时 `syncAgentMcpCatalogEntry()` upsert + resync；catalog 条目名 `cloudcli-agent`，默认全部 harness 关闭。
- 已完成检查：
  - `CLLOUDCLI_MASTER_KEY=... npx tsx ... --test "server/modules/agent-mcp/tests/*.test.ts"`：**23/23 pass**。
  - agent + cli + browser-use 既有测试：**55/55 pass**。
  - `npm run typecheck` 通过；`npm run lint` 仅既有 warning（无新增 error）；`npm run build:server` 通过。
- 隔离实例 smoke（复制 `~/.cloudcli/auth.db`，临时端口 3199，未触碰线上 DB）：
  - `/health` 正常；`/api/auth/status` 返回 `{"needsSetup":false,"isAuthenticated":false}`；无/错 token 返回 401；未知工具 404。
  - `agent_list_providers` 返回 12 家、安装状态与有效权限模式/默认模式；`PROJECT_NOT_FOUND`、`SESSION_NOT_FOUND`、`PROVIDER_NOT_FOUND` 均为结构化错误。
  - 启动后 `mcp_servers` 出现 `cloudcli-agent` 条目，12 个 `enabled_*` 均为 0；catalog 行存在。
  - stdio bridge 直接运行 `initialize` / `tools/list` / `tools/call` 正常；`node dist-server/server/modules/cli/cli.js agent-mcp` 同链路正常。
  - 真实 Claude e2e（隔离实例）：`agent_spawn`（默认 `acceptEdits`）→ `agent_wait` 得到 `AGENT_MCP_SMOKE_OK` → `agent_continue` → `agent_wait` 得到 `AGENT_MCP_CONTINUE_OK`，全部 through HTTP tools。
  - 真实 Codex e2e（隔离实例）：`agent_spawn` → `agent_wait` 得到 `CODEX_MCP_SMOKE_OK`。
- 线上重启与 MCP Matrix 配置后的真实 harness 工具调用（M2 部分）：
  - 线上 daemon 重启后新进程 PID 81312；`claude`/`codex`（及 `dsh`）在 `mcp_servers` 的 `enabled_*` 为 1。
  - 真实 MCP 工具 `agent_list_providers` 返回 12 家及安装状态/权限表。
  - 当前会话调用 `agent_spawn`（省略 `projectPath`）→ 默认注入 bridge cwd `/Users/selier/Library/Mobile Documents/iCloud~md~obsidian/Documents/我的工作台`，子会话 `5f95523b-5e3a-413c-a1af-7da383f96cdd`（Claude）`custom_name=M2 Claude child`、`name_source=manual_rename`、`permission_mode=acceptEdits`；`agent_wait` 得 `M2_MCP_PARENT_OK`，`agent_continue` 后 `agent_wait` 得 `M2_MCP_CONTINUE_OK`。
  - Codex 子会话 `9d85ccf4-5ac8-40ab-8634-31d54d9c3833` spawn→wait 得 `M2_CODEX_CHILD_OK`；`permission_mode=acceptEdits`、`model=auto/deepseek-v4.1-flash`。
  - 用子会话的 provider-native id 调 `agent_wait` 成功解析回 app session id 并返回结果。
  - 未知 session 返回 `SESSION_NOT_FOUND` 结构化执行错误；`permissionMode: plan` 返回 `PERMISSION_MODE_NOT_ALLOWED`（带 `allowedModes`/`defaultPermissionMode`），harness 收到的是 `isError` 结构化结果。
- 尚未执行：Abort→`cancelled`、`SESSION_BUSY` 真机态、`API_KEY` 环境、并发/总量上限、删除 harness 配置条目后重启自愈、desktop:pack、V5–V7 以及 V3 剩余 `omp`/`zcode`/`workbuddy` 实测。线上留下两个验证用子会话（M2 Claude child、M2 Codex child）；当前代码未提交，等待验收/提交安排。

### 自动父会话归属实现（2026-12-19）

按「自动注入优先、手动参数兜底」落地，不把父会话 id 写入全局 MCP catalog 配置：

- 共享层 `server/shared/agent-mcp.ts`（经 `server/shared/index.ts` barrel 导出，并已登记到 `.oxlintrc.json` 的 `backend-shared-utils` 清单，否则 boundaries/no-unknown 报 error）：统一 `AGENT_MCP_SERVER_NAME = 'cloudcli-agent'`、父会话环境变量 `CLOUDCLI_AGENT_MCP_PARENT_SESSION_ID`、请求头 `x-agent-mcp-parent-session-id`，以及只克隆受管 server 配置的 `withAgentMcpParentSessionId()`。
- Claude runtime：每次 run 读取 MCP 配置后，仅在内存中给 `mcpServers['cloudcli-agent'].env` 追加当前 app session id（保留既有 token/url 与该配置对象其他字段，不改 `~/.claude.json`）。
- Codex runtime：`codex app-server` 的进程环境不会传给 MCP 子进程；改为只在本次 run 的 app-server 启动参数中追加 `-c mcp_servers.cloudcli-agent.env.CLOUDCLI_AGENT_MCP_PARENT_SESSION_ID="<app session id>"`，不污染 profile 配置，也不重复写入 `thread/start` 的 `config`。
- stdio bridge：仅在 `agent_spawn` 请求中把该环境变量 trim 后作为请求头发给 `/api/agent-mcp`；其他工具不发送。
- route / service：route 读取请求头并作为 `spawn(input, { parentSessionId })` 的可信上下文传入；service 创建并广播子会话后尝试调用 `sessionsService.setSessionParent()`。
  - 同项目且满足一层约束：写入 `sessions.parent_session_id`，返回结果回显 `parentSessionId`。
  - 跨项目、父会话已是子会话、父会话已有子级、自身/不存在等失败：记录 warning，不阻断 spawn，子会话保持顶层，结果 `parentSessionId: null`。
  - 由于一层约束，被委托的子会话再 spawn 孙会话时自动归属会软失败并保持顶层，不会形成多层树。
- 覆盖范围：当前仅 Claude / Codex 运行时支持按 run 注入 MCP env/override；其他 provider 的 MCP 配置由静态配置文件投影，暂不自动归属（仍可通过调用方直接带请求头测试或后续扩展）。

检查结果：

- Agent MCP + Codex app-server 测试：**40/40 pass**（新增 shared helper、route header、bridge header、service 归属成功/失败/空值、Codex runtime override 参数测试）。
- Providers 测试：**1592 pass / 0 fail / 3 skipped**（共 1595）。
- `npm run typecheck`、`npm run build:server`、定向 `oxlint` 均通过。
- 线上重启验收（服务新 PID 92422，端口 3011，`/health` 正常），当前会话 `0bb5f0fa-bb94-4a47-aad1-62598a36130d` 实测：
  - Claude 子会话 `0d223a55-d265-4028-970a-38df20b9af54`：`agent_spawn` 返回 `parentSessionId = 0bb5f0fa-...`，`agent_wait` 得 `AUTO_PARENT_CLAUDE_OK`；DB `sessions.parent_session_id` 已持久化为当前父会话。
  - Codex 子会话 `de6548af-3bf3-4717-9eea-472b38e42371`：`agent_spawn` 返回 `parentSessionId = 0bb5f0fa-...`，`agent_wait` 得 `AUTO_PARENT_CODEX_OK`；DB `parent_session_id` 同样写入，验证 `-c mcp_servers.cloudcli-agent.env...` 真实生效。
  - 跨项目软失败：`projectPath=/Users/selier/Projects/open_projects/cloudcli` 的子会话 `2780ab35-8d80-493f-bcbb-5aecbd6b793f` 仍成功 spawn 并完成（`AUTO_PARENT_FALLBACK_OK`），结果 `parentSessionId: null`，DB 保持顶层；服务日志记录 warning「A can only be filed under a session of the same project」。

### 内置编排引导与子会话 preamble（2026-12-19）

按 Orca 的「何时派工」机制，在不需要安装外部 skill 的前提下补了内置规则和子会话约束：

- 共享层 `server/shared/agent-mcp.ts` 新增 `AGENT_MCP_ORCHESTRATION_INSTRUCTIONS`（说明触发条件、工具顺序、不得在子会话中递归派工）与 `AGENT_MCP_DELEGATED_CHILD_PREAMBLE`、`withAgentMcpDelegatedChildPrompt()`，经 `server/shared/index.ts` 导出。
- MCP 初始化：stdio bridge 的 `initialize` 结果带 `instructions`，支持 MCP instructions 的客户端会自动看到编排规则（Claude 已在会话上下文的 `MCP Server Instructions` 中验证可见）。
- Claude runtime：不额外改 `systemPrompt`；Claude 客户端已消费 MCP instructions，重复注入会重复同一段规则。
- Codex runtime：仅在新建 thread 的 `thread/start` 中加 `developerInstructions: AGENT_MCP_ORCHESTRATION_INSTRUCTIONS` 作为兜底；`thread/resume` 不重发（按 Orca 实测结论，Codex 会沿用旧 thread 的 instructions）。
- 子会话：`agent_spawn` 创建 app session / 标题仍使用调用方原文 `message`，但传给 `runDetachedTurn` 的首轮内容改为 `withAgentMcpDelegatedChildPrompt(message)`，告知子会话它是被委派的子任务、不要无必要再调 `agent_spawn`/`agent_continue`/`agent_wait`，并在结束时给出简洁最终结果；`agent_continue` 的后续消息不加 preamble。该 preamble 随消息下发，不依赖 harness 是否支持 MCP instructions。
- 未单独做 skill 安装与 Bot 常驻层：当前 CloudCLI 没有 Orca 那种 bot 子系统，内置 instructions 已覆盖 Claude/Codex 会话；非 Claude/Codex 的 provider 暂未注入。

检查结果：

- 新增/调整测试后，定向测试通过（shared、bridge、service、Codex runtime；Claude 选项映射不再断言重复注入）。
- `npm run typecheck` 通过；`npm run lint` 无 error（仅既有 warning）；定向修改后复跑 `npm run build` 通过。
- 当前改动尚未提交。

### Harness MCP instructions 实测与重启验证（2026-12-19）

真机探测方式：所有已安装 provider 的 `cloudcli-agent` MCP 均已启用，分别 `agent_spawn` 子会话询问其上下文是否包含 MCP server instructions：

| Provider | 结论 | 说明 |
|---|---|---|
| Claude | 支持 | 当前会话 `MCP Server Instructions` 中直接可见完整正文；不额外注入 systemPrompt |
| OpenCode | 支持 | 子会话能引述标题 `CloudCLI Agent MCP orchestration` |
| DSH | 支持 | 会话系统提示的 `### MCP server: cloudcli-agent` 下含完整正文（模型首轮因问法误答，transcript 已核实） |
| Codex | 仅标题 | 只把 `## CloudCLI Agent MCP orchestration` 作为 deferred tool namespace 标题展示，未带正文；`thread/start` 的 `developerInstructions` 兜底保留 |
| pi | 无正文 | 仅有 `mcp__cloudcli_agent (codemode)` 与工具清单；显式指定工具时可通过 codemode 调用 `agent_list_providers`（实测成功返回 12 家） |
| workbuddy | 无正文 | 仅有 MCP 工具列表；探测中出现一次 401 Unauthorized |
| traecli | 未验证 | 被 TRAE CLI 的 Pro 限制拦截（code 1005），`auto`/`bypassPermissions` 均失败 |
| cursor / zcode / omp / openclaw / antigravity | 未验证 | 本机未安装 |

重启后验证（服务进程 16095，11:23 启动）：

- Codex 新建子会话（`81171265-d4dd-4fd2-ad24-52dfe20055c9`）的 rollout 中，developer message 已包含完整的 `AGENT_MCP_ORCHESTRATION_INSTRUCTIONS` 正文（含 `agent_list_providers` 条目）；子会话确认收到 delegated marker。
- Claude 子会话（`31033dbc-480a-4ed9-b848-1fd3c342e1c5`）首轮 user message 的 transcript 记录以 `[CloudCLI delegated task]` 开头；`agent_wait` 返回 `CHILD_ONE_OK`，随后 `agent_continue` + `agent_wait` 返回 `CHILD_TWO_OK`。
- 当前仍待处理：pi/workbuddy 作为父会话时无自动触发规则（可在 `mcp.json` 加 `description` 或 runtime 注入兜底）；Codex 旧 thread resume 不重发；未安装/Pro 受限 provider 未验证。探测用 `probe-*` / `verify-*` 及 M0/M2 临时会话已清理。
