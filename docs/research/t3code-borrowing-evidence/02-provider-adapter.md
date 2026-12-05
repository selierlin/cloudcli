# 调研证据 02：T3 Code 的 Provider / Agent 适配层

- 调研日期：2026-12-05
- 调研对象：T3 Code（`/Users/selier/Projects/open_projects/t3code`，commit `b992c196`，2026-12-05）
- 目标项目：CloudCLI v1.37.11（`/Users/selier/Projects/open_projects/cloudcli`）
- 只读调研。所有结论均带 `文件:行号`，两侧都有。
- 范围：`packages/provider-*`、`packages/effect-acp`、`packages/effect-codex-app-server`、`apps/server/src/orchestration-v2`、以及 CloudCLI 的 `server/modules/providers`、`server/shared/types.ts`、`docs/architecture/02-realtime-stream.md`。

---

## 0. 先回答重点问题

> CloudCLI 的 17 种扁平 `MessageKind` + 客户端推断生命周期，T3 Code 是否有更好的服务端统一事件层？是否值得迁移，迁移边界在哪？

**有，且方向明确；但不建议整层迁移，建议只迁「item 快照 + 服务端身份/序号/状态」这一薄层。**

- T3 Code 的事件不是「更长的 kind 枚举」，而是**换了一个维度**：服务端持有 `TurnItem` 对象，每条事件是**同一 item 的完整快照增量更新**（同一 `id`、服务端分配的 `ordinal`、显式 `status`、`parentItemId`、`nodeId`）。客户端不做配对，只做渲染。证据：`packages/contracts/src/orchestrationV2.ts:1865-1892`、`:2015-2257`；发射侧 `packages/provider-acp/src/server/adapter.ts:3980-4100`。
- CloudCLI 是「provider 方言 → 扁平行（`NormalizedMessage`）→ 客户端二次推断（配对/折叠/归属）」。证据：`server/shared/types.ts:564-650`、`src/modules/chat/hooks/useChatMessages.ts:237-360`、`docs/architecture/02-realtime-stream.md:132-135`。
- **迁移边界**：不要一次引入 27 种 item 类型和 12 组能力。先做「6 类 item + 服务端 ordinal/status/parent」的兼容追加（新增 `item_updated` 帧或给 `NormalizedMessage` 加可选 `item` 字段），保留现有 `kind` 供旧客户端；VDOM 与分页/懒加载不变量不动。这样能以中低成本拿到 80% 收益：tool 配对、乱序、子 agent 折叠不再靠客户端猜。

**是否值得迁移**：值得，但优先级低于「能力驱动的服务端派发决策」和「未知帧可观测」。后两项是 P0 且改动小；item 快照是 P1。

---

## A. T3 Code 现状

### A1. 分层：三件事被拆开了

| 层 | 包/目录 | 职责 |
|---|---|---|
| 协议运行时 | `effect-acp`、`effect-codex-app-server` | 把 ACP NDJSON-JSONRPC、Codex app-server 各自包成**类型化 RPC + 有序通知流**，处理分帧、背压、未知方法、进程死亡 |
| Provider 适配 | `provider-core`、`provider-acp`、`provider-cursor/fx/kiro/muse/opencode/pi`、`provider-acp-registry` | 把「一个 agent 产品」翻译成统一 `ProviderAdapterV2Event`；capability 在此声明并被会话协商修正 |
| 编排与应用 | `apps/server/src/orchestration-v2` | 注册表、事件摄入、命令策略、事件存储、投影、run/turn 生命周期 |

证据：
- `packages/provider-core/src/server/ProviderAdapter.ts:901-935`：适配器服务形状（`getCapabilities` / `planSelectionTransition` / `openSession`）。
- `packages/provider-core/src/server/driver.ts:44-100`：实例还聚合 `snapshot`、`textGeneration`、`auth`、`usage`、`acpSessionManagement` 等非会话面。
- `packages/provider-core/src/server/adapterDriver.ts:24-35`：只负责「按配置创建适配器」，与运行时面解耦。
- `packages/provider-core/src/server/ProviderHost.ts:33-65`：宿主注入路径、设置、凭据、版本兼容查询，adapter 不自己读全局配置。

### A2. 统一接口：一个会话运行时，方法可缺省

`ProviderAdapterV2SessionRuntime` 是核心契约（`ProviderAdapter.ts:774-899`），包含：

- 生命周期：`ensureThread`、`resumeThread`、`unloadThread`、`readThreadSnapshot`、`rollbackThread`、`forkThread`
- 轮次：`startTurn`、`resumeTurn?`、`compactThread?`、`interruptTurn`、`steerTurn`
- 配置：`applyModelSelection?`（会话内换模型，否则下轮生效）、`applyThreadTitle?`
- 后台工作：`hasPendingBackgroundWork?`、`stopTask?`、`awaitBackgroundTasks?`、`stopSubagent?`
- 交互：`respondToRuntimeRequest`、`mcpApps?`、`mcpSignIn?`

缺省即降级：能力声明为 false 时，上层 `CommandPolicy` 会改写命令语义（见 A4），而不是让方法抛错。注意 `steerTurn` / `interruptTurn` 仍是必选方法，能力与方法的强一致性**没有在注册时校验**（与 Orca 的「声明 capability 就必须有方法」不同），这是 T3 的一个薄弱点，见 D 节。

### A3. 能力声明：12 组、按会话协商、被服务端消费

