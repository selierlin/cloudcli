# 调研证据 02：Agent 会话运行时与 Provider 适配

> 来源：Orca 只读调研（2026-12-05）。路径前缀 `orca/` = `/Users/selier/Projects/open_projects/orca`，`cloudcli/` = `/Users/selier/Projects/open_projects/cloudcli`。

## Orca 的实现

- **统一会话适配器契约**：所有结构化 agent 都实现 `StructuredAgentSessionAdapter`（acquire/dispatch/steer/fork/rewind/permission 等），宿主通过 `StructuredAgentSessionAdapterRouter` 路由；能力由 `definition.capabilities` 声明，注册时校验「声明了 capability 就必须有对应方法」，杜绝假能力。证据 `orca/src/main/native-chat/agent-session-wire/providers/structured-agent-session-adapter.ts`、`structured-agent-registry.ts`、`structured-agent-session-adapter-router.ts`。
- **三套原生传输 + 一层 ACP 泛化**：Claude 走 Agent SDK/stream-json（`orca/src/main/claude/claude-stream-json-connection.ts`），Codex 走 app-server（`orca/src/main/codex/structured/...`），Pi 走 RPC（`orca/src/main/pi/rpc-runtime-registration.ts`）；其余 CLI 走 ACP，按 agent 分 dialect 处理怪癖（18 个 dialect 文件，如 `cline-dialect.ts`、`cursor-dialect.ts`、`grok-dialect.ts`）。装配点在 `orca/src/main/runtime/agent-session/installation/structured-agent-runtime-registrations.ts`。
- **单一事件词汇 + 装配器**：provider 产出 `ProviderTimelineEvent`（`turn.open`/`item.open`/`item.update`/`item.close`/`text.delta`（`channel: assistant|reasoning`）/`turn.end`/`request.*`/`context.usage`/`activity`/`provider.frame`/`session.ended`），由 `ProviderTimelineAssembler` 负责 turn 归属、去重、settled 不回退、未知帧落 `provider.frame` 兜底行。证据 `orca/src/main/native-chat/agent-session-timeline/provider-timeline-event.ts`、`provider-timeline-assembler.ts`。
- **ACP 侧再翻译一次**：`AcpTimelineTranslator` 把 ACP `session/update` 转成同一 `ProviderTimelineEvent`，dialect 层吸收各家差异（工具、子 agent、后台任务、quota）。证据 `orca/src/main/acp/timeline/acp-timeline-translator.ts`、`orca/src/main/acp/acp-dialects/acp-dialect.ts`。
- **自有持久化 journal（不依赖 provider 文件）**：append-only 行写入 SQLite/WAL，带 schema version 与读时 upcaster；turn/item 有稳定身份、bounded payload（head+byteLength+digest）、工具输出截断策略；装配器是唯一写入口。证据 `orca/src/main/native-chat/agent-session-journal/journal-store.ts`、`journal-domain-schema.ts`、`orca/src/shared/agent-session/journal/agent-session-journal-types.ts`（`kind: 'message' | 'tool-call' ...`）。
- **Chat 与终端双形态**：结构化 chat 直连 agent；terminal-backed chat 是「PTY 上跑 CLI + 读 transcript」的视图，切换用 `Continue in terminal` / `Continue in chat`——复制/分叉对话到新 tab，而不是原地转换（`orca/docs/site/content/docs/agents/native-chat.mdx`、`orca/src/renderer/src/components/native-chat/pane/actions/NativeChatResumeInCliButton.tsx`）。
- **终端 chat 的输入可靠性**：按 PTY 串行化 clear+body+Enter、等到输入行确认粘贴落地才回车、失败标 uncertain。证据 `orca/src/renderer/src/components/native-chat/session/terminal/send/native-chat-pty-send-queue.ts`、`native-chat-observed-send.ts`、`native-chat-paste-landed.ts`。降级用 ANSI 清洗后的 scrollback 近似成 turn（`.../assembly/native-chat-scrape-fallback.ts`）。
- **会话内换 harness**：`AgentSessionProviderSwitch` 记录 from/to、待切换在 turn 结算后生效、保留旧 provider handle chain + context boundary，并把历史按预算带入新 harness；切换前可无痛切回原生上下文。证据 `orca/src/shared/agent-session/lifecycle/provider-switch/agent-session-provider-switch.ts`。
- **崩溃/重启恢复**：恢复胶囊（per-session restart offer）+ journal catch-up + transcript reconciliation；relay/daemon 让 agent 进程在 app 重启后继续（`orca/src/main/runtime/agent-session/records/agent-session-recovery-capsule.ts`、`orca/src/main/provider-relay/...`）。
- **会话搜索**：自有索引与游标分页（`orca/src/main/ai-vault-search/session-search-service.ts`、`indexing/`）。

## CloudCLI 的现状