能力模型（`packages/contracts/src/orchestrationV2.ts:346-493`）：

```ts title=OrchestrationV2ProviderCapabilities 结构
sessions:   supportsMultipleProviderThreadsPerSession / supportsModelSwitchInSession /
            supportsProviderSwitchingViaHandoff / supportsRuntimeModeSwitchInSession /
            pendingRequestsSurviveRestart
threads:    canCreateEmptyThread / canReadThreadSnapshot / canRollbackThread / canForkThread /
            canForkFromTurn / canForkWhileSourceRunning? / canForkFromSubagentThread /
            exposesNativeThreadId
turns:      exposesNativeTurnId / emitsTurnStarted / emitsTurnCompleted / supportsInterrupt /
            supportsNativeResume? / supportsActiveSteering / activeSteeringInterruptsTools? /
            activeSteeringAcceptsAttachments? / activeSteeringDuringCompaction? /
            supportsSteeringByInterruptRestart / supportsQueuedMessages /
            terminalStatusQuality: strong|weak|none
streaming:  streamsAssistantText / streamsReasoning / streamsToolOutput / streamsPlanText /
            emitsMessageCompleted
tools:      exposesToolItemIds / emitsToolStarted / emitsToolCompleted / emitsToolOutput /
            supportsMcpTools / supportsDynamicToolCallbacks / supportsBackgroundWait?
approvals:  supportsCommandApproval / ... / approvalCallbacksAreLiveOnly /
            approvalsCanOriginateFromSubagents
planning:   emitsPlanUpdated / emitsTodoList / emitsProposedPlan /
            supportsStructuredQuestions / planDeltasHaveItemIds
subagents:  supportsSubagents / exposesSubagentThreadIds / emitsSubagentLifecycle /
            canWaitForSubagents / canCloseSubagents / canForkSubagentThread
context:    acceptsSystemContext / ... / supportsDeltaHandoff / supportsFullThreadHandoff /
            maxRecommendedHandoffChars
checkpoint: appCanCheckpointFilesystem / ... / providerCanReadConversationSnapshot
identity:   nativeThreadIds / nativeTurnIds / nativeItemIds / nativeRequestIds: strong|weak|unknown
runtimePolicy: enforcement: native | client-boundary
```

三个关键设计：

1. **能力挂在会话上，不只挂在 provider 上**：`OrchestrationV2ProviderSession.capabilities`（`orchestrationV2.ts:1184-1211`，能力字段在 `:1191`）。
2. **启动时按握手结果二次协商**：`negotiatedCapabilities()` 用 `initializeResult.agentCapabilities.sessionCapabilities`、`session/new` 返回的 `configOptions/models` 修正 `supportsModelSwitchInSession`、`canReadThreadSnapshot`、`canForkThread`、`supportsActiveSteering`、`supportsMcpTools`。证据 `packages/provider-acp/src/server/adapter.ts:1131-1170`。基础能力矩阵见 `:985-1079`。
3. **能力缺失由服务端改写语义**：`CommandPolicy` 把能力翻译成派发模式。`resolveDeliveryIntent`（`apps/server/src/orchestration-v2/CommandPolicy.ts:206-245`）：
   - `supportsActiveSteering` → `steer_active`（直接注入运行中的 turn）
   - 否则 `supportsQueuedMessages` → `queue_after_active`
   - 否则 `supportsInterrupt && supportsSteeringByInterruptRestart` → `restart_active`
   - 都没有 → 排队
   并对 `queued_messages`、`interrupt`、`native_fork`、`rollback`、`context_handoff`、`strong_terminal_status` 做显式拒绝（`:253-340`；`:13-51` 定义了能力字面量与 `CommandPolicyCapabilityUnsupportedError`）。

对比 CloudCLI：能力表只服务 UI。证据 `server/modules/providers/services/provider-capabilities.service.ts:11-70`（11 个布尔 + `permissionModes`/`effortLevels` 两个数组），消费点全在 React：`src/modules/chat/hooks/useChatProviderState.ts:620-623`、`src/modules/chat/ChatInterface.tsx:1173-1175`。服务端没有按能力做派发决策。

### A4. 会话事件模型：turn / item / delta / 工具 / 子 agent / 换模型 / 交接

**事件联合**（`ProviderAdapter.ts:101-253`）共 17 种类型（`turn.terminal` 占成功/失败两个成员）：`app_thread.created`、`provider_session.updated`、`provider_thread.updated`、`thread_model_selection.updated`、`provider_turn.updated`、`node.updated`、`subagent.updated`、`message.updated`、`turn_item.updated`、`steer.updated`、`background_work.updated/lost`、`command_output.delta`、`prompt_suggestion.updated`、`runtime_request.updated`、`plan.updated`、`turn.terminal`（成功/失败两个分支）。

注意它和 CloudCLI 的 `MessageKind` 不是同一层东西：T3 的这组事件是**领域对象更新**（线程、轮次、节点、条目、请求），CloudCLI 的 17 种是**帧类型/消息行**（`text`、`tool_use`、`stream_delta`…）。T3 的「条目类型」在 `TurnItem` 联合里另有 27 种（见下）。

**turn 归属**：`OrchestrationV2ProviderTurn`（`orchestrationV2.ts:1432-1458`）带 `providerThreadId`、`nodeId`、`runAttemptId`、`ordinal`、`status`、token 用量。`turn.terminal` 事件显式给出 `status`、`threadDisposition: reusable|broken`、`failureItemOrdinal`（`ProviderAdapter.ts:218-251`）。客户端不需要从 `complete` 猜成功/失败。

**item 生命周期**：`OrchestrationV2TurnItemBaseFields`（`orchestrationV2.ts:1865-1892`）统一带：

```text
id / threadId / runId / nodeId / providerThreadId / providerTurnId / nativeItemRef /
parentItemId / ordinal / status / title / startedAt / completedAt / updatedAt
```

`status` 是 8 态：`idle|pending|running|waiting|completed|failed|cancelled|interrupted`（`:1779-1790`）。类型联合 27 种（`:2015-2257`）：`user_message`、`assistant_message`、`reasoning`、`proposed_plan`、`todo_list`、`command_execution`、`file_change`、`file_search`、`web_search`、`approval_request`、`user_input_request`、`checkpoint`、`subagent`、`dynamic_tool`、`handoff`、`fork`、`thread_created`、`compaction`、`error`、`system_notice`、`notification`、`run_interrupt_request`、`run_interrupt_result`、`secret_request`、`link_request`、`feedback_request`、`handoff_request`。

**tool 配对**：不是 `tool_use` + `tool_result` 两帧，而是**同一个 item 的多次快照**。ACP 侧把 `tool_call` / `tool_call_update` 归一成 `AcpToolCallState`（`packages/provider-acp/src/server/runtimeModel.ts:35-52`），再按 `nativeItemId` 发射 `turn_item.updated`，状态从 `running` 走到 `completed/failed`（`adapter.ts:3752-4100`）。服务端 `ProviderEventIngestor` 直接转存（`apps/server/src/orchestration-v2/ProviderEventIngestor.ts:608-619`），不做配对。

**子 agent**：一级对象 `OrchestrationV2Subagent`（`orchestrationV2.ts:1111-1153`），带 `origin: provider_native|app_owned`、`parentNodeId`、`nativeTaskRef`、`childThreadId`、`prompt`、`progress`、`result`、`workflow`。原生子 agent 也可以被投影成**子 thread**，带 `lineage.relationshipToParent = "subagent"`（`packages/provider-core/src/server/subagentProjection.ts:53-105`）。CloudCLI 的折叠发生在客户端 `useChatMessages.ts:266-360`。

**同一 thread 中途换模型**：
- thread 持有 `modelSelection`（`orchestrationV2.ts:564-655`）；
- 适配器可 live 应用 `applyModelSelection`，否则下轮生效（`ProviderAdapter.ts:840-844`）；
- 会话级能力 `supportsModelSwitchInSession` 由 ACP 协商（`adapter.ts:1081-1086`、`:1141-1150`）；
- 时间线上用 `user_message.modelSwitch: {from,to}` 画分隔符，由 `modelSwitchSince()` 从「最后一个有显示的 run」推算，保证连续分隔符可衔接（`apps/server/src/orchestration-v2/modelSwitch.ts:37-55`；schema `orchestrationV2.ts:1856-1861`、`:2039`）；
- 另有 `thread_model_selection.updated` 让 agent 自己改选择（如 plan 模式退出），带 `from` 条件避免覆盖用户更新的选择（`ProviderAdapter.ts:123-133`）。

**一个 agent 把任务交给另一个 agent**：两条路径。
1. **同 thread 换 harness / provider handoff**：`supportsProviderSwitchingViaHandoff`（`orchestrationV2.ts:349`）；`ContextTransfer` 记录 source/target provider、覆盖的 run ordinal、解析策略（`native_fork | portable_context | delta_context | fork_delta_context | checkpoint_context`，`:278-301`）。Orchestrator 选策略：目标线程没有原生 ref → `full_thread_summary`，否则 `delta_since_target_last_seen`（`apps/server/src/orchestration-v2/Orchestrator.ts:3063-3070`），并在派发前调用 `commandPolicy.ensureContextHandoff`（`:3090-3097`）。时间线出现 `handoff` item（`orchestrationV2.ts:2173-2191`）。
2. **delegate_task（MCP 工具）**：创建 `app_owned` 子 thread，带 `lineage` 与 `delegatedFrom`；MCP 侧有 `requireThreadScope("delegate_task")` 与 caller 校验（`apps/server/src/mcp/OrchestratorMcpService.ts:3057`、`:3068`；工具定义 `apps/server/src/mcp/toolkits/orchestrator/tools.ts:92`）。子线程可继续收消息，不同于 provider-native 子 agent（`orchestrationV2.ts:683-688`）。

**流式 delta**：T3 的正文流不是独立 delta 通道，而是**带 `streaming: true` 的 item 快照**，由服务端 `makeAssistantStreamingFilter` 按 Markdown 边界节流（paragraph 模式最多 400ms，空闲 flush），客户端只收快照（`apps/server/src/orchestration-v2/assistantStreaming.ts:203-260`）。只有终端输出用未持久化的 `command_output.delta`（`ProviderAdapter.ts:191-198`）。对比 CloudCLI：`stream_delta` 由 provider 侧 50ms/2048 字符批处理，客户端 registry 再累积成整串（`docs/architecture/02-realtime-stream.md:228-246`）。

### A5. 未知事件：三层兜底，但**不向 UI 落行**