- **Provider 契约偏「多面手」而非统一事件**：`IProvider` 按 runtime/models/mcp/auth/skills/sessions/fork 拆分，每个 runtime 直接向 writer 发 `NormalizedMessage`。已有能力分面，但**没有**统一的结构化会话适配器与事件契约。证据 `cloudcli/server/shared/interfaces.ts`、`cloudcli/server/modules/providers/provider.registry.ts`、`claude-runtime.provider.ts`（直接 `createNormalizedMessage`）。
- **事件模型是扁平 17 种 kind，无 item 生命周期**：`MessageKind` 为 `text/tool_use/tool_result/thinking/stream_delta/stream_end/...`；turn 归属、tool 配对、子 agent 折叠全在客户端推断。证据 `cloudcli/server/shared/types.ts`、`cloudcli/docs/architecture/02-realtime-stream.md`（「`tool_use`/`tool_result` 在客户端配对」）。
- **无服务端消息 journal**：数据库只有 `sessions` 等表，没有 transcript 行；持久真值 = provider 自己的 JSONL，REST 按 stat 缓存分页。证据 `cloudcli/server/modules/database/schema.ts`（仅 `sessions`，无 messages 表）、`cloudcli/docs/architecture/04-message-store-and-lazy-loading.md`。
- **live run 只活在内存**：`ChatRun` 存 `events[]`，重放上限 5000 条、完成保留 5 分钟，进程重启即丢，靠 REST 从 provider 文件补。证据 `cloudcli/server/modules/websocket/services/chat-run-registry.service.ts`。
- **流式抽象**：provider 侧 50ms/2048 字符 `createDeltaBatcher`，客户端 per-session buffer + rAF 发布 + `text`/`thinking` 双通道，最终与 REST 持久行对账去重。证据 `cloudcli/server/shared/utils.ts:619`、`cloudcli/src/modules/chat/utils/streamingBufferRegistry.ts`、`useChatRealtimeHandlers.ts`。
- **UI 有 Segment/Turn 概念，但只在客户端投影**：`TranscriptSegment`/`ExecutionProcessGroup` 从扁平行推导。证据 `cloudcli/src/shared/types.ts:521`、`cloudcli/src/modules/chat/utils/executionProcess.ts`、`cloudcli/CONTEXT.md`。
- **Chat/终端是两套独立通道**：`/ws`（chat）与 `/shell`（node-pty）分开；终端恢复靠 CLI `--resume/--session` 拼命令，**没有**「终端会话以 chat 视图呈现/无缝切换」，也没有会话内换 provider（`sessions.provider NOT NULL` 单列）。证据 `cloudcli/server/modules/websocket/services/shell-websocket.service.ts`、`cloudcli/server/modules/database/schema.ts:198`。

**抽象差异一句话**：Orca 是「provider 原始事件 → 统一带身份/生命周期的 timeline event → 装配器落自有 journal → UI 读 journal」；CloudCLI 是「provider 原始事件 → 扁平 NormalizedMessage → 内存 overlay + provider JSONL → 客户端投影出 Segment」。

## 可借鉴清单

| 功能点 | Orca 做法 | CloudCLI 价值 | 落地成本 | 优先级 |
|---|---|---|---|---|
| 统一 timeline 事件契约（turn/item open-update-close） | ProviderTimelineEvent + assembler 独占生命周期 | 替代客户端推断配对，修 tool 结果乱序/丢帧 | 高 | P1 |
| 结构化会话适配器契约 + capability 校验 | StructuredAgentSessionAdapter + registry | 新 provider 接入有统一 checklist，杜绝假能力 | 中 | P1 |
| 自有 append-only journal | SQLite/WAL、版本化、bounded payload | 摆脱「只信 provider JSONL」、崩溃可恢复、跨端一致 | 高 | P1 |
| 未知 provider 帧兜底行 | `provider.frame` 有界 fallback | 新 CLI 版本不再静默丢事件 | 低 | P0 |
| 终端 chat + PTY 发送可靠性 | 串行化 clear/body/Enter、粘贴确认 | 现有 `/shell` 可直接复用，防输入粘连 | 低 | P1 |
| Chat↔终端继续/切换 | 复制对话到新形态，不原地转换 | 补「终端里继续」闭环 | 中 | P1 |
| 会话内换 harness | provider switch + 预算上下文 handoff | 跨 Claude/Codex 续聊 | 高 | P2 |
| ACP 泛化多 CLI + dialect 层 | 18 dialect + 共享 server pool | 低成本扩大量 CLI | 高 | P2 |
| 恢复胶囊/重启续跑 | recovery capsule + relay 保活 | 服务重启不丢正在跑的 turn | 中 | P1 |
| 会话全文搜索索引 | 自有索引 + cursor 分页 | 弱，已有雏形可增强 | 中 | P2 |

## 落地前提与风险

- **迁移成本**：CloudCLI 目前真值是 provider JSONL，引入自有 journal 要做「双写 + 对账 + 回填」，否则历史会话断层（参考 Orca 的 `journal-legacy-*` 一整套）。未验证 CloudCLI 是否有迁移计划。
- **Provider 差异不可能完全抹平**：Orca 仍保留 `provider.frame`/dialect 两层补丁，CloudCLI 若强行统一会丢厂商特性（如 Claude 的 AskUserQuestion、Codex 的 goal）。
- **UI 改动大**：客户端 `useChatRealtimeHandlers`/`normalizedToChatMessages`/`executionProcess` 是一体化推断链，换成服务端 timeline 需重写投影层，注意分页/懒加载/滚动不回归（`cloudcli/docs/architecture/04...` 已锁定大量不变量）。
- **终端 chat 的语义边界**：scrape 只能近似，必须保留「结构化优先、transcript 次之、scrape 兜底」的优先级（Orca `NATIVE_CHAT_SOURCES`）。

## 一句话结论

Orca 的核心可借鉴点是**把 provider 适配收敛成「统一事件契约 + 装配器 + 自有 journal」**，而 CloudCLI 目前是「扁平帧 + 客户端投影 + 依赖 provider 文件」；优先补「未知帧兜底 + 适配器契约 + journal」三件，投入产出比最高。