1. **Schema 层前向兼容联合**：`ForwardCompatibleUnion` 给联合类型追加一个「只解码、不编码」的 unknown 成员（`packages/contracts/src/baseSchemas.ts:217-253`）；数组版本在投影时静默过滤掉 unknown（`:271-292`）。已知 kind 必须完整解码，否则落到 unknown 分支（`:227-232`）。
2. **线程流游标不因未知事件停住**：未知事件类型或未知 `turn-item.updated` 被解码成 `{kind:"unknown-event", sequence, eventType}`，resume 游标继续前进（`packages/contracts/src/orchestrationV2.ts:4602-4644`）。
3. **协议层丢弃 + 每种形状只警告一次**：
   - ACP：`dropUndecodableNotification`，按 `method + issueSummary` 去重告警，可选 `onUndecodableNotification` 钩子，且不影响后续消息（`packages/effect-acp/src/protocol.ts:653-684`）。
   - Codex app-server：同样「按 `method + issueKinds` 去重告警 + 丢弃」，并提供 `handleUnknownServerRequest/Notification`（`packages/effect-codex-app-server/src/client.ts:57-70`、`:157-204`、`:206-224`）。
4. **同类回退映射**：`kindUnionWithFallback` 把未知 kind 映回一个安全的已知 kind（如 `background_task`），只用于枚举型子结构（`orchestrationV2.ts:1232-1297`、`:1552-1591`）。

**与 Orca C1 的关键差异**：Orca 把未知帧变成可见的 `provider.frame` 兜底行；T3 的选择是**在解码边界吸收，UI 看不到**。前者可诊断性好但会污染对话，后者界面干净但**默认不可见**（只能看日志/指标）。建议 CloudCLI 两者合取，见 C-2。

### A6. Effect 在这里解决了什么

不是「用 Effect 因为流行」，而是四个具体问题：

1. **失败是类型化的、可穷举的**：每个操作都有独立 `TaggedError`，统一并入 `ProviderAdapterV2Error`（`ProviderAdapter.ts:255-567`）。调用方按 tag 处理，不需要解析 message。
2. **进程/会话生命周期绑 Scope**：`openSession` 的返回类型带 `Scope.Scope`（`ProviderAdapter.ts:931-933`），关闭顺序由作用域保证；`ProviderAdapterV2.retired` 表示实例被替换后旧会话不可复用（`:912-915`）。
3. **背压与有序**：协议层用 `Queue` 做有序通知流，原始通知缓冲有上限且**丢最旧、保最新**，并在注释里说明了「先 offer 再驱逐、读写同一同步块」的竞态处理（`effect-acp/src/protocol.ts:522-538`）。
4. **协议即 RPC**：ACP 与 Codex app-server 都用 `effect/rpc` 的 `Rpc.make` 声明方法、payload、success、error（`effect-acp/src/rpc.ts:29-80`），生成 `AGENT_METHODS/CLIENT_METHODS` 映射；stdio 用 `Stdio.make` + `Sink` 包装子进程（`effect-acp/src/_internal/stdio.ts:12-23`）。

副作用：整个服务端是 Layer/Context 依赖注入，学习与改造成本高；这是不建议整层迁移的主要原因。

---

## B. 与 CloudCLI 的差异

### B1. 对照表

| 维度 | T3 Code | CloudCLI | 证据 |
|---|---|---|---|
| 消息模型 | 领域对象 + item 快照（稳定 id/ordinal/status/parent） | 扁平 `MessageKind` 17 种 + 可选字段包 | `orchestrationV2.ts:1865-1892` vs `server/shared/types.ts:253-270`、`:564-650` |
| 生命周期归属 | 服务端 `EventSink`/`ProviderEventIngestor` 归一并持久化 | 客户端 `normalizedToChatMessages` 推导 | `ProviderEventIngestor.ts:556-619` vs `useChatMessages.ts:237-360` |
| turn 归属 | `run` / `providerTurn` / `node` 三级显式 | 由 `kind` 序列隐式推断 | `orchestrationV2.ts:985-1024`、`:1432-1458` |
| tool 配对 | 同一 item 原位更新 | `toolId → tool_result` Map，客户端配对 | `runtimeModel.ts:35-52` vs `useChatMessages.ts:322-356`、`02-realtime-stream.md:132-135` |
| 子 agent | 一级 `Subagent` + 可派生 child thread | `parentToolUseId` 行 + 客户端折叠 | `orchestrationV2.ts:1111-1153`、`subagentProjection.ts:53-105` vs `useChatMessages.ts:266-360` |
| 正文流 | 服务端快照 + Markdown 边界节流 | provider 批处理 + 客户端累积整串 | `assistantStreaming.ts:203-260` vs `02-realtime-stream.md:228-246` |
| 能力声明 | 12 组 ~70 项，会话级协商，服务端消费 | 静态 12 布尔，仅 UI 消费 | `orchestrationV2.ts:346-493`、`adapter.ts:1131-1170`、`CommandPolicy.ts:206-245` vs `provider-capabilities.service.ts:11-70`、`useChatProviderState.ts:620-623` |
| 换模型 | 一级概念 + 时间线分隔符 + live/下轮两档 | 无明确概念（重开或新 session） | `modelSwitch.ts:37-55`、`adapter.ts:1081-1086` |
| harness 交接 | `ContextTransfer` + 策略阶梯 + capability | 无（`sessions.provider NOT NULL`） | `Orchestrator.ts:3063-3097` vs `docs/research/orca-borrowing-evidence/02-runtime.md` |
| 未知帧 | schema 吸收 + 协议层每形状一次告警 + 游标前进 | 各 provider 自己 default（Codex 变 `Unknown` tool_use；Claude 无统一兜底） | `baseSchemas.ts:217-292`、`effect-acp/protocol.ts:653-684`、`effect-codex-app-server/client.ts:157-204` vs `codex-sessions.provider.ts:2613-2622` |
| 持久化 | append-only 事件表 + 投影 + 内存实时预算 | provider JSONL 为真值 + 内存 replay 5000 条/5 分钟 | `EventStore.ts:50-73` vs `chat-run-registry.service.ts:55-70` |
| 实时缓冲溢出 | 显式失败 + 提示「从最后序号恢复」 | 丢最旧，客户端靠 `lastSeq` 或 REST 回补 | `LiveStreamBudget.ts:18-22`、`:72` vs `chat-run-registry.service.ts:64-70` |
| 协议客户端 | 生成式 schema + 类型化 RPC + 未知方法钩子 | 手写 NDJSON 客户端（Codex 已有较完整实现） | `effect-acp/src/rpc.ts:29-80` vs `codex-app-server.client.ts:390-509` |

### B2. 一句话概括

CloudCLI 的适配层解决的是「**怎么把 10 个 CLI 接进来**」；T3 Code 解决的还包括「**接进来之后，谁来决定消息该怎么投递、状态该怎么收敛、模型/agent 怎么换**」。前者是 provider 集成，后者是 provider 集成 + 会话编排。

---

## C. 可借鉴项

优先级按「收益 / 成本」排序；每项都标注与 Orca 方案 C1/C2/C3 的重叠。

### C-1（P0，低成本）能力驱动的服务端派发策略

**借什么**：把 `provider-capabilities.service.ts` 从「UI 特性表」升级为「服务端命令策略表」。至少覆盖三件事：

1. `chat.steer` 是否真的注入运行中 turn，还是排队/重启；
2. fork / 编辑 / 旁问 / context clear 在服务端先拒绝，而不是让 UI 隐藏；
3. `chat_subscribed` 返回**该会话当前生效的能力快照**（含协商后的值），客户端只读。

**T3 证据**：`CommandPolicy.ts:206-245`（派发决策）、`:253-340`（显式拒绝）、`ProviderAdapterRegistry.ts:161-179`（`getMetadata` 暴露 capabilities）。

**改动面**：`server/modules/websocket/services/chat-websocket.service.ts`（`chat.steer` 分支）、`provider-capabilities.service.ts` 增加 `resolveDispatch`、`chat-websocket.service.ts` 的 `chat_subscribed` 负载。

**成本**：低（1–2 天）。**风险**：现有前端已按能力隐藏按钮，服务端再拒绝会多一条 `protocol_error`；必须保持错误码稳定。**验收**：对不支持 steering 的 provider 发 `chat.steer` 返回可识别的 `STEER_UNSUPPORTED` 而非静默当新 turn；同一 provider 的能力变化在两个入口表现一致。

**与 Orca 的关系**：Orca 方案没有这一项（它的能力用于注册校验与 UI），属于 T3 独有增量。

### C-2（P0，低成本）未知帧「可观测」兜底

**借什么**：在现有 provider 入口（`createNormalizedMessage` 之前）加统一解码边界：

- 每 provider 一个「已知形状表」，未知形状/字段解码失败**不中断 run**；
- 每种「provider + 形状」只告警一次（避免刷屏）；
- 计数指标按 provider/方法/形状维度上报；
- 可选：折叠的 `provider_frame` 行（默认折叠、截断 payload），只在 debug 视图显示。

**T3 证据**：`baseSchemas.ts:217-292`（前向兼容联合）、`effect-acp/protocol.ts:653-684`（每形状一次告警 + 钩子）、`effect-codex-app-server/client.ts:157-204`（同上）、`orchestrationV2.ts:4602-4644`（游标不被未知事件卡住）。

**与 Orca C1 的重叠与更优**：
- 重叠：都是「未知帧不能静默丢」。
- T3 更优：**schema 层吸收**，不会因为一个未知 item 让整条历史/整段流解不出来；**resume 游标继续前进**，不会导致重连后永远卡在同一序号；**每形状一次告警**，避免一个坏 provider 刷满日志。
- Orca 更优：**UI 可见**的 `provider.frame` 行，排查时不用翻服务端日志。
- 建议：**T3 的吸收机制 + Orca 的可选可见行**，而不是二选一。

**成本**：低（2–3 天）。**风险**：兜底行污染对话（默认折叠可解）；指标维度爆炸（限制方法白名单）。**验收**：模拟未知 `item.type`，run 不中断、后续帧正常、日志恰好一条、指标 +1；调试视图能看到该帧。

### C-3（P1，中成本）服务端 item 快照薄层

**借什么**：不引入 27 种类型，先做 6 类：`text`、`reasoning`、`tool`、`subagent`、`plan`、`notice`。每条 `NormalizedMessage` 增可选 `item` 字段：

```text title=兼容追加的 item 字段
item: {
  id: string;            // 稳定，= provider native id 或服务端派生
  seq: number;           // 服务端分配，单调
  status: 'pending'|'running'|'waiting'|'completed'|'failed'|'cancelled';
  parentItemId?: string;
  kind: 'text'|'reasoning'|'tool'|'subagent'|'plan'|'notice';
  // tool 专属
  toolName?: string; toolInput?: unknown; toolOutput?: unknown;
}
```

服务端 writer（`chat-session-writer.service.ts`）在转发前补齐 `seq/status`，并把 `tool_use` 的后续 `tool_result` 改写成**同一 item 的 update**（或额外发一条 `item_updated` 兼容帧）。客户端 `normalizedToChatMessages` 优先读 `item`，没有则回退旧推断。

**T3 证据**：`orchestrationV2.ts:1865-1892`（基础字段）、`:2015-2257`（item 联合，取子集）、`ProviderEventIngestor.ts:608-619`（摄入不做配对）、`runtimeModel.ts:35-52`（tool 状态机）。

**与 Orca C2 的重叠与更优**：
- 重叠：都是「服务端独占生命周期」。
- T3 更优：**item 是增量快照，不是 open/update/close 三事件**——网络抖动下丢一帧只是少一次更新，不会出现「open 丢了、update 成孤儿」；工具与子 agent 复用同一套字段；ordinal 由服务端分配，天然解决乱序。
- 边界：不做 `checkpoint`、`handoff`、`fork`、`secret_request` 等 CloudCLI 没有对应 UI 的类型。

**成本**：中（1–2 周）。**风险**：与现有去重/分页/滚动不变量冲突（`docs/architecture/02-realtime-stream.md:474-486` 列出的检查项必须逐条跑）；`__streaming_` id 与 `finalizeStreaming` 的 DOM 身份必须保留。**验收**：乱序注入 `tool_use`/`tool_result` 仍 100% 配对；子 agent 行不重复渲染；现有 `messageStreamEnd`/`sessionStoreTruncate`/`liveSubagentGrouping` 测试全绿。

### C-4（P1，低成本，可与 C-3 合并）正文流的「服务端快照 + 边界节流」

**借什么**：把「provider 累积整串 → 客户端 rAF 发布」中的**累积职责上移**到 writer：服务端按 session 保存当前 assistant item 的完整文本，按 Markdown 边界（或固定 100–200ms）向客户端发**完整快照**，客户端只替换不累加。

**T3 证据**：`assistantStreaming.ts:203-260`（paragraph 模式、400ms、idle flush）。

**收益**：移除客户端 `streamingBufferRegistry` 的双通道累积与对账；断线重连直接拿快照，不需要从 `lastSeq` 之后逐 delta 重放。**风险**：CloudCLI 现有 50ms 批处理已很成熟，替换可能引入卡顿；建议先只对「新 provider」启用，老 provider 保持原路径。**验收**：同一回复的最终文本与逐 delta 拼接完全一致；后台会话发布频率不高于现状。

### C-5（P1，中成本，按需）ACP「一个核心 + 薄 flavor」模式

**借什么**：如果 CloudCLI 还要接更多 ACP 兼容 CLI（已有 DSH、OpenClaw 两条 ACP 路径），把 ACP 公共逻辑收成一个核心，每个 harness 只写 flavor：

- 声明 `capabilities`（用 spread 覆盖默认值）；
- 只实现差异点：模型选项、权限映射、工具归一、子 agent 提取、compaction、steering；
- 核心统一做 `session/update` → item 翻译、turn 生命周期、未知 update 吸收。

**T3 证据**：`packages/provider-acp/src/server/adapter.ts:456-690`（`AcpAdapterV2Flavor`，约 40 个可选钩子）；FX flavor 仅 311 行（`packages/provider-fx/src/server/adapter.ts`），Kiro 653 行（`packages/provider-kiro/src/server/adapter.ts`），而核心 12,833 行；能力默认值 `:985-1079`，flavor 用 `{...AcpProviderCapabilitiesV2, sessions: {...}}` 覆盖（`provider-fx` 顶部）。

**成本**：中（2–3 周，且要重构现有 DSH/OpenClaw）。**风险**：两家现有 ACP 适配已带大量历史补丁，收敛会回归；`provider-acp-registry` 的「registry agentId + auto 分发（binary/npx/uvx）」会自动下载第三方可执行文件，**不建议**引入（见 D-4）。**验收**：新增一个 ACP CLI 只写 ≤300 行 flavor，不改核心；两个存量 ACP provider 的现有测试全绿。

**判断**：只有「未来 6 个月还要接 ≥3 个 ACP CLI」才值得；否则先做 C-1/C-2。

### C-6（P2，高成本）模型切换与 provider 交接

**借什么**（分两档，可独立）：

1. **同 provider 换模型**（低成本档）：thread 级 `modelSelection` + `user_message.modelSwitch{from,to}` 分隔符 + `supportsModelSwitchInSession` 决定 live 应用还是下轮生效。T3 证据：`modelSwitch.ts:37-55`、`orchestrationV2.ts:1856-1861`、`adapter.ts:1081-1086`。
2. **跨 provider 交接**（高成本档）：`ContextTransfer` + 策略阶梯（先只做 `delta_context` 与 `full_thread_summary` 两种）+ `handoff` 时间线行 + capability 门控。T3 证据：`orchestrationV2.ts:278-301`、`Orchestrator.ts:3063-3097`、`CommandPolicy.ts` 的 `ensureContextHandoff`。

**与 Orca 的重叠**：Orca 的 `AgentSessionProviderSwitch` 是同一件事，且更偏 UI 状态机；T3 更具体的是**策略选择 + 能力门控 + 时间线可见行**。CloudCLI 的硬约束是 `sessions.provider NOT NULL` 与 JSONL 真值，必须先能「把历史 materialize 成一段可注入的上下文」，否则不要做第 2 档。

**验收**：同 provider 换模型后时间线出现一条分隔符且历史不重跑；跨 provider 交接后新 provider 的上下文包含交接摘要，旧 provider 的 thread 仍可回看。

### C-7（P2，低成本）录制式 replay 测试

**借什么**：provider 协议测试用「NDJSON transcript + 期望出站帧」驱动，而不是手写 mock。T3 证据：`packages/effect-codex-app-server/src/replay.ts:12-37`（`expect_outbound` / `emit_inbound` / `runtime_exit`）、`packages/provider-testing/src/replayTranscript.ts`、`fakeCli.ts:16-50`。

**收益**：新 CLI 版本的真实输出可以直接录成 fixture，回归测试不需要重跑真实模型。CloudCLI 已有 `tests/fixtures/*.mjs` 与 mock CLI，但各 provider 形态不一。**成本**：低（先把 Codex app-server 的 mock 统一成 NDJSON transcript）。

---

## D. 不适用项及理由

| 不借 | 理由 |
|---|---|
| **D-1 整套事件溯源 + CQRS 投影（EventStore/ProjectionStore/Layer）** | CloudCLI 的真值是 provider JSONL，v1 到 v2 的迁移需要双写 + 对账 + 回填；Orca 方案 C3 已标注为高成本，T3 的实现只证明「可行」，不降低 CloudCLI 的迁移风险。建议只借 C-3 的薄层。 |
| **D-2 全量 27 种 TurnItem + 12 组 ~70 项能力** | 大量类型在 CloudCLI 没有对应 UI 或运行时（checkpoint、handoff、fork、secret_request、link_request）。照搬会造出「声明了但没人消费」的死能力，反而增加维护面。 |
| **D-3 `ForwardCompatibleUnion` 式「只丢不显示」** | 纯服务端吸收会让「UI 少内容」变成不可见问题。必须配 C-2 的指标/调试行。 |
| **D-4 `provider-acp-registry` 的 auto/npx/uvx 自动分发** | 会从网络下载并执行第三方 agent 可执行文件，等同新增 RCE 面。CloudCLI 应只支持「本机已安装的 CLI」，不自动装。 |
| **D-5 Effect 全栈（Context/Layer/Stream/Rpc）** | 与 CloudCLI 的 Express + `ws` + 现有服务定位器架构冲突，改造面远大于收益；只借「类型化错误 + 有序队列 + 作用域」的设计思想即可。 |
| **D-6 `steerTurn`/`interruptTurn` 必选、能力却可为 false 的契约** | 这是 T3 自身的薄弱点（注册时不校验能力与方法一致），不要学。CloudCLI 若做 C-1，应在注册/启动时校验「能力为 true 必须有对应实现」。 |
| **D-7 服务端 400ms 段落式节流直接替换现有 50ms 批处理** | CloudCLI 的 50ms/2048 字符 + rAF 发布是经过调优的（`02-realtime-stream.md:228-246`），直接替换有卡顿回归风险；C-4 只建议对新 provider 灰度。 |
| **D-8 子 agent → 子 thread 的全量投影** | T3 把 provider-native 子 agent 提升成完整 app thread（含 fork、消息、归档），CloudCLI 当前没有「子 thread」的数据库与 UI 支撑；先保留折叠行即可。 |

---

## E. 与 Orca 方案 C1/C2/C3 的对齐表

| Orca 方案项 | T3 的对应实现 | 关系 | 结论 |
|---|---|---|---|
| C1 未知帧兜底行 | schema 前向兼容 + 协议层每形状一次告警 + 游标前进（`baseSchemas.ts:217-292`、`effect-acp/protocol.ts:653-684`） | **同目标，不同手段**；T3 更稳、Orca 更可见 | 合并：吸收 + 指标 + 可选折叠行 |
| C2 统一事件契约 + 适配器注册 | `ProviderAdapterV2Event` + `TurnItem` + `CommandPolicy` + `ProviderAdapterRegistry`（`ProviderAdapter.ts:101-253`、`orchestrationV2.ts:1865-2257`、`CommandPolicy.ts`） | **同目标，T3 更完整**：多了能力协商与派发决策；但类型规模也更大 | 借「item 快照 + 能力派发」，不借全量类型 |
| C3 自有 journal | append-only 事件表 + 投影 + sequence + commandId（`EventStore.ts:50-73`、`EventSink.ts:332-359`） | **同目标，T3 更工程化**：事件溯源 + 投影分离、实时预算显式溢出 | 暂不迁移；只借「溢出显式失败 + 从序号恢复」 |

---

## F. 一页结论

1. **最值得借（P0）**：能力驱动的服务端派发策略（C-1）与未知帧可观测（C-2）。两项都不需要动消息模型，能立刻减少「客户端猜错 + 静默丢帧」。
2. **次值得借（P1）**：服务端 item 快照薄层（C-3）。它是「17 种扁平 kind + 客户端推断」的正解，但必须按 CloudCLI 的 6 类子集做，且以兼容追加的方式落地。
3. **按需（P1/P2）**：ACP flavor 收敛（C-5）只在继续扩 ACP CLI 时做；模型切换（C-6 第 1 档）成本低、可先做；跨 provider 交接（第 2 档）受 `sessions.provider NOT NULL` 与 JSONL 真值约束，暂缓。
4. **最不该借**：整套事件溯源 + Effect 全栈（D-1/D-5）。它解决的是 T3 自己的多端与恢复问题，CloudCLI 的代价是重写持久化与依赖注入，收益不成比例。

---

## 附录：证据索引（T3 Code）

| 主题 | 文件:行 |
|---|---|
| 适配器事件联合 | `packages/provider-core/src/server/ProviderAdapter.ts:101-253` |
| 会话运行时方法 | `packages/provider-core/src/server/ProviderAdapter.ts:774-899` |
| 适配器服务形状 | `packages/provider-core/src/server/ProviderAdapter.ts:901-935` |
| Provider 实例 / Driver | `packages/provider-core/src/server/driver.ts:27-143` |
| AdapterDriver | `packages/provider-core/src/server/adapterDriver.ts:24-35` |
| 能力 schema | `packages/contracts/src/orchestrationV2.ts:346-493` |
| 会话携带能力 | `packages/contracts/src/orchestrationV2.ts:1184-1211` |
| TurnItem 基础字段 | `packages/contracts/src/orchestrationV2.ts:1865-1892` |
| TurnItem 联合 | `packages/contracts/src/orchestrationV2.ts:2015-2257` |
| ExecutionNode | `packages/contracts/src/orchestrationV2.ts:985-1024` |
| Subagent | `packages/contracts/src/orchestrationV2.ts:1111-1153` |
| ProviderTurn | `packages/contracts/src/orchestrationV2.ts:1432-1458` |
| ContextTransfer / handoff | `packages/contracts/src/orchestrationV2.ts:278-344`、`:2173-2191` |
| 前向兼容联合 | `packages/contracts/src/baseSchemas.ts:217-311` |
| 未知线程事件不阻塞游标 | `packages/contracts/src/orchestrationV2.ts:4602-4644` |
| ACP 丢弃未知 update | `packages/effect-acp/src/protocol.ts:653-684` |
| ACP 有界通知缓冲 | `packages/effect-acp/src/protocol.ts:522-538` |
| Codex 未知方法 | `packages/effect-codex-app-server/src/client.ts:57-70`、`:157-224` |
| ACP flavor 契约 | `packages/provider-acp/src/server/adapter.ts:456-690` |
| ACP 默认能力 | `packages/provider-acp/src/server/adapter.ts:985-1079` |
| ACP 协商能力 | `packages/provider-acp/src/server/adapter.ts:1131-1170` |
| ACP update → item | `packages/provider-acp/src/server/adapter.ts:2079-2100`、`:3752-4100` |
| 工具状态模型 | `packages/provider-acp/src/server/runtimeModel.ts:35-52` |
| 派发策略 | `apps/server/src/orchestration-v2/CommandPolicy.ts:105-300` |
| 事件摄入 | `apps/server/src/orchestration-v2/ProviderEventIngestor.ts:556-619` |
| 事件存储 | `apps/server/src/orchestration-v2/EventStore.ts:50-73` |
| 提交与发布串行化 | `apps/server/src/orchestration-v2/EventSink.ts:332-359` |
| 实时预算 | `apps/server/src/orchestration-v2/LiveStreamBudget.ts:18-22`、`:72` |
| 正文快照节流 | `apps/server/src/orchestration-v2/assistantStreaming.ts:203-260` |
| 换模型分隔符 | `apps/server/src/orchestration-v2/modelSwitch.ts:37-55` |
| handoff 策略选择 | `apps/server/src/orchestration-v2/Orchestrator.ts:3063-3097` |
| 子 agent → 子 thread | `packages/provider-core/src/server/subagentProjection.ts:53-105` |
| 注册表元数据 | `apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts:47-61`、`:161-179` |
| Replay 测试 | `packages/effect-codex-app-server/src/replay.ts:12-37`、`packages/provider-testing/src/replayTranscript.ts` |
| ACP Registry 设置 | `packages/provider-acp-registry/src/settings.ts:12-70` |

## 附录：证据索引（CloudCLI）

| 主题 | 文件:行 |
|---|---|
| 17 种 MessageKind | `server/shared/types.ts:253-270` |
| Gateway kinds | `server/shared/types.ts:292-298` |
| NormalizedMessage | `server/shared/types.ts:564-650` |
| Provider 七面契约 | `server/shared/interfaces.ts:101-122` |
| Runtime 契约 | `server/shared/interfaces.ts:36-90` |
| Fork 契约 | `server/shared/interfaces.ts:123-160` |
| 静态能力矩阵 | `server/modules/providers/services/provider-capabilities.service.ts:11-70`、`:73+` |
| 注册表 | `server/modules/providers/provider.registry.ts:14-27` |
| 客户端投影/配对 | `src/modules/chat/hooks/useChatMessages.ts:237-360` |
| 客户端消费能力 | `src/modules/chat/hooks/useChatProviderState.ts:620-623` |
| UI 按能力隐藏 | `src/modules/chat/ChatInterface.tsx:1173-1175` |
| 实时流不变量 | `docs/architecture/02-realtime-stream.md:11-21`、`:45-51`、`:132-135`、`:449-455`、`:474-486` |
| 内存 replay 上限 | `server/modules/websocket/services/chat-run-registry.service.ts:55-70` |
| Codex 未知 item 回退 | `server/modules/providers/list/codex/codex-sessions.provider.ts:2613-2622` |
