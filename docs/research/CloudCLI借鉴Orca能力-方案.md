# CloudCLI 借鉴 Orca 能力 —— 方案（送审稿）

- 文档日期：2026-12-05（v1.1 同日合并 T3 Code 调研）
- 调研对象：`stablyai/orca` v1.4.214（commit `9ee827a2`，浅克隆，2026-12-04 拉取）
- 目标项目：CloudCLI（`@cloudcli-ai/cloudcli` v1.37.11）
- 文档状态：**待审批**。本文件面向审阅者，自包含；证据细节见文末附录与 `orca-borrowing-evidence/`。
- **修订记录**：2026-12-05 v1.1 合并 `pingdotgg/t3code`（commit `b992c196`）调研。新增工作项、对本文既有结论的修正与明确不做项统一收在 **§11**；T3 侧完整论证见 `CloudCLI借鉴T3Code能力-方案.md` 与 `t3code-borrowing-evidence/01–06`。

---

## 0. 给审阅者的阅读指引

请按以下顺序判断，任何一项不成立都请直接驳回并说明理由：

1. **假设是否成立**（§2）—— 两边架构假设不同，若假设错，后续方案全错。
2. **证据是否充分**（§3 + 附录）—— 每条「CloudCLI 缺什么」都应能在仓库里复查。
3. **优先级是否合理**（§4、§5）—— 尤其「安全前置、编排是否本期做」两个决策。
4. **是否过度设计**（§6）—— 明确列出了不建议做的项，请确认没有遗漏「该砍的」。
5. **开放决策点**（§7）—— 这几项需要产品/架构负责人拍板，不是技术能单方面决定的。

---

## 1. 背景与目标

### 1.1 背景

Orca 是一个高活跃度的开源「并行 agent 开发 IDE」（Electron + React Native + 远程运行时，15 万星），核心能力是多 agent 编排、多机执行、多端协同。CloudCLI 是基于 Claude Code CLI 的 Web UI（Express + React + Electron + Capacitor），已有较成熟的会话流式、Provider 适配、worktree、定时任务与移动端增强。

本次调研目标是：**识别 Orca 中哪些能力/抽象值得 CloudCLI 借鉴，给出可审批、可执行、可验收的方案**。

### 1.2 目标

- 补齐 CloudCLI 在**安全基线、编排、会话事件抽象、工程护栏**四方面的短板。
- 保持 CloudCLI 现有架构假设（服务端为真值、多用户 Web、薄客户端），不因借鉴而推翻。
- 给出分阶段、可独立交付的路线，每项有验收标准。

### 1.3 非目标

- 不重写 CloudCLI 的 UI 框架、状态层或移动端形态。
- 不追求与 Orca 功能一一对齐。
- 不在本方案内承诺具体排期（只给相对阶段与依赖）。

---

## 2. 关键假设与架构差异（审阅重点）

| 维度 | Orca | CloudCLI | 对借鉴的影响 |
|---|---|---|---|
| 真值源 | 桌面/服务端进程，单机单用户 | 服务端 SQLite，多用户 Web | 账号、密钥、配对方案不可直搬 |
| 客户端 | Electron + RN 原生 App + Web | 同源 Web App + Capacitor 薄壳 | 不换移动端形态 |
| 执行宿主 | 本地 / SSH / Remote Server / 每 worktree 云 VM | 本机 `cross-spawn` + 内存 PTY | 远程能力需先补权限模型 |
| 会话持久化 | 自有 append-only journal | provider JSONL + 内存 overlay | journal 迁移需双写对账 |
| 插件隔离 | 进程隔离 + 能力声明 + 同意指纹 | 同用户子进程，最小环境变量 | 只加能力声明等于纸面安全 |

**结论性假设**：

- A1：CloudCLI 的「服务端为真值 + 多用户」是**不可动摇**的产品前提。
- A2：Orca 的编排状态机、事件契约、工程闸门与宿主抽象**与产品形态无关**，可以移植。
- A3：远程执行（SSH/云 VM）在 CloudCLI 的产品路线中**尚未确定**；若不在路线内，安全项紧迫度可降一档（见 §7-D4）。
- A4：CloudCLI 未来会增加用户/租户；插件与账号方案按多用户设计，而非单机。

> 若 A3/A4 不成立，请审阅者明确指出，§4 的优先级需重排。

---

## 3. 现状证据（CloudCLI 缺什么）

以下均为仓库内可复查的事实，路径相对 CloudCLI 根目录。

### 3.1 安全基线

| 事实 | 证据 |
|---|---|
| API key 与用户凭证明文存 SQLite | `server/modules/database/schema.ts`（`api_keys`、`user_credentials.credential_value`）、`server/modules/database/repositories/api-keys.ts` |
| 单一 7 天 JWT，半程自动续期；logout 不失效 | `server/modules/auth/**`（`expiresIn: '7d'`）；`auth.service.ts` 注销仅记审计 |
| CORS 全开、默认监听 `0.0.0.0`、无登录限流、无内置 TLS | `server/index.ts`（`cors()`、`SERVER_PORT=3001`、`HOST=0.0.0.0`）；TLS 依赖外部 nginx（`docs/nginx-subpath-template.conf`） |
| 插件与 daemon 同用户、继承 HOME、无沙箱 | `server/modules/plugins/plugin-process.service.ts` |

### 3.2 编排

| 事实 | 证据 |
|---|---|
| 数据库无 tasks/dispatch/worker/message 表 | `server/modules/database/schema.ts` 仅 projects/sessions/scheduled_tasks |
| worktree 只是 Git 面板 CRUD，不绑定 agent | `server/modules/worktrees/services/worktree-*.service.ts`；`src/modules/git-panel/worktrees/WorktreesView.tsx` |
| Task Master 仅探测外部 MCP、只读看板 | `server/modules/taskmaster/taskmaster.service.ts`；`src/modules/task-master/context/TaskMasterContext.tsx` |
| 定时任务单发、每轮新会话、无依赖/汇总/重派 | `server/modules/scheduled-tasks/services/scheduled-task-dispatcher.service.ts`（`MAX_CONCURRENT_RUNS=2`） |
| Agent API 完成后在主 checkout 建分支/PR，多并发会踩文件 | `server/modules/agent/agent.routes.ts` |
| 已有并发会话与 Agent API 执行原语 | `server/modules/websocket/services/chat-run-registry.service.ts`、`agent.routes.ts` |

### 3.3 会话事件与持久化

| 事实 | 证据 |
|---|---|
| 扁平 17 种 `MessageKind`，无 item 生命周期 | `server/shared/types.ts` |
| turn 归属、tool 配对、子 agent 折叠在客户端推断 | `docs/architecture/02-realtime-stream.md` |
| 无服务端消息 journal；真值是 provider JSONL | `server/modules/database/schema.ts`；`docs/architecture/04-message-store-and-lazy-loading.md` |
| live run 仅内存，上限 5000 条、完成保留 5 分钟 | `server/modules/websocket/services/chat-run-registry.service.ts` |
| 未知 provider 事件无兜底 | 无对应处理（见附录 02） |
| Chat 与终端是两套独立通道，无无缝切换 | `/ws` 与 `/shell` 分离；`sessions.provider NOT NULL` |

### 3.4 工程护栏

| 事实 | 证据 |
|---|---|
| 无 `pull_request` 触发的 CI | `.github/workflows/` 7 个文件均为 `workflow_dispatch`/`push: electron-app`/`release` |
| lint/单测不进 CI | `typecheck` 仅在桌面打包流程 |
| 无改动范围闸门 | 仅 `lint-staged` 裸 oxlint |
| 无行数预算 | `src/modules/chat/hooks/useChatSessionState.ts` 2902 行、`useChatComposerState.ts` 2112 行、`src/shared/types.ts` 2894 行 |
| 无渲染/性能 lint、无 golden E2E | `.oxlintrc.json` 无 selector 规则；`tests/` 仅 fixture 级 |

### 3.5 多端与注意力

| 事实 | 证据 |
|---|---|
| 注意力状态仅前端 `useState`，不跨设备 | `src/shared/types.ts`（`action/notice/notice-seen`）；`src/modules/project-workspace/hooks/useProjectsState.ts` |
| Electron tray 无未读角标 | `electron/desktopWindow.js` |
| 无入站 webhook（仅出站） | `server/modules/notifications/services/webhook-notifications.service.ts` 注释明确 Outbound |
| 无设备配对/撤销，仅单一 JWT | grep `pairing|qrcode` 无实现 |

### 3.6 CloudCLI 已做得好（不应改）

- 模块边界：`.oxlintrc.json` 用 `eslint-plugin-boundaries` 强制 barrel 出口。
- 会话状态：`src/modules/chat/hooks/useSessionStore.ts` 的 `ref(Map)+notify` 已等价 Orca 的固定订阅思想。
- 架构文档：`docs/architecture/01–06` 有流程图、不变量与症状索引。
- 移动端：Capacitor 薄客户端 + Live Activity / 会话恢复，维护成本低于 Orca 的 RN 双端。

---

## 4. 方案总览

按「依赖顺序」分 5 个工作包，A 是一切的前提。v1.1 由 T3 调研新增的 C4–C8、D4–D6 见 **§11.1**，按工作包归属并入，不改变「A 为先」的依赖关系。

| 工作包 | 内容 | 优先级 | 依赖 |
|---|---|---|---|
| **A 安全与地基** | 凭证加密、设备级鉴权+来源准入、PTY 守护进程化、PR CI | P0 | 无 |
| **B 编排** | Task/Dispatch/DAG、worker worktree、双 ID、决策门、WorkerDock | P0/P1 | A2、A3 |
| **C 会话事件** | 未知帧兜底、统一事件契约、自有 journal | P0/P1 | 无（C1 可独立） |
| **D 多端与入口** | 跨端注意力、Tray 角标、入站 webhook、技能/插件模型 | P0/P1/P2 | A2 |
| **E 远程宿主** | SSH 自举、端口转发、云 VM 生命周期 | P2 | A2、A3 |

---

## 5. 工作项详述

### A1. 凭证加密迁移（P0）

**问题**：API key 与用户凭证明文落库，备份/日志/只读泄露即凭据泄露。

**方案**：

1. 引入应用层加密：`credential_value`、`api_keys.key` 改为密文 + 版本号 + nonce。
2. 主密钥来源（三选一，见 §7-D3）：OS keychain（单机部署）/ 部署时注入的主密钥文件（容器）/ 外部 KMS（多租户）。
3. 读路径兼容：密文前缀标识版本；启动时一次性迁移存量明文，迁移失败不启动（禁止静默降级）。
4. 密钥轮换：双密钥并行解密期 + 重加密任务。

**Orca 参考**：`src/main/credentials/encrypted-api-key-file-store.ts`（OS keychain / DPAPI / SafeStorage，失败拒绝写入）。

**改动面**：`server/modules/database/repositories/api-keys.ts`、`server/modules/auth/**`、`server/modules/providers/**`（读取处）、迁移脚本。

**验收**：`sqlite3` 直查不再出现明文；旧数据启动后自动迁移且登录/调用 provider 正常；无主密钥时拒绝启动而非降级。

**成本**：中。**风险**：存量数据不可逆迁移需先备份；多用户下必须按用户派生密钥。

---

### A2. 设备级可撤销鉴权 + 来源准入 + 传输安全（P0）

**问题**：单一 7 天 JWT、CORS 全开、无限流、无 TLS、无设备撤销；一旦拿到 token 即长期访问。

**方案**：

1. **设备模型**：`devices` 表（deviceId、tokenHash、scope、credentialRevision、parentDeviceId、lastSeen、revokedAt）；token 只存 SHA-256；签发走配对流程（二维码/深链）。
2. **scope 分级**：`workspace`（默认）/ `desktop-control` / `accounts-admin` / `host-admin` / `pairing-admin`；配对客户端默认只拿 workspace。
3. **撤销**：任一设备撤销即失效；`credentialRevision` 变更使全部旧 token 失效。
4. **来源准入**：TCP accept 阶段拒绝非 loopback/私网/尾网来源，公网必须显式开关。
5. **传输**：内置 TLS 或强制「仅反代 + 反代侧 TLS」并在文档中锁定；CORS 收紧为白名单。
6. **登录限流**：按 IP + 账号双维度，失败退避。

**Orca 参考**：`src/main/runtime/rpc/server/pairing/device-entry.ts`、`src/main/runtime/rpc/transports/websocket/source-admission/ws-network-source-guard.ts`、`src/main/runtime/rpc/callers/rpc-method-permission.ts`。

**验收**：撤销某设备后其既有 token 立即 401；公网来源默认被拒；无设备 token 无法访问 `/ws`；限流触发返回 429 且不泄露账号是否存在。

**成本**：中。**风险**：与现有 web 单页登录态耦合，需保留向后兼容期。

---

### A3. PTY 守护进程化（P0）

**问题**：`ptySessionsMap` 在服务进程内存，进程一退终端全丢，30 分钟无连接即杀；这是「重启丢会话」和一切远程执行的地基。

**方案**：

1. 抽出独立终端守护进程（daemon），持有 PTY 与租约（lease），Web 服务仅作控制面。
2. 服务重启/升级不杀 daemon；客户端重连按 sessionId 重挂。
3. 断连不立即杀，租约到期再回收（可配置，默认有限值，禁止无限持有）。
4. 终端资源上限（cgroup/systemd `MemoryMax`），防单会话 OOM 拖垮整机。

**Orca 参考**：`src/main/ssh/legacy-relay/README.md`（PTY lease）、`src/main/daemon/AGENTS.md`（守护端点接管不变量）、`src/shared/remote-runtime/serve-supervisor/**`。

**改动面**：`server/modules/websocket/services/shell-websocket.service.ts`、新增 `server/modules/pty-daemon/`、启动脚本与 systemd/docker 配置。

**验收**：`kill` Web 服务后重启，原终端仍在且可继续输入；daemon 崩溃不影响 Web 服务，客户端看到「终端已断开」而非白屏；单会话内存超限被杀且不影响其他会话。

**成本**：中。**风险**：daemon 与主服务的版本协商；两套进程的日志/健康检查。

---

### A4. PR CI + 改动范围闸门（P0）

**问题**：没有 PR CI，agent 改坏只能靠人工发现；560+ 测试文件全量跑太慢，导致干脆不跑。

**方案**（分两步，第一步必须独立完成）：

1. **最小 PR CI**：`pull_request` 触发 → `typecheck`（client/server）+ `lint` + 单元测试（client/server 两 job，带缓存）。
2. **改动范围闸门**：`git diff --name-only` → 路径 glob → 选择要跑的检查与测试；带 pass 缓存；只跑「导入了改动文件的测试」；只打印失败。

**Orca 参考**：`.github/workflows/pr.yml`、`config/scripts/preflight/changed-checks/check-changed.mjs`。

**验收**：任意 PR 必须绿才能合；改 `server/` 只跑 server 相关测试；改动不相关时检查时间 < 基线。

**成本**：低（第一步仅 workflow 文件）/ 中（第二步）。**风险**：CI 分钟数；Windows/macOS runner 成本。

---

### B1. 编排状态机（P0/P1）

**问题**：无编排层，Task Master 是只读看板，定时任务单发无依赖，无法「一个任务拆成多个并行工作」。

**方案（最小闭环，不含花活）**：

1. 新增表：`runs`、`tasks`（`deps`、`parent_id`、6 态）、`dispatches`（assignee、launchToken、depth、retryOf）、`messages`（worker_done/escalation/decision_gate 等）。
2. 状态机：`pending → ready → dispatched → completed/failed/blocked`；任务完成事务内提升子任务。
3. 收敛判定：pending/ready/dispatched/blocked 全为 0 才结束；显式识别「无活跃任务但仍有 blocked」的死锁。
4. 并发上限（默认 4）与轮询间隔可配。

**Orca 参考**：`src/main/runtime/orchestration/db/schema/create-core-tables-sql.ts`、`coordinator/coordinator.ts`、`coordinator/coordinator-dag-convergence.ts`、`db/tasks/task-store.ts`。

**验收**：给定 A→B→C 依赖，B/C 仅在 A 完成后派发；一个任务失败时下游标 blocked 而非静默完成；进程重启后从表中恢复未完成 dispatch。

**成本**：中。**风险**：与现有 scheduled-tasks 概念重叠，需明确取代/共存关系。

---

### B2. 每 worker 独立 worktree + 隔离绑定（P0）

**问题**：Agent API 在主 checkout 上跑、完成后才建分支，多 agent 并发会互相踩文件。

**方案**：

1. 派发前先 `worktree create`，以该路径作为 agent 的 cwd。
2. worktree 支持 `start-from`（分支/commit/远端分支）与 setup 脚本；`.worktreeinclude` 拷贝 `.env` 等未跟踪文件；共享目录链接 `node_modules`。
3. 完成后按现有 `worktree-merge.service.ts` 语义合并；冲突则整体 abort 并回传路径（**不引入自动解冲突**）。
4. 基线漂移拒派：落后超过阈值（默认 20 提交）拒绝派发，允许显式 `allow-stale-base` 逃生。

**Orca 参考**：`docs/site/content/docs/model/worktrees.mdx`、`src/main/workspace-hooks/hooks.ts`、`src/main/git/worktrees/content-paths/worktree-include-file.ts`、`coordinator/dispatch/coordinator-stale-base-flag.ts`。

**验收**：两个 worker 同时改同一文件不互相影响；合并冲突时人工可见且工作区不被污染；`.env` 正确带入新 worktree。

**成本**：中。**风险**：磁盘占用与 GC；多 worktree 的依赖安装时间。

---

### B3. 完成权威与失控防护（P1）

| 机制 | 方案 | Orca 参考 |
|---|---|---|
| 双 ID 完成权威 | `worker_done` 必须带 taskId+dispatchId；发送后回读确认，未确认则同 requestId 重发 | `workers/lifecycle/lifecycle-reconciliation.ts`、`orchestration-worker-settlement.ts` |
| 注入式 worker 契约 | 首条 prompt 写明 taskId/dispatchId、ask、escalation、worker_done 格式 | `workers/launch/worker-dispatch-preamble.ts` |
| escalation 熔断 | 校验发送者确实拥有该 Task，否则拒绝并置 failed | `coordinator/escalation/coordinator-escalation-triage.ts` |
| 决策门 | 建 gate 后强制 blocked，仅人工 resolve 解锁 | `coordinator/decision-gates/coordinator-decision-gates.ts` |
| 嵌套深度上限 | 默认 4，仅管理端可调，worker 不能自抬 | `src/shared/orchestration/workers/nested-worker-depth.ts` |

**验收**：重复 worker_done 不产生重复完成；非归属 worker 的 escalation 被拒；嵌套超限时拒绝派发。

**成本**：低–中。**风险**：CloudCLI 无 PTY 屏幕可读，完成信号必须靠结构化回调或约定标记（见 §6 风险 R3）。

---

### B4. WorkerDock 可观测 UI（P1）

**方案**：会话侧栏/状态条展示 worker 列表与状态（starting/running/waiting/saving/failed/needs-you/idle/coordinator），可停止，仅 `needs-you` 打扰人。

**Orca 参考**：`src/shared/orchestration/dock/worker-dock.ts`、`src/shared/orchestration/fleet/orchestration-fleet-projection.ts`、`src/shared/orchestration/workers/dispatched-worker-attention.ts`。

**验收**：并行 worker 状态实时可见；worker 完成不弹通知，停在权限提示才弹。

**成本**：中。**风险**：前端实时更新与现有 WS 广播的整合。

---

### C1. 未知 provider 事件兜底（P0，可独立先行）

**问题**：provider 版本升级吐未知事件时静默丢弃，UI 少内容且难排查。

**方案**：事件进入 pipeline 时，未知帧落一条 `provider.frame` 兜底行（有界：截断 payload、保留类型与摘要、可折叠），并计数上报。

**Orca 参考**：`src/main/native-chat/agent-session-timeline/provider-timeline-event.ts`（`provider.frame`）、`provider-timeline-assembler.ts`。

**验收**：模拟未知事件类型，UI 出现兜底行而非丢帧；日志可统计未知帧类型与次数。

**成本**：低。**风险**：兜底行可能污染对话；需默认折叠。

---

### C2. 统一事件契约 + 适配器注册（P1）

**问题**：17 种扁平 kind、客户端推断生命周期，是 tool 配对/子 agent 折叠/乱序问题反复出现的根因。

**方案**：

1. 定义 `ProviderTimelineEvent`：`turn.open/close`、`item.open/update/close`、`text.delta(channel)`、`request.*`、`context.usage`、`session.ended`。
2. 服务端 `Assembler` 独占生命周期：turn 归属、去重、settled 不回退。
3. `StructuredAgentSessionAdapter` 契约 + registry：声明了 capability 就必须有对应方法，注册时校验。
4. 各 provider 先做适配层（Claude SDK / Codex app-server / 其余走统一 dialect），**不追求一次抹平**。

**Orca 参考**：`src/main/native-chat/agent-session-wire/providers/structured-agent-session-adapter.ts`、`agent-session-timeline/provider-timeline-assembler.ts`、`src/main/acp/timeline/acp-timeline-translator.ts`。

**验收**：新增一个 provider 不改 UI、只实现适配器；tool 调用与结果 100% 配对；未知帧走 C1 兜底。

**成本**：高。**风险**：客户端投影层需重写，可能回归分页/懒加载/滚动不变量（`docs/architecture/04` 已锁定）。

---

### C3. 自有 append-only journal（P1，高成本）

**问题**：真值依赖 provider JSONL，跨端不一致、崩溃难恢复、重放能力弱。

**方案**：SQLite append-only 行 + schema version + 读时 upcaster；bounded payload（head + byteLength + digest）；装配器唯一写入口。**必须双写 + 对账 + 回填**，与 provider JSONL 并行运行一段时间后再切换。

**Orca 参考**：`src/main/native-chat/agent-session-journal/journal-store.ts`、`journal-domain-schema.ts`。

**验收**：断网/重启后会话可完整重放；跨端读取一致；与 provider 文件对账差异有告警。

**成本**：高。**风险**：迁移期双写一致性；存储增长。

---

### D1. 跨端注意力闭环 + Tray/Dock 角标（P0）

**问题**：注意力只在单机前端 `useState`，手机与桌面重复提醒；桌面常驻时看不到「需要你」。

**方案**：

1. 服务端存 attention/read 状态（按用户 + workspace + session），跨设备同步。
2. 客户端定时上报「在屏 workspace/tab」→ 服务端据此抑制已读。
3. Tray 图标叠未读点，Dock 角标显示 needs-you 数。
4. 仅 `needs-you` 类事件推送，完成类默认不打扰。

**Orca 参考**：`src/renderer/src/attention/agent-attention-policy.ts`、`client-workspace-view-report.ts`、`src/main/tray/tray-attention-icon.ts`。

**验收**：手机前台查看会话后桌面角标清零；桌面在屏时手机不推送；角标数等于未处理 needs-you 数。

**成本**：中。**风险**：多客户端时钟/竞态；离线时状态合并。

---

### D2. 入站 webhook 派活（P1）

**方案**：webhook 端点 → 签名校验 → 事件落 ledger → 与定时任务同一触发路径启动会话；重放保护、并发上限、去重键。

**Orca 参考**：`src/main/webhooks/webhook-host-service.ts`、`webhook-call-runs.ts`。

**验收**：伪造签名被拒；同一事件重复投递只执行一次；并发超限返回明确错误。

**成本**：中。**风险**：与现有出站 webhook 命名冲突，需区分。

---

### D3. 技能三层 / 插件能力模型 / 多账号 / 限流面板（P1–P2）

| 子项 | 方案摘要 | 优先级 | 成本 |
|---|---|---|---|
| 技能三层 | canonical `.agents/skills` + 各 CLI 别名；桩装进 agent 根，全文按版本拉取 | P1 | 中 |
| 插件能力声明 | 封闭能力枚举 + 同意指纹（能力变化需重新同意）；**先有进程隔离再宣称安全** | P0/P1 | 中 |
| 多账号 | 每账号独立 config/home + 运行中切换策略（需真实重登） | P1 | 高 |
| 限流/用量面板 | 多 provider reader、被观看才轮询、状态栏 chip | P1 | 中 |

**Orca 参考**：`src/shared/plugins/capabilities/plugin-capabilities.ts`、`src/shared/skills/installation/skill-install-providers.ts`、`src/main/claude-accounts/service.ts`、`src/main/rate-limits/providers/`。

---

### E. 远程宿主（P2，依赖 A2/A3）

| 子项 | 方案摘要 | Orca 参考 |
|---|---|---|
| SSH 自举 | 用户目录安装版本化槽位、安装锁、sha256、回滚、GC；禁转发回退 stdio | `src/main/ssh/host-server/ssh-host-server-on-connect.ts`、`src/main/managed-server/install/` |
| 端口转发 | `/proc/net/tcp` 探测监听端口 + forward manager，只绑 loopback | `src/main/ssh/port-forwarding/ssh-port-forward.ts`、`src/main/ports/linux-proc-net-tcp-rows.ts` |
| 云 VM 生命周期 | `create/suspend/resume/destroy` recipe，返回 server 或 ssh 连接 | `src/shared/remote-runtime/ephemeral-vm-recipes/`、`src/main/ephemeral-vm/runtime-service.ts` |

**验收**：远程主机断线重连后 agent 继续；端口预览仅本机可访问；VM 挂起后不会被后台登录唤醒。

**成本**：高。**风险**：等同服务账号 RCE，必须在 A2 完成后才开放。

---

## 6. 明确不做（Out of Scope）

| 不做项 | 理由 |
|---|---|
| 用 zustand 重写状态层 | 现有 `ref(Map)+notify` 已等价 Orca 思想，重写会丢既有不变量 |
| 一次搬 39 个 ratchet | 每个绑定历史 bug 与豁免，先做 2–3 个并写清原因 |
| 换移动端为 RN | Capacitor + 原生增强维护成本更低，缺的是同步语义不是 UI |
| 直搬桌面为真值的 relay/配对拓扑 | 与「服务端为真值」冲突 |
| 引入 React Compiler | React 18 现状，收益不确定 |
| 自动解合并冲突 | Orca 也只做「拒派 + 人工合并」，自动解冲突风险高 |
| 跳过 A2 直接做远程/云 VM | 会形成长期 RCE 暴露面 |

---

## 7. 开放决策点（需审批拍板）

| 编号 | 决策 | 选项 | 建议 |
|---|---|---|---|
| D1 | 编排是否本期做 | ① 本期只做 worktree 绑定 ② 做最小编排闭环（B1+B2+B3） | 若目标含「并行多 agent」，选②；否则① |
| D2 | 事件模型是否重构 | ① 只做 C1 未知帧兜底 ② C1+C2 统一契约 ③ 全量含 C3 journal | 先①（1 周内），C2 视 tool 配对问题复发频率决定 |
| D3 | 加密主密钥托管 | ① OS keychain ② 部署注入主密钥文件 ③ 外部 KMS | 单机/容器部署选②，多租户选③ |
| D4 | 远程执行是否在路线内 | ① 是 ② 否/暂缓 | 决定 A2 的紧迫度与 E 包取舍 |
| D5 | 多用户/多租户是否成立 | ① 是 ② 单用户自托管为主 | 影响插件能力模型、账号方案与加密粒度 |

---

## 8. 分期与依赖

```text title=分期路线
阶段 1（2–3 周，低风险）
  A1 凭证加密
  A4 最小 PR CI（第一步）
  C1 未知帧兜底
  D1 Tray/Dock 角标（不含跨端同步）

阶段 2（1–2 月，地基 + 最大缺口）
  A2 设备级鉴权 + 来源准入
  A3 PTY 守护进程化
  A4 改动范围闸门
  D1 跨端注意力同步
  B1/B2/B3 编排最小闭环（若 D1 决策为是）

阶段 3（按需，依赖前两阶段）
  C2 统一事件契约 → C3 journal
  D2 入站 webhook
  D3 技能/插件/账号/限流
  E 远程宿主
```

依赖关系：`A2 → B*`、`A3 → B2`、`A2 → D1 跨端`、`A2+A3 → E`。**A1/A4/C1/D1(角标) 无依赖，可立即开始。**

---

## 9. 风险登记

| 编号 | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R1 | 安全项被当「非功能需求」延后，远程执行先上 | 长期 RCE | 在路线中把 A2 设为 E 的硬前置 |
| R2 | journal/事件重构回归分页/滚动不变量 | 核心体验退化 | 先 C1，C2/C3 分步；以 `docs/architecture/04` 为验收基准 |
| R3 | CloudCLI 无 PTY 屏幕可读，worker 完成信号不可靠 | 编排卡死 | 结构化回调 + 双 ID + 超时兜底，不依赖屏幕 |
| R4 | 多 worktree 磁盘/依赖成本 | 开发机压力 | `.worktreeinclude` + 共享 `node_modules` + GC |
| R5 | 插件「能力声明」被误当安全边界 | 纸面安全 | 明确：先进程隔离，再谈能力 |
| R6 | 存量明文迁移失败导致不可用 | 数据事故 | 迁移前自动备份；失败拒绝启动并保留回滚脚本 |

---

## 10. 验收总则

- 每项工作必须有**可复现的验证手段**（命令、测试、UI 断言），不接受「代码写完了」。
- 安全项验收必须包含**攻击视角的负向用例**（无 token、旧 token、公网来源、伪造签名）。
- 编排项验收必须包含**故障用例**（重复完成、worker 崩溃、进程重启、依赖死锁）。
- 分期交付，每阶段结束可独立评审，不要求一次全绿。

---

## 附录

### 附录 A：6 个维度的调研报告

完整报告在 `docs/research/orca-borrowing-evidence/`：

| 文件 | 维度 | 核心结论 |
|---|---|---|
| `01-orchestration.md` | Agent 编排与多 agent 协作 | 最大缺口；价值在状态机 + worktree 隔离 + 双 ID |
| `02-runtime.md` | 会话运行时与 Provider 适配 | 差异在事件契约 + 自有 journal；C1 性价比最高 |
| `03-remote.md` | 远程主机与云端执行 | 先 PTY daemon + 设备鉴权 + 来源准入 |
| `04-multi-device.md` | 移动端与多端协同 | 不换形态；补注意力闭环与入站入口 |
| `05-ecosystem.md` | 技能/插件/自动化/账号 | 凭证明文是 P0；能力模型需多用户设计 |
| `06-frontend-engineering.md` | 前端架构与工程护栏 | 前端核心已学到；缺 CI 与只缩基线机制 |

### 附录 B：关键证据文件（Orca 侧）

- 编排：`src/main/runtime/orchestration/{coordinator,db,dispatch,workers}/`
- 事件：`src/main/native-chat/agent-session-timeline/`
- 远程：`src/main/ssh/`、`src/main/managed-server/`、`src/main/runtime/rpc/`
- 多端：`mobile/src/`、`src/renderer/src/attention/`
- 生态：`src/shared/plugins/`、`src/main/accounts/`、`src/main/rate-limits/`
- 工程：`config/scripts/preflight/changed-checks/`、`config/scripts/static-analysis/ratchets/`

### 附录 C：调研方法与局限

- 方法：6 个独立只读 agent 按维度并行调研，每个结论要求文件路径证据；主笔做交叉核对。
- 局限：浅克隆（无 git 历史）可能遗漏演进背景；未读 Orca 的 `native/`、`mobile/` 全部实现；CloudCLI 是否存在未公开的迁移计划未验证。
- 快照时间：2026-12-05。Orca 为 v1.4.214，CloudCLI 为 v1.37.11。

---

## 11. T3 Code 调研补充（v1.1 新增）

> T3 Code 与 CloudCLI 是同一产品形态（Node 服务端包住 CLI + 三端展示），因此它补的是「Orca 没覆盖、但 CloudCLI 当下就能用」的项。本节只写**结论与落点**，完整论证见 `CloudCLI借鉴T3Code能力-方案.md` 与 `t3code-borrowing-evidence/01–06`。

### 11.1 新增工作项（Orca 方案原未覆盖）

| 编号 | 工作项 | 优先级 | 成本 | 归属 | 一句话 |
|---|---|---|---|---|---|
| C4 | 协议版本 + 环境描述符 + 能力表 | P0 | 低 | C 包 | `GET /api/environment` 返回版本/能力；WS 版本不匹配回 426，而非静默半功能 |
| C5 | 统一 wire 契约 | P0 | 中 | C 包 | `NormalizedMessage` 现两侧各写一份、`ServerEvent` 的 `kind` 无类型；收敛到 `shared/contracts/` 单点 + 边界校验 |
| C6 | 显式续传契约 | P1 | 中 | C 包 | `lastSeq` 续不上时返回 `snapshot_required`，禁止静默少发；部分快照不得触发本地删除 |
| C7 | 连接监督者 | P1 | 低–中 | D 包 | 全仓单一重连 owner；先探测后替换；socket OPEN ≠ 数据新鲜；不自动重放写操作 |
| C8 | 服务端派发策略 | P0 | 低 | C 包 | provider 能力从「UI 特性表」升级为服务端命令策略：注入运行中 turn / 排队 / 重启 / 拒绝 |
| D4 | 移动审批交互模型 | P1 | 中 | D 包 | provider 给 `options[]`/warning/`responseCapability`；不能答时禁用并说明；发送时待审批按明确策略处理 |
| D5 | 分阶段连接诊断 | P1 | 低 | D 包 | 本机网络 → DNS/TLS → 可达性 → 认证 → WS 握手 → ready，只报第一失败段 |
| D6 | 定时任务补强 | P1 | 低 | D 包 | `threadMode`（new/continue/fresh）、错过补跑去重、任务不并行两轮 |

### 11.2 对已有工作项的增强

| 原项 | 增强内容 | 依据 |
|---|---|---|
| A1 凭证加密 | 加密之外再加**凭据引用化**：配置/API/日志/transcript 只出现 `{provider, reference}` 或一次性 ref，值不进模型上下文。引用化补暴露面，不替代加密 | T3 `secretReference.ts`、`SecretRequests.ts` |
| A2 设备鉴权 | 补充具体 TTL 与流程：配对链接 5 分钟、审批码 10 分钟、设备会话 30 天、改密码撤销全部、撤销即断 WS | T3 `PairingGrantStore.ts`、`remote-access.md` |
| B2 worker worktree | 取 T3 的**完整生命周期**：登记 → 失败/取消回滚 → 重启恢复 → 按策略 GC；阶段可观测；`.worktreeinclude` 与 stale-base 仍按 Orca 补 | T3 `ThreadLaunchService.ts`、`WorktreeSetupTracker.ts` |
| D2 入站 webhook | 采用 T3 形状作为第一步：URL token + HMAC + 1 MiB 上限 + 60/min + replay/coalesce 双键去重 + 与定时任务共用启动路径；Orca 的多事件源连接器留后 | T3 `webhookVerification.ts`、`webhookDedupe.ts` |
| D3 技能 | 技能发现已足够（不要反向移植）；补「**禁用某技能**」与「**first-party SKILL.md 交付**」两个缺口 | T3 `docs/user/tools.md`、`skills/t3-workflows` |

### 11.3 对本文既有结论的修正

| 原结论 | 修正 | 理由 |
|---|---|---|
| A4 第二步用「通用 preflight 框架」 | 改用 T3 的**共享映射单脚本**（约 150 行 `check-changed.mjs`，本地与 CI 同源） | 更轻、更防漂移；通用框架对单包项目是过度设计 |
| C1 未知帧落「可见兜底行」 | 改为**三件套**：解码边界吸收 + 每形状一次告警 + 指标 + 可选折叠行 | 纯服务端吸收会让 UI 少内容不可见；纯落行会污染对话 |
| C3 自有 append-only journal（P1 高成本） | **降级为不做**；只借「轮次 settle 屏障」——快照/PR 副作用提交前该轮显示为「仍在保存」 | T3 的事件日志有界、投影不可重建，买到的是读模型与幂等，不是完整重放；迁移会冲撞 `docs/architecture/04` |
| D1 跨端注意力（相位成本高） | **成本下调为中**；补充「完成通知是否默认静音」「角标本客户端/跨端」两个口径必须先拍板 | 相位计算不依赖 relay；CloudCLI 已有服务端已读水位与 WS 广播 |
| 附录 ratchet「先做 2–3 个业务 ratchet」 | 先做**元 ratchet**：`--report-unused-disable-directives` + 抑制必须带理由；业务 ratchet 排后 | 零存量冲击，且让后续所有豁免可审计 |

### 11.4 T3 明确不做（并入本文 §6）

| 不做项 | 理由 |
|---|---|
| 整套事件溯源 / CQRS 投影 / Effect 全栈 | 与 Express + `ws` 冲突，改造面远大于收益 |
| 单 WS 268 方法 RPC / RN 移动端 / relay 作核心 | 形态不同；只借配对与授权语义 |
| 全量 27 种 TurnItem、`provider-acp-registry` 自动下载可执行文件 | 死能力与新增 RCE 面 |

### 11.5 新增决策点（并入 §7）

| 编号 | 决策 | 建议 |
|---|---|---|
| T1 | 先做「协议 + 派发」还是先做「worktree 绑定」 | 协议先行，两者互不阻塞 |
| T2 | 契约先做 WS 帧还是含 REST DTO 全量 | 只做 WS 帧第一批 |
| T3 | item 快照做 6 类还是暂不做 | 做 6 类，兼容追加 |
| T4 | 完成通知是否默认静音 | 与 D1 一起定，二选一 |
| T5 | 角标口径：本客户端 pending / 跨端全局 needs-you | 若跨端，必须基于服务端计数 |
| T6 | 多环境 / 远程预览是否在路线内 | 否则 E 包与多路由条件项全部不做 |

### 11.6 对 §8 分期的影响

- **阶段 1 可提前**：C4 协议版本/能力表、C8 派发策略、C1 三件套、A4 单脚本闸门（均零依赖，1 周内可完成）。
- **阶段 2 新增**：C5 统一 wire 契约、C6 续传契约、D4 移动审批、D5 连接诊断、D6 定时任务补强。
- **阶段 3 删减**：C3 journal 不再作为阶段 3 的储备项。
- 依赖不变：`C5 → C6`、`A2 → D1 跨端`、`B2 → C 文件回退类能力`。

---

## 审阅批注

### WorkBuddy

> 审阅口径：逐工作项给「可行性 / 成本是否可信 / 有无更便宜的替代 / 验收是否可执行」。凡涉及仓库事实的结论都做了抽查（2026-12-05，`open_projects/cloudcli` HEAD 工作区）。

#### 〇、证据抽查（先确认地基）

> [!NOTE] 抽查的 11 条关键事实全部与原文一致，本方案的事实部分**可信度高**。
> - `.github/workflows/` 确为 7 个，无任何 `pull_request` 触发（3 个 desktop 分支构建为 `push: electron-app`，其余 `workflow_dispatch`/`release`）。
> - `expiresIn: '7d'` 在 `server/modules/auth/auth.middleware.ts:112`。
> - `MAX_CONCURRENT_RUNS = 2` 在 `scheduled-task-dispatcher.service.ts:32`。
> - 行数完全对得上：`useChatSessionState.ts` 2902 / `useChatComposerState.ts` 2112 / `src/shared/types.ts` 2894。
> - `MessageKind` 实测 17 个；`ptySessionsMap` + `PTY_SESSION_TIMEOUT = 30 * 60 * 1000` 在位；`chat-run-registry` 的 `5000` / `5 * 60 * 1000` 在位。
> - 唯一一处轻微偏差：测试文件实测 **581** 个（`*.test.ts/tsx/spec.ts`，排除 node_modules），原文写「560+」，不影响结论。

#### 一、A 包（安全地基）

> [!WARNING] **A1 凭证加密：方案漏了「按 key 查找」这条路径，按现方案实施会在运行期炸。**
> `api_keys.api_key TEXT UNIQUE NOT NULL`（`schema.ts:20`），业务上必然存在「拿请求里的 key 反查用户」的读路径。整列改成密文后**这条查找直接失效**——AES-GCM 密文每次不同，不能等值匹配，`idx_api_keys_key` 也失去意义。可行性不受影响，但方案必须显式写成「存 SHA-256 摘要用于查找 + 密文用于回读 + 解耦两张列或加 `key_digest` 列」，否则实施者会照着「改密文 + nonce」写完，登录鉴权全挂。
> 同时建议补两点：① 威胁模型要写清「主密钥与密文同机」时加密只防备份/只读泄露，不防主机沦陷——否则验收「sqlite3 直查无明文」会给人虚假安全感；② R6 的备份只写在风险表里，验收清单里要落成可执行的 `--dry-run` 预检 + 回滚脚本。

> [!CAUTION] **A2 设备鉴权：验收「撤销后既有 token 立即 401」与「保留向后兼容期」互相矛盾。**
> 只要为存量 7 天 JWT 保留兼容（方案 §5 A2 明确要保留兼容期），旧 JWT 就是**无设备绑定的无状态令牌**，服务端没有任何撤销入口。两条同时成立做不到。建议二选一写进方案：① 兼容期只允许旧 token 走「只读 + 禁止 admin scope」，并给一个硬截止日；② 用 `credentialRevision` 做全局版本号，JWT 内嵌版本，改版本即全撤销——这条能同时成立，但要接受一次全量重登。
> 另外三个缺口：**配对二维码的鸡生蛋**（Web 端要登录才看到二维码，而配对的目的就是拿登录态；Orca 是本地桌面进程生成，形态不同，需指定「已登录设备生成 QR 给新设备」的入口）；**反代后来源准入失效**（容器/nginx 后面 accept 阶段看到的是反代 IP，必须显式配 trusted proxy 白名单，否则「公网默认拒绝」在全量部署下变成「全部拒绝」）；**限流内存态**（多实例要落库或引入共享存储，单机方案要写清适用范围）。

> [!WARNING] **A3 PTY 守护进程化：方向对，但成本标注「中」偏乐观，且存在成本低一个数量级的替代。**
> 需要同时解决：跨进程 PTY 所有权与重挂协议、daemon 与主服务的版本协商、两套健康检查、systemd/docker 部署差异，以及**平台矩阵**——`MemoryMax`/cgroup 只在 Linux 生效，而本项目 CI 覆盖 macOS/Windows/Linux 三平台桌面构建（`desktop-*-branch-build.yml`）+ `docker.yml`，方案只写了 Linux 手段。实际落点应是「Linux 用 cgroup，macOS/Windows 退化为进程级 RSS 上限或不做」。
> 更便宜的 80% 方案：把 PTY 换成 `tmux new-session -A`（或 `screen`）包装，重启后按 sessionId 重挂由 tmux 负责，改动只落在 `shell-websocket.service.ts`，不需要新进程、不需要版本协商。daemon 化长期更正确（能做租约、能跨机），建议作为**阶段 2 的可选升级**，先上 tmux 拿到「重启不丢终端」这个主收益。

> [!IMPORTANT] **依赖表里 `A3 → B2` 不成立，建议删掉这条边。**
> B2 要的是「agent 以 worktree 路径为 cwd」，CloudCLI 的 agent 走 provider 子进程 + 结构化会话流，不依赖 PTY。把 A3 设成 B2 的前置会把整个 B 包绑在一个最重的基建上，拖慢最大缺口。真正的 B2 前置是 `worktree-create.service.ts` + `worktree-merge.service.ts`（都已存在）。

> [!TIP] **A4 是本方案可行性最高、投入产出比最好的一项，第一步甚至可以先只做 `typecheck + lint`。**
> 现成脚本齐备：`test`（`tsx --test server/**`）、`test:client`（vitest），Node 22 与现有 workflow 一致。建议第一步先只跑 typecheck（两个 tsconfig）+ oxlint，把单测放在第二个 job 并行并带缓存，避免「560+ 测试全量太慢」这个理由把 PR CI 又拖回「干脆不做」。
> 一个安全提醒：本仓库是 fork（`upstream = siteboon/claudecodeui`），若未来接受上游 PR，**不要用 `pull_request_target` 执行被测代码**，否则等于把仓库 secrets 暴露给外部 PR。

#### 二、B 包（编排）

> [!WARNING] **B1 与现有并发预算是硬冲突，不解决会出「隐性排队」。**
> 编排默认并发 4，而 `scheduled-tasks` 是全局 `MAX_CONCURRENT_RUNS = 2` 的硬上限。两者叠加会出现「编排认为派发了、实际卡在调度器队列里」的假状态。方案只写了「需明确取代/共存关系」在风险栏，建议提到方案正文：**先统一并发预算（单一 owner + 可配总额），再谈编排上限**。
> 建议把 B1 拆两步交付：B1a（`runs/tasks/dispatches/messages` 四表 + 6 态状态机 + 事务内提升子任务）即可独立验收；B1b（DAG 收敛 + 死锁识别 + 重启恢复）后置。B1a 已经能拿到「并行多 agent」的主收益。

> [!TIP] **R3 其实是优势不是风险，建议改写。**
> 原文把「CloudCLI 无 PTY 屏幕可读」描述为完成信号不可靠的风险。实际上 CloudCLI 的 provider 输出是结构化事件（`provider.routes.ts` 已暴露 capabilities），**比 Orca 里部分依赖屏幕状态的路径更可靠**。真正的风险只剩「worker prompt 不守契约时没人兜底」，用「超时 + 显式 failed」即可，不需要屏幕。

> [!TIP] **B2 可行性最高，但有三个必须补的执行细节。**
> ① 现有 `worktree-merge.service.ts` 是「合并语义」，多 worker 并行合并同一基线会互相冲突，需要**合并串行化队列**，否则验收「两个 worker 同时改同一文件不互相影响」只在派发阶段成立、在合并阶段破功。② `node_modules` 共享链接在 Windows 上需 junction、跨盘符不可用，`.worktreeinclude` 的拷贝清单要按平台分支。③ 自动创建后必须有 GC（T3 的生命周期已并入 §11.2，建议把 GC 上限写成验收项，而不仅是风险 R4）。

> [!IMPORTANT] **B3「重复 worker_done 不产生重复完成」必须落到 DB 唯一约束，不能只靠逻辑判重。**
> 幂等重发同时存在多进程/重试竞争，逻辑判重必然有窗口。建议在验收里直接要求：`messages` 表加 `UNIQUE(task_id, dispatch_id, kind)`（`worker_done` 专用），冲突时按已有记录回 ack。这是本项目里最便宜的一条可靠性保障。

> [!NOTE] **B4 注意前端体量：worker dock 状态不要塞进 `useChatSessionState.ts`（已 2902 行）。** 按现有 `.oxlintrc.json` 的 boundaries 出口新建独立模块，状态走 `ref(Map)+notify` 与 `useSessionStore` 同构，避免再造一个 2000 行的 hook。

#### 三、C 包（会话事件）

> [!TIP] **C1 是全方案性价比第一，同意 §11.3 的「三件套」改写；但缺「指标出口」。**
> 现有仓库没有 metrics 设施（无 prometheus/otel 依赖），方案写「计数上报」落地形态未定。建议明确为「结构化日志一行一形状 + 启动时汇总」，或落一张 `provider_unknown_frames` 计数表；否则这条验收无法执行。落点应是 provider adapter 的 decode 边界（`server/modules/providers/services/`），而非 UI 侧过滤。

> [!CAUTION] **C2 的成本「高」仍是低估，建议把验收拆级，否则无法止损。**
> 事实依据：17 种 `MessageKind` 已被前端 switch 消费并被 `docs/architecture/04` 的不变量锁定；`src/shared/types.ts`（2894 行，import React/i18next）与 `server/shared/types.ts`（import `node:http`）是**两个不同世界**，不存在可共用的类型层。替换语义 = 服务端装配器 + 客户端投影 + 分页/懒加载/滚动三套不变量同时改，回归面覆盖整个核心体验。
> 建议方案改成「**投影双读**」而非「替换」：新增 assembler 输出 item 视图，旧 `kind` 由投影生成，前端 barrel 出口与分页契约不变；先只把 `tool_use/tool_result` 配对搬到服务端（当前反复出问题的正是这一处），验证收益后再扩。验收也应分级：「新增 provider 不改 UI」是目标态，不是第一个里程碑的入闸条件。

> [!NOTE] **C3 降级为不做，同意；但正文没同步，存在文档自相矛盾。**
> §4 总览表、§8 阶段 3 仍把 C3 列为工作项（P1/高成本/阶段 3 储备），只有 §11.3/§11.6 说不做。送审稿内部不一致，会让审阅者误判范围。建议正文两处删掉或标注「已降级，见 §11.3」。（本节仅指出，不改正文。）

> [!TIP] **C4 可行且便宜，两个口径要先定。**
> ① `GET /api/environment` 是否免鉴权——客户端要靠它决定「426/升级提示」，未登录也必须能拿到版本，须评估暴露面（版本号本身是低敏感，建议只回 `{version, capabilities}`）。② WS 的 426：浏览器 `WebSocket` 构造拿不到握手状态码细节，实际做法应是在 `/ws` 握手成功后第一帧回 `protocol_error`（`GatewayEventKind` 里已存在该 kind），HTTP 426 只作为 curl/客户端的文档语义。

> [!WARNING] **C5「收敛到 `shared/contracts/` 单点」有构建拓扑成本，不是纯重构。**
> 事实：仓库根 `shared/` 现在只有 `networkHosts.js`（0 个 `.ts`），而 `@/` 别名在两侧指向不同根（client → `src/*`，server → `server/*`）。要单点共享，必须新开一个第三位置并在 root/server tsconfig + vite config 三处配别名，且该模块**不得 import React 或 node 内置类型**，否则一侧编译即挂。
> 另外「边界校验」要认清代价：现无 zod/io-ts 依赖，逐帧校验会进热路径。建议只手写 guard 校验 WS 入口与 REST 入参，内部层不校验；引入运行时校验库应在方案里单独决策，不能默认。

> [!TIP] **C6 的成本可以下调，因为「回退」机制已经存在一半。**
> `chat-run-registry` 已有排他递增 `seq` 与 `lastSeq` 回放，且 README 明确「buffer 覆盖不了则客户端走 REST 刷新」——即「续不上就全量」的语义**已实现但静默**。C6 实质只是把静默回退显式化为 `snapshot_required` 帧，成本应从「中」降到「低–中」。
> 但要指出一个张力：buffer 是 5000 条 / 完成保留 5 分钟，长会话下 REST 全量刷新会频繁发生；而能解决它的 journal 又被否了。所以 C6 只改善信令、不降低全量刷新频率。建议在 C6 里附带「触发频次指标」，用真实数据决定是否值得后续把 buffer 落盘。

> [!NOTE] **C7 可行，注意先「收口」再「增强」。** 重连逻辑若分散在 `WebSocketContext` 与各模块 hook 中，直接新增监督者会形成第三套逻辑；建议第一步只做「唯一 owner 归并 + 现状等价」，第二步再补「先探测后替换」。

> [!TIP] **C8 可行性明显高于评估：能力服务已存在。**
> `providerCapabilitiesService`（`server/modules/providers/services/provider-capabilities.service.ts`，已注册在 `index.ts` 与 `provider.routes.ts:1325`）已把能力建模在服务端，C8 主要是把「策略判断」从 UI 搬进命令路径，不是新建模型。成本「低」可信，建议**排在 A4 之后第一批做**。

#### 四、D 包（多端与入口）

> [!WARNING] **D1 三处口径必须先拍板，否则「跨端」会变成伪需求。**
> ① 上报节流：定时上报「在屏 workspace」在移动端是常驻电量/流量成本，建议改为 visibility 变化 + 心跳（≥30s）双触发，且只在变化时发。② 推送通道要区分「应用内徽标」与「系统推送」——仓库已有 `notifications` 模块与出站 webhook，但 iOS 无关机推送（无 APNs 记录），验收「桌面在屏时手机不推送」必须说明是哪一种通道。③ 已读水位要从现有前端 `action/notice/notice-seen` 的 `useState` 迁移到服务端，需要一次性回填口径与双读期，方案未提。

> [!WARNING] **D2 缺一条关键定义：webhook 触发的会话归属谁。**
> 入站 webhook 没有用户上下文，但会话、worktree、agent 执行都必须挂在某个 `user_id` 下。这是**越权口径的根**，必须在方案里写死：由 webhook 密钥绑定固定 `{user_id, workspace}`，且该密钥的 scope 不超过 workspace。另外 §11.2 已补 HMAC/1MiB/60/min/replay 双键，形状是对的；建议再确认「与定时任务共用启动路径」意味着共用同一并发池（否则又回到 B1 的并发预算问题）。

> [!CAUTION] **D3 里「插件能力声明 P0/P1」与「先有进程隔离再宣称安全」优先级自相矛盾。**
> 现有插件是「同用户子进程 + 最小环境变量」，没有进程隔离。在隔离到位之前，能力声明只值「告知与审计」，**不是安全边界**（R5 自己也这么说）。那它就不该占 P0/P1 的预算——建议明确降为 P2，或把「能力声明」与「进程隔离」合并成同一工作项、以隔离为前置。
> 「多账号」的「账号」语义也未定义：是 provider（Claude/Codex）账号，还是 CloudCLI 用户账号？前者在 A4 多用户前提下的隔离粒度是「每用户每 provider」，成本比「每机一份 config/home」高；不澄清无法估成本。

#### 五、E 包（远程宿主）

> [!WARNING] **E 包整包应降级为「仅保留 SSH 自举调研」，云 VM 生命周期建议直接砍。**
> 「云 VM create/suspend/resume/destroy」不是工程问题而是**产品 + 财务 + 凭证**问题（各家云 API、计费、僵尸实例回收、AK 托管），与本方案其他部分完全不在一个量级，标注「成本高」过于轻描淡写。
> SSH 自举本身可行，但有个前置待查：仓库当前**无 `ssh2`/ssh 依赖**（`package.json` 未命中），引入客户端库是新增依赖 + 许可证/安全审计项，需单列。端口转发依赖 `/proc/net/tcp`（仅 Linux），跨平台要另写 macOS/Windows 分支。

#### 六、跨工作项（这一份方案最大的隐性成本）

> [!CAUTION] **全文未评估「与上游同步的冲突成本」，而它可能比 A1+B1 加起来更贵。**
> 本仓库是 `siteboon/claudecodeui` 的 fork，且已有专门的 `CloudCLI上游同步合并方案.md` 与 `上游同步3ed3be5a冲突分析与合并方案.md`——说明上游同步是常态化工作。而本方案要动的恰恰是**冲突高发区**：`server/modules/database/schema.ts`（单文件集中所有 DDL）、`src/shared/types.ts`（2894 行、上游高频变更）、`server/shared/types.ts`、`server/index.ts`。B1 加 4 张表、A2 加 devices、A1 改两列，都会在每次上游同步时变成手工冲突。
> 建议在 §9 风险登记新增一条并给出缓解：新增表/迁移**独立文件**（不塞进 `schema.ts` 单体）、字段只追加不改型、`types.ts` 新增类型放独立文件再由 barrel 导出。这会显著降低后续合并成本，而且不影响本期交付。

> [!IMPORTANT] **成本标注全是「低/中/高」，没有量级，导致「阶段 1 2–3 周」无法核验。**
> 阶段 1 塞了 A1（中，含存量迁移 + 密钥轮换）+ A4（低）+ C1（低）+ D1（中，含前端 + Tray/Dock 三端），单人或小团队 2–3 周偏紧，尤其 A1 的迁移与轮换在天数上通常比「加密读写」本身更贵。建议给每项标「人日区间 + 是否单人可独立交付」，审阅者才能判断排期是否可信。

> [!IMPORTANT] **缺「数据结构回滚口径」。** 本期会新增/变更至少 6 张表（devices、runs、tasks、dispatches、messages、api_keys/user_credentials 列变更），方案只给了「迁移失败拒绝启动」，没有给「上线后要回退到上一版本」时的 schema 兼容策略（旧代码遇到新表/新列是否会崩）。建议统一约定：所有新表 `CREATE TABLE IF NOT EXISTS`、新列可空或带默认、旧代码读路径不依赖新列——这三条写进验收总则（§10），成本几乎为零。

### WorkBuddy · 逐项可行性复审

> 复审口径：**逐项判「能不能做 / 该不该现在做 / 成本是否可信 / 哪条其实不要」**。凡涉及仓库事实的结论均已在 `open_projects/cloudcli` HEAD 工作区实查（2026-12-05）。上一节（WorkBuddy）偏「实施细节纠错」，本节不重复它已指出的问题，只补**可行性与取舍**。

#### 〇、结论速览

| 项 | 可行性 | 建议 | 一句话 |
|---|---|---|---|
| A1 凭证加密 | 高 | **做** | 但必须同时改查找路径（见上一节），否则鉴权直接挂 |
| A2 设备鉴权 | 中 | **缩范围做** | 砍配对二维码与五级 scope，保留撤销 + 准入 + 限流 |
| A3 PTY 守护进程 | 中低 | **本期不做** | 先 `tmux` 拿到 80% 收益，daemon 留作升级 |
| A4 PR CI | 高 | **立即做** | 全方案性价比第一梯队 |
| B1 编排状态机 | 中 | **只做 B1a** | 完整 DAG/收敛/死锁/重启恢复本期不做 |
| B2 worktree 绑定 | 高 | **做** | 并行 agent 的主收益在这里，不在状态机 |
| B3 完成权威 | 高 | **只做三项** | 双 ID + DB 唯一约束 + 注入契约；决策门/嵌套深度砍 |
| B4 WorkerDock | 中 | **随 B1a 简化做** | 先做状态条，不做完整 dock 交互 |
| C1 未知帧兜底 | 高 | **做** | 便宜、可独立、先上 |
| C2 统一事件契约 | 低 | **原样不做** | 改「双读投影 + 先搬 tool 配对」 |
| C3 自有 journal | — | **不做** | 同意 §11.3，但正文要同步 |
| C4 协议版本/能力表 | 高 | **做** | 便宜，且能立刻止血「版本错配半功能」 |
| C5 统一 wire 契约 | 中 | **只做 WS 帧** | 有构建拓扑成本，不是纯重构 |
| C6 显式续传契约 | 高 | **做** | 回退机制已存在一半，成本应下调 |
| C7 连接监督者 | 中高 | **做，先收口** | 先归并 owner，再谈增强 |
| C8 服务端派发策略 | 高 | **做** | 能力服务已在，属「搬家」不属「新建」 |
| D1 跨端注意力 | 高（前提已变） | **缩范围做** | 服务端已读水位已落地，见 §一 |
| D2 入站 webhook | 中 | **本期不做** | 它是新功能，不是短板 |
| D3 技能/插件/账号/限流 | 低 | **四项各自砍** | 见 §三 |
| D4 移动审批 | 中 | **做** | 前置是 `responseCapability` 口径 |
| D5 连接诊断 | 高 | **做** | 便宜且直接降支持成本 |
| D6 定时任务补强 | 高 | **做** | 三个子项都便宜、都对应真实痛点 |
| E 远程宿主 | 低 | **只留调研** | SSH 自举留，云 VM 与端口转发本期不做 |

统计：**建议直接做 10 项，缩范围后做 7 项，砍/降级 6 项，明确不做 1 项。**

#### 一、必须先纠正的一处事实：D1 的前提已过期

> [!WARNING] **§3.5「注意力状态仅前端 `useState`，不跨设备」与现状不符，且这句是 D1（P0）的立论基础。**
> 实际已落地：服务端有**每用户每会话的已读水位** `session_read_state` 表（`server/modules/database/repositories/session-read-state.db.ts`），`isUnread` 由服务端计算并随列表与增量帧下发（`server/modules/projects/services/projects-with-sessions-fetch.service.ts:184`、`server/modules/websocket/services/session-upsert-broadcast.service.ts:72`）；且这不是新代码，`docs/research/CloudCLI未读判定机制-方案评估与建议.md` 标注 **2026-10-11 已拍板并实施**。
> 影响有两层：① **D1 的真实缺口比方案写的小**，只剩「Tray/Dock 角标」「在屏上报抑制推送」「needs-you 分级」三件；② 方案里「已读水位要从前端 `useState` 迁移到服务端，需要回填与双读期」这句**前提不成立**，照此写会重复实现一套已有机制，甚至与既有 `sessionReadState` 打架。建议把 §3.5 该行改成「已读判定已在服务端，缺的是活跃态与角标」，并把 D1 成本与排期下调。

> [!NOTE] **补充一个方案没提、但决定 D1 形态的事实：系统推送通道已存在。**
> `web-push` 已是依赖，服务端有 `notification-orchestrator.service.ts` + `vapid-keys.service.ts`，前端有 `useWebPush`。所以 D1 的「完成类不打扰」不是从零建通道，而是**在既有通道上加策略开关**；真正要新做的是 Tray/Dock 端角标（`electron/desktopWindow.js` 的 tray 目前只有图标与右键菜单，无 badge 调用）。请把「应用内徽标 / Web Push / 桌面原生角标」三条通道在方案里分开写，否则验收「桌面在屏时手机不推送」无法判定是哪条通道。

#### 二、逐项可行性判断（只写判断与前置，不重复实施细节）

> [!TIP] **A1 可行，但「密钥轮换」本期可以砍。**
> 加密读写 + 存量迁移是必须的；双密钥并行解密 + 重加密任务属于运营能力，单机/小规模部署一年未必轮换一次，放在阶段 3 更合适。砍掉后 A1 从「中」降到「低–中」，阶段 1 才装得下。

> [!WARNING] **A2 的「配对二维码 + 五级 scope」对 CloudCLI 是过度设计，建议砍。**
> Orca 是桌面进程生成配对、本地持有凭据，才需要 QR + 设备目录；CloudCLI 已有账号密码登录与 Web 单页会话，配对的「鸡生蛋」问题在上一节也已指出。可撤销鉴权的**最小正确实现**是：`users.credential_revision` + JWT 内嵌版本 + 撤销即 `revision++` 并主动关闭该用户全部 WS 连接（`ws` 连接表已有）。真正的安全收益（撤销、来源准入、CORS 白名单、登录限流、TLS 契约）一条都不用放弃，砍掉的只是「设备目录 + scope 体系 + QR 流程」这套 Orca 形态。缩范围后 A2 可从「中」降到「低–中」，且**与验收「撤销后立即 401」自洽**（不再有「保留兼容期」与「立即失效」的矛盾）。

> [!CAUTION] **A3 判「本期不做」，理由不是难，而是收益/代价比不对。**
> 方案自己列的四件事（跨进程 PTY 所有权与重挂、daemon 版本协商、两套健康检查、systemd/docker 差异）没有一件能在一周内做完，而它买到的主收益只有一条：**重启不丢终端**。`tmux new-session -A` 能在 `shell-websocket.service.ts` 单文件内拿到同一条收益（Windows 除外，需明确降级为「不支持」）。daemon 化留到真要「跨机终端」时再做，那时 A2 也已就位。**建议把 A3 从 P0 移出阶段 1/2，改为「阶段 2 可选项，前置收益验证：tmux 方案上线后终端丢失投诉是否归零」。**

> [!IMPORTANT] **B1 的完整形态（DAG 收敛 + 死锁识别 + 重启恢复）本期不该做，B1a 足够。**
> 这不是「做不完」，而是**做完也没人用**：CloudCLI 目前没有多任务拆解的产品界面，DAG 收敛规则是为 Orca 的 fleet 视图服务的。B1a（四表 + 6 态 + 事务内提升子任务）能把「并行多 agent」跑起来，之后要不要 DAG 取决于真实需求。另外 B1 与 `MAX_CONCURRENT_RUNS = 2` 的冲突（`scheduled-task-dispatcher.service.ts:32`）必须**在 B1a 之前**解决，否则并行度被静默截断，验收「并发 4」永远测不出来。

> [!TIP] **B2 是全方案可行性最高、收益最确定的一项，建议提到 B1 之前做。**
> 前置件（`worktree-create.service.ts`、`worktree-merge.service.ts`）都在，改动面清晰，且它不依赖编排层——**没有状态机也能先让两个 agent 各跑各的 worktree**。方案把 B1 排在 B2 前是依赖误判（B1 依赖 B2 的执行隔离，而不是反过来）。唯一必须补的是**合并串行化**（上一节已提），否则验收只在派发阶段成立。

> [!IMPORTANT] **B3 五项里只有三项值得本期做。**
> 保留：双 ID、注入式契约、`UNIQUE(task_id, dispatch_id, kind)`。
> 砍掉：**决策门**（需要人工 UI + 状态流转，本质是产品功能，不是编排基建）、**嵌套深度上限**（CloudCLI 的 worker 不派发 worker，这条防的是 Orca 的 fleet 递归，当前无对应场景）。砍掉后 B3 是「低」不是「低–中」。

> [!WARNING] **C2 按原文做，可行性判「低」。** 上一节已给出成本依据（两个 `types.ts` 是不同世界、17 种 kind 被文档不变量锁定）。补一条判断：**「统一契约」的正确第一步不是改服务端，而是先把「客户端推断 turn 归属 / tool 配对」的代码路径找出来，只把 tool 配对搬到服务端**——这是唯一有真实 bug 收益的部分，其余属于为了架构整洁付全量回归风险，不划算。

> [!TIP] **C4/C6/C8 三项可以打包成「一周协议止血包」，优先于 B 包。**
> 三项都便宜、都无依赖、都能独立验收：C4 让版本错配可见，C6 让续传失败可见，C8 让派发策略从 UI 搬进服务端。C8 的能力服务确实已存在（`provider-capabilities.service.ts` 已注册并在 `provider.routes.ts` 使用），成本「低」可信。建议把这三项与 A4 一起作为阶段 1 的「零风险四件套」。

> [!NOTE] **C5 的「统一 wire 契约」方向对，但请把「边界校验」单独拆出去。**
> 仓库无 zod/io-ts，`ajv-formats` 只是历史依赖；在 WS 热路径上逐帧校验是**性能决策**，不是重构决策。建议 C5 只做「类型单点 + 编译期约束」，运行时 guard 只放在 WS 入口与 REST 入参两处手写，且作为独立工作项评估。

> [!WARNING] **D2 入站 webhook 本期不做：它是新入口，不是短板。**
> 方案把它放在 P1，但它解决的问题（外部系统触发会话）CloudCLI 当前没有需求方；而它引入的是**新的越权面**（无用户上下文的请求要绑定到某个 `user_id`）。在 A2 完成前上 D2，等于在安全地基没打好时开新门。建议降到 P2，且明确「D2 的第一版只允许绑定到单一指定用户，不允许按 header 里的字段动态选用户」。

> [!CAUTION] **D3 四个子项，逐项判：三个不做、一个只补覆盖。**
> - **技能三层**：不做。T3 自己的结论是「技能发现已足够」，把 `.agents/skills` 做成 canonical + 各 CLI 别名是一次跨 provider 的适配层改造，收益是「一致性」，不是用户能感知的能力。§11.2 已把它收窄成「禁用技能 + first-party SKILL.md」，**只做这两条即可，三层目录结构不做**。
> - **插件能力声明**：不做（或与进程隔离合并）。能力声明在没有隔离时只是「告知」，R5 自己也承认是纸面安全；单列 P0/P1 会让人误以为安全边界已建立。
> - **多账号**：本期不做。多用户架构下它是「每用户每 provider 一套 config/home」，隔离、切换、重登、凭据归属全部要重做，是四个子项里最贵的一个，且没有当前需求方。
> - **限流/用量面板**：不算新工作项。`provider-quota.service.ts` 已有 codex / workbuddy 的 reader 与 60s 缓存，`provider.routes.ts:985` 已暴露接口——剩下的只是**补 claude 等 provider 的 reader + 前端 chip**，成本是「小」，不是「中」。建议从 D3 里拆出来，作为独立小项。

> [!TIP] **D4/D5/D6 三项都可行且便宜，但各有一个前置口径。**
> D4 的前置是 `responseCapability`——provider 不能答的时候必须**禁用**而不是让用户点了没反应；D5 的前置是「只报第一失败段」要能在移动端拿到分段信息（当前无此接口，需要新端点或客户端侧探测），否则会变成「诊断器自己报错」；D6 的前置是 `threadMode` 与 B1 的并发预算共用同一 owner，否则定时任务和编排会互相抢槽位。

> [!CAUTION] **E 包整包判「低」，云 VM 直接砍。**
> 上一节已指出云 VM 是产品 + 财务 + 凭证问题。补一条：**端口转发依赖 `/proc/net/tcp` 仅 Linux**，而本项目 CI 覆盖 macOS/Windows/Linux 三平台桌面构建，要么明写「端口转发仅 Linux 支持」，要么不做。SSH 自举本身可以保留为调研，但**仓库当前无 `ssh2` 依赖**，引入即新增依赖审计项，需单独走依赖评审。

#### 三、建议砍掉/降级的清单（回答「哪些其实不要」）

按「砍掉后方案是否更成立」排序：

1. **A2 的配对二维码 + 五级 scope** — Orca 形态，与 CloudCLI 登录形态冲突；撤销能力可用 `credential_revision` 更便宜地拿到。
2. **A3 PTY 守护进程化（本期）** — 先 `tmux`，daemon 延后；收益一条，代价四项。
3. **B1 的完整 DAG / 收敛 / 死锁 / 重启恢复** — B1a 已够用，完整形态无产品界面承接。
4. **B3 的决策门 + 嵌套深度上限** — 前者是产品功能，后者无对应场景。
5. **C2 的「一次性统一契约替换」** — 改为双读投影 + 只搬 tool 配对。
6. **C3 自有 journal** — 同意降级不做，但**正文 §4/§8 必须同步删除或标注**，否则送审稿自相矛盾。
7. **D2 入站 webhook（本期）** — 新入口、新越权面，非短板。
8. **D3 的技能三层 / 多账号 / 插件能力声明** — 见上，三个都不是本期该占预算的项。
9. **E 的云 VM 生命周期 + 端口转发（非 Linux）** — 与其余部分不在一个量级。
10. **A1 的密钥轮换** — 可延后，不影响加密本身成立。

> [!IMPORTANT] **砍掉这些后，方案的核心仍然完整**：安全（A1 缩范围 + A2 缩范围 + A4）、并行（B1a + B2 + B3 三项）、会话可靠性（C1 + C4 + C6 + C8）、多端（D1 缩范围 + D5 + D6）。四条主轴一条不少，**被砍的全部是「Orca 形态适配」与「新功能」，不是 CloudCLI 的真实短板**。

#### 四、看着像可砍、但必须保留的项

> [!CAUTION] **A1 的加密不能因为「单机自用」而砍。**
> 威胁模型是「备份/只读泄露」，不是「主机沦陷」。SQLite 备份、云盘同步、`docker cp` 都会把明文 key 带走，而 key 能直接调用 provider 计费。哪怕只有一个用户，这也是 P0。

> [!IMPORTANT] **A2 的「撤销能力」不能砍，只能换实现。**
> 单一 7 天 JWT 且 logout 不失效（`auth.service.ts` 仅记审计）意味着 token 泄露后 7 天内无解。`credential_revision` 方案成本低、验收明确（撤销后旧 token 401），必须保留。

> [!TIP] **B2、C1、C4、C6、D6 五项是「便宜且不可替代」，砍任何一项都会让方案失去性价比。**
> B2 是并行收益本体；C1 是唯一能看见「provider 升级吃掉内容」的手段；C4 让版本错配可诊断；C6 把已存在的静默回退变成显式信令；D6 三个子项各自对应真实痛点（新会话语义、错过补跑、两轮重叠）。这五项加起来不到 B1 完整形态的一半成本。

#### 五、成本与分期校准

> [!WARNING] **「阶段 1 2–3 周」在原范围下不成立，缩范围后成立。**
> 按上表砍完后的量级估算（人日，仅用于判断排期可信度，不是排期承诺）：

| 项 | 缩范围后量级 | 说明 |
|---|---|---|
| A1（不含轮换） | 5–8 | 存量迁移 + 读写路径 + 备份预检占大头 |
| A2（不含配对/scope） | 4–6 | revision + WS 主动断开 + CORS/限流 |
| A4 第一步 | 0.5–1 | 纯 workflow 文件 |
| C1（含指标出口） | 2–3 | decode 边界 + 计数表/结构化日志 |
| C4 | 1–2 | 一个端点 + 首帧 `protocol_error` |
| C6 | 2–3 | 显式 `snapshot_required` + 指标 |
| C8 | 1–2 | 策略从 UI 搬到命令路径 |
| D6 | 2–3 | 三个子项 |
| B2（含合并串行化） | 5–8 | 依赖安装/GC 是隐性成本 |
| D1（缩范围） | 4–6 | 角标 + 在屏上报 + 分级 |

> [!NOTE] **建议把「阶段 1」重定义为「零风险四件套」：A4 + C1 + C4 + C8，约 5–8 人日，一周内可独立验收。** A1/A2 是「有迁移风险的安全项」，单独成阶段，先备份后上线；B2 单独成阶段（并行收益）；D1/D5/D6 与 B 包解耦，可并行。

#### 六、验收条目里仍不可执行的几条

> [!WARNING] **以下验收按现文写法无法判定「过」还是「不过」，建议改写。**
> 1. A2「公网来源默认被拒」——在反代后 accept 阶段看到的是反代 IP，需先定义「可信代理」配置与测试拓扑，否则这条永远测不了。
> 2. B1「进程重启后从表中恢复未完成 dispatch」——恢复后是「重派」还是「标失败」？两种都算恢复，结果完全不同，必须二选一写进验收。
> 3. C1「日志可统计未知帧类型与次数」——仓库无 metrics 设施，必须指定落到「结构日志行」还是「计数表」，否则无法验收。
> 4. D1「手机前台查看会话后桌面角标清零」——需定义「前台查看」的判定（visibility + 停留时长？）与上报通道，否则会产生大量误判。

> [!IMPORTANT] **一句话给牵头人：** 这份方案的事实基础可靠、方向正确，主要问题不是「做不做」，而是**范围装得太满**——把 Orca 的形态（配对、scope、DAG、daemon、云 VM、三层技能）与 CloudCLI 的真实短板混在一个 P0 里。按 §三 砍完之后，方案从「两三个月的大工程」变成「四周内可交付、每条都能验收」的路线，且没有丢掉任何一条主收益。

#### 七、范围裁剪建议（CUT / TRIM / KEEP）

> [!IMPORTANT] **判据只有一条：每一项都必须能回答「不做会怎样」。答不出的，不进本期。**
> 本方案的问题不是「做得不对」，而是**范围与需求证据不匹配**——P0 里有相当一部分的定级依据是「Orca 有」，不是「CloudCLI 因此损失了什么」。下面按三级给裁剪建议（仅为建议，未改动正文条目）。

**CUT（整项不做）**

| 工作项 | 判据：不做会发生什么 | 连带释放 |
|---|---|---|
| E · 云 VM 生命周期 | 什么都不发生 | 产品/财务/凭证问题，AK 托管、计费对账、僵尸实例回收都不在本方案能力内；一并释放对多云 API 的依赖 |
| E · SSH 自举 + 端口转发 | 什么都不发生 | 仓库当前无 `ssh2` 依赖，新增依赖需安全审计；端口探测依赖 `/proc/net/tcp` 仅 Linux |
| D2 · 入站 webhook | 什么都不发生（现在没有外部系统在推事件） | 等第一个真实 caller 出现再做，那时事件形状才是已知量；现在定契约必然是猜的 |
| D3 · 技能三层 | 什么都不发生（§11.2 自己写「技能发现已足够」） | 「canonical + 各 CLI 别名」是为多 CLI 一致付费，单一入口用不着 |
| D3 · 插件能力声明 | 隔离到位前只是告知，不是边界（R5 自承） | 与「进程隔离」解耦后不占 P0/P1 预算 |
| D3 · 多账号 | 什么都不发生 | 成本「高」+ 语义未定（provider 账号 vs CloudCLI 用户），且无「同时挂两个账号」的具体场景 |
| B3 · 嵌套深度上限 / escalation 熔断 | 什么都不发生（没有 worker 派 worker，也没有恶意 escalation 场景） | 这两条是为 Orca 的规模买单；B3 只留双 ID 幂等一条 |
| C2 · 全量统一事件契约 | 已知的 tool 配对类问题不会因它消失（该部分可用子集解决） | **本期 CUT，长期方向保留**；替代做法见 TRIM 表 |
| C5 · 单点 wire 契约 | 什么都不发生（两份类型是文档一致性问题，不是 bug） | 保留「边界校验」，其余随手对齐即可，不新开构建拓扑 |
| C7 · 连接监督者 | 什么都不发生（C6 收窄后无新增 owner 需求） | 重连逻辑归并留作长期整洁项 |

> [!WARNING] **CUT 会引发一处连锁：砍掉 E 之后，A3 就只剩「重启不丢终端」一个理由。**
> daemon 化的另一半价值是远程执行的宿主地基；E 一砍，A3 应按 TRIM 降为 tmux 包装并**降级到 P2**，而不是继续占 P0。同理，C2 砍掉后「C 包」只剩 C1/C4/C6/C8，工作包粒度已名存实亡，实际结构退化为「A + D(收窄) + B(待定)」。

**TRIM（保留，但砍掉其中几条）**

| 工作项 | 砍 | 留 | 说明 |
|---|---|---|---|
| A1 | 密钥轮换（双密钥并行 + 重加密任务）、KMS 选项 | 加密 + 一次性迁移 + 无主密钥拒启动 | 单机自托管没有轮换驱动 |
| A2 | scope 五级 → 两级（`workspace` / `admin`）；配对二维码 | devices 表 + 撤销 + `credentialRevision` + 来源准入 + 限流 | QR 换成「已登录设备生成一次性 token 粘贴给新设备」，顺带消掉「要登录才能看二维码」的鸡生蛋 |
| A3 | daemon 化（见上，降 P2） | `tmux new-session -A` 包装，只动 `shell-websocket.service.ts` | 拿到「重启不丢终端」主收益，无新进程、无版本协商 |
| A4 | 第二步「改动范围闸门」 | 第一步 typecheck + lint + 单测 | **先量一次全量 CI 时长：< 5 分钟则第二步不必要**；这是全案最易被过度设计的一项 |
| C1 | 「计数上报」（仓库无 metrics 设施，上报没有出口） | 三件套 + 结构化日志「一行一形状」 | 保留形状统计能力，不引入监控栈 |
| C4 | capability table | 版本号 + 不匹配时回 `protocol_error` | 客户端用已有的 `GatewayEventKind` 判断即可，不需要能力表协商 |
| C8 | 四选一里的「重启」「拒绝」 | 「探测 capability → 不支持则排队」 | 重启丢上下文、拒绝让用户困惑；且**需先给出实际错发的证据**，现定级缺依据 |
| D1 | 客户端定时上报「在屏 workspace」（最贵、竞态最多） | 服务端已读水位 + needs-you 角标计数 + Tray/Dock 点 | 省掉多端时钟竞态与移动端常驻上报 |

**KEEP（这 8 项不要砍）**

| 工作项 | 不做会怎样（唯一被明确回答的损失） |
|---|---|
| A1 凭证加密 | 凭据泄露（备份/日志/只读泄露即失效） |
| A4 第一步 PR CI | 改坏了没人拦，只能靠上线后人工发现 |
| C1 未知帧兜底 | UI 少内容且不可见、不可排查 |
| B3 双 ID 幂等（仅这一条） | 重复完成产生重复状态 |
| C6 `snapshot_required` | 静默少发、客户端状态回退 |
| D1 收窄版 | 不知道「哪件事在等你要答」 |
| 限流/用量面板 | 额度用爆才发现 |
| A2 收窄版 | token 拿到即长期可用、不可撤销 |

> [!TIP] 八项共同特征：**零依赖或低依赖，且每条都能对应一个具体损失**。方案真正的「地基」就是这 8 项，其余都是在它上面盖楼。

**待定（缺需求证据，不可由技术单方面决定）**

| 待定项 | 唯一需要回答的问题 | 答「0 次/不会」时 | 答「有」时 |
|---|---|---|---|
| B1 / B2 / B4 编排整组 | 过去一个月**实际**出现过几次「一个任务要拆成多个并行 agent、且互相不能踩文件」？ | 只留 B2 的一条（派发前先建 worktree），B1/B3/B4 全 CUT | 留 B1a（四表 + 6 态）+ B2 |
| D1 跨端同步 | 是否会在手机和桌面**同时**开着同一会话？ | 只做桌面角标，不做服务端已读水位 | 按 TRIM 后的 D1 做 |
| D5 是否多用户 | 单用户自托管，还是多用户/多租户？ | A2 砍到最窄、D3 整体不做、A1 按单用户派生密钥 | A2 保留 scope 两级、A1 需按用户派生 |

> [!CAUTION] **两个结构性问题不裁剪就会持续拖慢决策。**
> ① **P0 通胀**：P0/P1 混标项共 10 个（A1/A2/A3/A4/B1/B2/C1/C4/C8/D1/D3 插件），等于没有优先级。压到 4 个真 P0：`A1`、`A4`、`C1` + 编排（取决于上表）。
> ② **决策点通胀**：D1–D5 + T1–T6 共 11 个，足以把开工堵在会议室。裁剪后自动消失 5 个：T2/T3（随 C2/C5 裁掉）、T4/T5（D1 收窄后角标口径直接定为「服务端 needs-you 计数」）、D3（单机自托管默认「部署注入主密钥」）。剩 6 个可一次评审拍完。

> [!NOTE] 本节只是范围建议，未改动正文条目。若采纳，建议在原条目标注 `[本期 CUT]` / `[降 P2]` 而**不要删除**——那些条目里的论证（尤其 E 包的 RCE 前置条件、C2 的回归面分析）在将来重启该项时仍然有效。另外 §6「明确不做」表建议补上 C3，与 §11.3 保持一致。

### Little Code Sauce

> 审阅口径：只回答两件事——**每一项能不能做、该不该现在做**，以及**哪些其实不要**。为避免重复，本节只写我在仓库里**新查到**、且前两轮未写的事实。核对基线：`open_projects/cloudcli` 分支 `cloudcli-dev`，HEAD `17a5e907`，2026-12-05 06:59。

#### 〇、三条前两轮都没写的地基事实（直接影响 A 包定级）

> [!CAUTION] **A1 的验收「sqlite3 直查无明文」通过之后，拿到这一个 `.db` 文件依然可以伪造任意用户的 JWT 登录。**
> `JWT_SECRET = process.env.JWT_SECRET || appConfigDb.getOrCreateJwtSecret()`（`server/modules/auth/auth.middleware.ts:9`），而 `getOrCreateJwtSecret()` 把 64 字节 secret **明文写进同一个 SQLite 的 `app_config` 表**（`server/modules/database/repositories/app-config.ts:45-51`、`schema.ts:261`）。
> 也就是说：方案 A1 的威胁模型是「备份/只读泄露」，而这条路径下攻击者根本不需要解 api_key——直接读 `app_config.jwt_secret`、签一个 `{userId: 1}` 的 7 天 token，登录后 UI 会把所有 provider 凭据与项目内容原样吐给他。
> **同一份 SQLite 里的明文秘密至少有 5 处**：`api_keys.api_key`、`user_credentials.credential_value`、`vapid_keys.private_key`（`schema.ts:56`，Web Push 私钥）、`push_subscriptions.keys_auth`、`mcp_servers.server_config`（MCP 的 env/headers JSON），加上 `app_config.jwt_secret`。
> 建议把 A1 的验收从「sqlite3 无明文」改成**攻击视角的一条**：`用一份 db 副本（无宿主环境、无主密钥）能否伪造登录态或解出任一秘密`，答案必须是「不能」。只加密两张表就宣布 A1 完成，是把最便宜的那把万能钥匙留在原地。

> [!WARNING] **A1 还差一块：列表页需要「明文前缀」，digest + 密文不够。**
> `listApiKeys` 用 `key.api_key.substring(0, 10) + '...'` 回显（`server/modules/settings/settings.service.ts:89-91`），`validateApiKey` 用 `WHERE api_key = ?` 等值反查（`repositories/api-keys.ts:76-85`）。
> 所以 A1 的落库形态必须是**三列**：`key_digest`（SHA-256，供反查）+ `key_prefix`（前 10 字符明文，供列表）+ `key_cipher`（AES-GCM，供「复制完整 key」）。前一轮指出的是 digest 这一半，`key_prefix` 这一半不补，前端列表会变成一串 `v1:...` 密文。

> [!IMPORTANT] **A1 加密的是 CloudCLI 自己的 api_key，不是 provider 的凭据——真正的 provider 秘密根本不在 SQLite 里。**
> 仓库里没有 provider 凭据落库路径：Claude 的登录态是 `~/.claude/.credentials.json`（`server/modules/providers/tests/claude-auth.test.ts:90` 直接写这个文件），运行期还接受 `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` 环境变量并可覆盖订阅登录（`server/shared/types.ts:1442-1456` 有专门注释说明这个覆盖陷阱）。
> 结论：A1 该做，但**威胁模型必须写清楚它保护的是「CloudCLI 的访问凭证」，不是「Claude 的 OAuth refresh token」**。后者是磁盘上的明文 JSON，价值更高（直接等于订阅额度），属于另一条工作项，别让 A1 的验收给人「秘密都锁好了」的错觉。

#### 一、A 包（安全地基）

> [!CAUTION] **A2 的验收「无设备 token 无法访问 `/ws`」在 platform 模式下被现有代码设计性违反。**
> `IS_PLATFORM = process.env.VITE_IS_PLATFORM === 'true'`（`server/shared/utils.ts:47`，由 CLI 引导写入子进程环境），而 `verifyWebSocketClient` 在该分支下**跳过全部 token 校验**，直接取库里第一个用户当登录态（`server/modules/websocket/services/websocket-auth.service.ts:32-40`）。
> 这不是 bug 而是既定的托管部署模式（`server/modules/cli/tests/cli-environment-bootstrap.test.ts` 专门验这条链路）。所以 A2 的第一件事是**给 platform 模式定性**：它要么在 A2 之后保留（那 A2 的验收必须写成「非 platform 模式」），要么被设备鉴权取代（那要写迁移与回滚）。漂着不定，实施者会照着验收写完发现平台环境全挂。

> [!WARNING] **A2 的传输项漏了一个现成的泄漏点：WS token 走 query string。**
> 握手鉴权读的是 `?token=`（`websocket-auth.service.ts:25-31`，且代码里已主动把它 REDACTED 到日志，说明作者知道它会进日志）。但 nginx 的 `access_log` 不经过 Node，反代侧照样把明文 token 记进 `access.log`（方案 §3.1 自己写了「TLS 依赖外部 nginx」）。
> 建议 A2 的「传输安全」项加一条硬要求：**WS 鉴权改走 `Sec-WebSocket-Protocol` 或握手后首帧认证**，并把「反代开启 token 参数脱敏」写进 `docs/nginx-subpath-template.conf`。这是零成本项，不做则 TLS 只保护了链路、没保护日志。

> [!CAUTION] **A2/A3 都漏了一个真实的跨用户越权：PTY 会话 key 不含 userId，第二个连接会「抢走」别人的终端并回放历史输出。**
> `ptySessionKey = ${projectPath}_${sessionId ?? 'default'}${commandSuffix}`（`server/modules/websocket/services/shell-websocket.service.ts:483`），全文件 **没有任何 userId**（grep 零命中）。命中已有会话时执行 `existingSession.ws = ws`（`:522`）——新连接直接接管终端；同时把 `buffer`（最多 5000 段输出，`:575-580`）回放给新连接。
> 在 A4「未来会多用户」的前提下，两个用户只要 projectPath 相同（同一台机器上同一个仓库目录，多用户场景下极其常见），后进来的用户就能读走前一个人的全部终端输出并接管输入。
> 这条不属于「借鉴 Orca」，是**现存漏洞**，但它落在 A2（来源准入/鉴权）与 A3（PTY 改造）的改动面上。建议：A2 加一条验收「PTY 会话 key 必须含 userId，跨用户不可命中」；A3 做 daemon 化时把「租约归属」一起定，否则 daemon 化会把这个洞搬到守护进程里，修起来更贵。

> [!TIP] **A3 的 tmux 替代路线可行，但有两个具体落点现在就要写清，否则实施者一定踩。**
> ① `ptySessionKey` 里含 `projectPath`，可能带空格/斜杠/非 ASCII，直接拼进 `tmux -t <name>` 会失败——必须做 `tmux` 合法的 session 名映射（hash 或净化），并保证同 key 稳定映射。
> ② 现有代码有 `isLoginCommand` 分支（`setup-token` / `cursor-agent login` / `auth login`，`shell-websocket.service.ts:470-473`）会**强制杀旧会话**。交互式登录必须在裸 PTY 里跑，不能塞进 tmux 复用（否则会复用到一个已登录态的会话，语义就错了）。这一条不写进方案，实施者会把登录流程一起搬进去，然后「登录不生效」。
> 结论与上一轮一致：**A3 本期降级为 tmux 包装 + 上述两条约束，daemon 化留到 E 包真要开工时**。

> [!NOTE] **A4 第一步比写的还便宜：`typecheck` 已经是一条命令覆盖两侧。**
> `package.json` 的 `typecheck` = `tsc --noEmit -p tsconfig.json && tsc --noEmit -p server/tsconfig.json`。所以 PR CI 第一步实际是「**1 个 workflow 文件 + 0 个新脚本**」，`npm run typecheck && npm run lint && npm test` 三行足够。这一项的可行性是「确定」，不是「高」，建议直接指派给一个人当天做完。

#### 二、B 包（编排）

> [!TIP] **B2 的「合并串行化」有便宜实现，别当新架构做。**
> `mergeWorktree()` 已经是「冲突即整体 abort + 回传冲突路径」的安全语义（`server/modules/worktrees/services/worktree-merge.service.ts:35-125`），缺的只是**同一 repositoryRoot 上的互斥**。一个按 repo root 分 key 的进程内 mutex + 对 `index.lock` 的短重试即可，不需要队列服务。前一轮指出的「验收只在派发阶段成立」是对的，这一条把它压到半天量级。
> 我的判断比前两轮更前一步：**B2 应排在 B1 之前**，理由不是依赖顺序而是「没有状态机也能先让两个 agent 各跑各的 worktree」，收益当天可见。

> [!IMPORTANT] **B1/B3 我不重复前两轮的结论，只加一条边界：B3 的双 ID 幂等建议直接落到 `dispatches` 表的主键，而不是 `messages` 表。**
> 「同一 dispatch 只能完成一次」的天然唯一键是 `dispatches(id)` 的状态跃迁（`dispatched → completed` 只在 `status='dispatched'` 时允许），用一条 `UPDATE ... WHERE id=? AND status='dispatched'` 的 `changes` 判断比 `UNIQUE(task_id, dispatch_id, kind)` 更直接，且不依赖消息表结构。两轮方案都把幂等挂在消息表上，多绕了一层。

#### 三、C 包（会话事件）

> [!IMPORTANT] **C4 的成本应从「低」再降到「半天」：`protocol_error` 与 `/health` 都已实现，C4 只是加一个 code 和一个版本字段。**
> `kind: 'protocol_error'` 已在 `server/modules/websocket/services/chat-websocket.service.ts:145` 真实发出（带 `code`，前端已有 `GatewayEventKind` 消费），`/health` 已在 `server/index.ts:216`。所以 C4 = 「握手首帧带 serverVersion + 不匹配回 `protocol_error{code:'VERSION_MISMATCH'}` + `/health` 增两个字段」，**不新开端点、不新建机制**。这也是我认同把它放进「零风险四件套」的最硬理由。

> [!IMPORTANT] **C5 的第一步不是新建 `shared/contracts/`，而是把已经存在的死类型接上——这一步是纯编译期、零运行时的。**
> `ServerEventKind = MessageKind | GatewayEventKind`（`server/shared/types.ts:307`）**全仓只有这一处出现，零引用**（`grep -rn ServerEventKind` 仅命中声明本身）。也就是说「事件 kind 无类型」不是没有类型，而是**类型写了没人用**。
> 若目标是「类型可校验」，最便宜的第一步是让所有 `ws.send` 的 emit 点标注为 `ServerEventKind`（编译期即能发现拼错的 kind），**完全不需要动 `shared/` 目录、不需要配三处别名**。前一轮说的「新开第三位置 + root/server tsconfig + vite 三处配别名」是第二步才付的代价，放进第一批是把便宜事写贵了。

> [!WARNING] **C2 的真实成本口径应该改成「10 套适配器」，不是「各 provider 先做一层」。**
> `server/modules/providers/list/` 下有 **10 个 provider**（claude、codex、cursor、dsh、omp、openclaw、opencode、pi、workbuddy、zcode），每个都带独立的 `*-runtime.provider.ts` 与 `*-session-synchronizer.provider.ts`，事件解析各写一份（例：`claude-runtime.provider.ts` 单文件 2445 行，内部还有 `task_started` / `task_notification` / `task_updated` 等分支）。
> 「统一事件契约」= 10 个适配器 × （turn/item 生命周期 + tool 配对）+ 客户端投影重写。这个量级下「高」仍是低估，**本期 CUT、只搬 tool 配对**的结论成立，我加强这一条。另外 C2 的论文级风险不在服务端，而在 `docs/architecture/04` 锁定的分页/懒加载/滚动三套不变量——那是用户的日常体验，不是内部整洁度。

#### 四、D 包（多端与入口）

> [!WARNING] **D6 三个子项里：一个已经做了、两个与现有代码/测试的既定语义相反。定级「低」不成立，真实成本是「低但需要 3 个签字」。**
> ① **「任务不并行两轮」已经实现**：`startRun()` 里 `inFlightTaskIds.has(task.id) || scheduledTasksDb.hasRunningRun(task.id)` → `skipped: 'previous_run_still_running'`（`scheduled-task-dispatcher.service.ts:137`）。这条不该算新工作项。
> ② **「错过补跑」与现有语义正相反**：`scheduled-task-schedule.service.ts` 明确**跳过**漏跑周期，并且有测试锁定这个行为（`server/modules/scheduled-tasks/tests/scheduled-task-schedule.test.ts:43`：`an interval schedule skips missed cycles without walking them`）。要改成补跑，等于**先删一条既有测试**，必须写明「这是行为变更，不是补强」，并解释为什么原来「跳过」是错的。
> ③ **`threadMode` 与代码注释里的设计决策正相反**：`executeTask` 上方注释写着「A fresh session per run is **deliberate**: a repeating job must not inherit last week's context」（`scheduled-task-dispatcher.service.ts:56-58`）。要「回到同一会话」，是一个**产品决策反转**，需要产品签字并同步改注释，否则半年后有人会照着旧注释把它改回去。
> 我的判定：D6 只保留 ①（已做，转成回归测试）+ ③（要签字），②暂不做。

> [!TIP] **D1 收窄后剩什么，我给一个更硬的口径。**
> 服务端已读水位已落地（`session_read_state` 表 + `isUnread` 由服务端计算下发，`session-upsert-broadcast.service.ts:72`），`/health` 与 Web Push 都在，**唯一真正缺的就是 Electron 侧的角标**：`electron/desktopWindow.js` 的 tray 只有 `getTrayImage()` / `buildTrayMenu()`，没有任何 `setBadge` / `setOverlayIcon` / `setTitle` 调用。
> 所以 D1 = 「服务端 needs-you 计数（1 个端点）+ Electron badge（1 个 IPC）+ Web Push 分级开关（1 个策略位）」，**砍掉客户端定时在屏上报**（那是唯一有竞态和耗电代价的部分）。这样 D1 是 2–3 人日，不是 4–6。

> [!NOTE] **A2 的 `devices` 表我保留，与前一轮「砍表只留 revision」有分歧，理由是「丢手机」。**
> 只用 `credential_revision` 做点即全撤销，代价是**任何一台设备出问题就要所有设备重登**，在「多端协同」是本方案主线之一的产品里不可接受。`devices(deviceId, tokenHash, lastSeen, revokedAt)` 是撤销单设备的最小实现，成本很低；该砍的是**五级 scope 与配对二维码**，不是表本身。所以：**保留 devices 表 + 撤销单设备 + 两级 scope（workspace/admin），砍 QR、砍五级 scope。**

#### 五、E 包（远程宿主）

> [!CAUTION] **E 包不要，我的判据比前两轮更彻底：这一整包没有一行代码能进本仓库的验收体系。**
> 云 VM 需要各家云 API + AK 托管 + 计费对账，仓库里连 `ssh2` 都没有；端口转发依赖 `/proc/net/tcp`（仅 Linux）而 CI 覆盖三平台桌面构建；SSH 自举要新增依赖审计。三项都无法在 `npm run test` / CI 里给出「过/不过」的判定，等于**承诺了一个无法验收的工作包**——这比「成本高」更严重。
> 我的判定：E 包整包移出本方案，另立调研文档，本文只留一句指针。

#### 六、逐项可行性（我的判定，与另两位的差异点标在「备注」）

| 项 | 可行性 | 我现在做不做 | 备注（差异点） |
|---|---|---|---|
| A1 凭证加密 | 高 | **做，但改验收口径** | 必须覆盖 `app_config.jwt_secret`；三列（digest+prefix+cipher）；不含轮换/KMS |
| A2 设备鉴权 | 中高 | **做，保留 devices 表** | 砍 QR、砍五级 scope；**保留单设备撤销**；先给 platform 模式定性；补 PTY key 含 userId |
| A3 PTY daemon | 中低 | **不做** | 换 tmux 包装；注意 login 分支与 session 名映射 |
| A4 PR CI | 高 | **立即做** | 0 个新脚本；自适应后果：`typecheck` 已是单命令 |
| B1 编排状态机 | 中 | **只做 B1a** | 先解并发预算（`MAX_CONCURRENT_RUNS=2` 硬冲突） |
| B2 worktree 绑定 | 高 | **做，且排 B1 前** | 合并串行化 = 按 repo 的 mutex + `index.lock` 重试 |
| B3 完成权威 | 高 | **只做幂等一条** | 幂等落在 `dispatches.status` 跃迁，不挂消息表 |
| B4 WorkerDock | 中 | **先做状态条** | 不塞进 2902 行的 `useChatSessionState.ts` |
| C1 未知帧兜底 | 高 | **做** | 落 decode 边界 + 结构化日志一行一形状 |
| C2 统一事件契约 | 低 | **不做** | 成本口径改为「10 套适配器」 |
| C3 自有 journal | — | **不做** | 正文 §4/§8 必须同步，否则送审稿自相矛盾 |
| C4 协议版本 | **极高** | **做，半天** | `protocol_error` + `/health` 都已存在 |
| C5 统一 wire 契约 | 中 | **只接死类型** | 第一步不新建 `shared/contracts/` |
| C6 显式续传 | 高 | **做** | 回退语义已存在，只做信令 |
| C7 连接监督者 | 中 | **先收口** | 先归并 owner，再加探测 |
| C8 服务端派发策略 | 高 | **做** | 能力服务已存在，属搬家 |
| D1 注意力 | 高 | **缩到「计数 + 角标 + 推送分级」** | 砍在屏上报 |
| D2 入站 webhook | 中 | **不做** | 新入口 + 新越权面 |
| D3 技能/插件/账号/限流 | 低 | **三砍，留限流面板** | 限流是「补 reader + chip」，成本小 |
| D4 移动审批 | 中 | **做** | 前置 `responseCapability` |
| D5 连接诊断 | 高 | **做** | 扩 `/health`，不新端点 |
| D6 定时任务补强 | 中 | **只做 threadMode（需签字）** | 一项已实现、一项与既有测试相反 |
| E 远程宿主 | 低 | **不做** | 无验收手段，另立文档 |

#### 七、「这些其实不要」——我的清单（判据：做完之后，用户能感知到哪一件事变了）

> [!IMPORTANT] **我的判据与前两位略有不同：不看「不做会怎样」，而看「做完之后谁的日子变好了」。答不出具体的人的，就是不要。**

**整项不要（6 条）**

1. **E 包全部**（云 VM / SSH 自举 / 端口转发）——没有可验收物，且与其余部分不在一个量级。
2. **C3 自有 journal**——§11.3 已判不做，正文两处必须同步标注，否则审阅者会按 P1 排期。
3. **C2 全量统一事件契约**——10 套适配器 × 客户端投影重写；只搬 `tool_use/tool_result` 配对。
4. **C5 的 `shared/contracts/` 单点**——先接 `ServerEventKind` 这个死类型（零成本），目录留到真要跨端共享时。
5. **D2 入站 webhook**——现在没有外部系统在推事件；先有 caller 再定契约。
6. **D3 的技能三层 / 插件能力声明（单独做）/ 多账号**——技能发现已足够；能力声明在无隔离时只是告知；多账号语义未定且最贵。

**不要单独做，但必须并进别项（3 条）**

7. **A3 daemon** → 并进 A3 的 tmux 版本，daemon 挂到 E 包重开时。
8. **B3 决策门 / 嵌套深度 / escalation 熔断** → 无对应场景（worker 不派 worker、无恶意 escalation 面）。
9. **插件能力声明** → 若要，与「进程隔离」合并成一个工作项，以隔离为前置。

**看着像可砍、但砍了方案就散架的（4 条，与「八项 KEEP」重合处不重复）**

10. **A2 的 `devices` 表**——砍了就只能全设备撤销，「丢手机」不可处理。
11. **A1 的 `app_config.jwt_secret`**——不覆盖它，A1 的验收通过而攻击路径不变。
12. **A3 的 tmux 版本**（而非整项砍）——「重启不丢终端」是唯一主收益，砍掉则 A3 全无价值。
13. **C4**——半天成本换「版本错配可诊断」，全案性价比最高。

> [!CAUTION] **两个结构性问题的补充口径。**
> ① **P0 通胀**：方案内 P0/P1 混标项 10 个，等于没有优先级。压到 4 个真 P0：`A1`（含 jwt_secret）、`A4`、`C1`、`C4`；`A2` 与编排按决策点结论再定。
> ② **决策点通胀**：D1–D5 + T1–T6 共 11 个。按本节裁剪后可直接消失 5 个：T2/T3（C5/C2 裁掉）、T4/T5（D1 收窄后角标口径 = 服务端 needs-you 计数）、D3（单机自托管默认「部署注入主密钥」）。剩 6 个一次评审拍完。

> [!TIP] **给牵头人的一句话：** 这份方案的事实基础是可靠的（我抽查的仓库事实无一偏差），真正的问题是**「现存漏洞」被混进了「能力借鉴」**——`app_config.jwt_secret` 明文、platform 模式 `/ws` 免鉴权、PTY key 不含 userId，这三条不需要任何 Orca 参照就该修，而且比方案里一半的 P1 更重要。建议把它们从 A1/A2/A3 里**单独提成一个「现存安全问题」小包**先行处理，剩下的「借鉴项」再按可行性表裁剪——这样评审会上争的会是范围，而不是「到底在做新功能还是补洞」。

### WorkBuddy · 二审清单（实测复核）

> 本节是第三轮：把前两轮「断言了但没验」的点尽量实测掉，并把**静态读代码解决不了、必须真跑/需部署事实/需产品拍板**的项单列。实测环境：`open_projects/cloudcli` 分支 `cloudcli-dev`，HEAD `17a5e907`，macOS / Darwin 24.6.0，2026-12-05。

#### 〇、已实测结论（可复现）

```bash title=实测命令
npm test            # 服务端：tsx --test server/**/*.test.ts
npm run test:client # 客户端：vitest run
npm run typecheck   # tsc --noEmit × 2
```

| 实测项 | 结果 | 对方案的影响 |
|---|---|---|
| 服务端全量 | **2175 用例 / 38.2 秒**（222 文件） | 「560+ 全量跑太慢」这一前提**不成立** |
| 客户端全量 | **2791 用例 / 31.2 秒**（340 文件，全绿） | 同上 |
| 合计 | **≈ 70 秒 / 4966 用例 / 562 文件** | 缓存依赖后的 CI 预计 5–8 分钟 |
| `typecheck` | **15.07 秒** | A4 第一步 = 1 个 workflow 文件 + 3 行命令 |
| 主干状态 | 连跑两次，**各红一个不同用例**：`dsh-runtime-permissions.test.ts:250`（断言）、`codex-models.test.ts`（缺可选包 `@openai/codex-sdk`） | 见下方 CAUTION |

> [!CAUTION] **A4 的真实阻塞点不是「没有 CI」，而是「主干当前就是红的」。**
> 两次跑出的失败用例不同，且都是**环境依赖型**（依赖本机 dsh 行为 / 依赖未安装的可选包）。直接把 `npm test` 设成 required check，第一天就会全员红灯，然后所有人开始习惯性点「重跑」。入闸前必须先做一件事：**把依赖本机可选 CLI/可选包的测试改成「缺失即 skip」**，并连续跑三次确认稳定。这一步不写进方案，A4 的验收「任意 PR 必须绿才能合」在实施当天就失效。

> [!IMPORTANT] **据此建议直接删掉 A4 第二步（改动范围闸门）。** 全量 70 秒，没有任何理由为「选择性跑测试」引入映射脚本、pass 缓存与 glob 逻辑——这会让 CI 多一个需要维护的组件，换来的收益不到一分钟。方案 §11.3 已把它改成「共享映射单脚本」，我建议再退一步：**本期不做**，等全量真涨到 5 分钟以上再谈。

**对前两轮批注的事实补正**

| 前两轮的说法 | 核实结果 |
|---|---|
| 复审方：A2 撤销可「断开该用户全部 WS 连接（连接表已有）」 | **不成立**。`connectedClients` 类型是 `Set<{readyState, send}>`（`websocket-state.service.ts`、`server/shared/types.ts:33`），**不含 userId**。按用户断开需先给连接挂身份，A2 成本 +0.5–1 人日 |
| LCS：接 `ServerEventKind` 死类型「零成本」 | **半对**。类型零引用属实，但全仓有 **282 处 `kind: '...'` 字面量**；标注到位是机械活，估 0.5–1 人日，不是十分钟 |
| LCS：同库明文秘密「至少 5 处」 | **实为 6 处**：加上 `shared_transcripts.token`（分享链接明文，注释里写明是刻意设计）。`mcp_servers.server_config` 确认存 env/headers 原文、仅 UI 侧 redact；`push_subscriptions.keys_auth/p256dh` 亦为明文 |
| 本人（第一轮）：上游同步成本「可能比 A1+B1 更贵」 | **收回**。量化：upstream/main 944 commits，`schema.ts` 改动 11 次、`src/shared/types.ts` 29 次；近 60 天共 16 次触及这两文件（≈每月 8 次）。属**中等冲突压力**，缓解措施（独立迁移文件、字段只追加）仍值得做，但不构成方案级否决理由 |
| 复审方：C8「属搬家不属新建」 | **成立且更强**。capabilities 已含 `supportsSteering`（能否向运行中 turn 注入），C8 缺的只是「注入/排队/重启/拒绝」这层策略与 3 个新字段 |
| 方案/复审方：C4 需新开端点 | **更便宜**。`/health` 已返回 `version: RUNNING_VERSION`，C4 只剩「客户端版本上报 + 不匹配提示」 |
| LCS：限流面板「补 claude reader 成本小」 | **待定**。`provider-quota.service.ts` 仅有 codex + workbuddy 两个 reader；另有 `provider-token-usage.service.ts`（token 用量 ≠ 剩余额度）。Claude 有无可读额度源是**数据可用性**问题，非工作量问题 |
| LCS：C2 = 10 套适配器 | **成立**。`message-unification.ts`（472 行）只被 claude/codex 的**历史读取**使用，live 事件仍各 provider 各写一份 |

#### 一、必须真跑（静态读代码无法判定，约半天）

| 项 | 待验证的具体问题 | 建议做法 |
|---|---|---|
| A3 tmux 替代 | node-pty 链路上 resize / Ctrl-C / 退出码 / `isLoginCommand` 分支是否都正常 | 30 行原型：起 tmux 会话挂进 `shell-websocket`，手验 5 个动作（输入、Ctrl-C、resize、断开重连、登录命令） |
| A1 存量迁移 | 真实 db 的行数、迁移耗时、dry-run 行为、回滚是否真能回 | 拷一份 `~/.cloudcli/auth.db` 到副本，跑迁移 + 攻击视角验证（用副本能否伪造登录 / 解出秘密） |
| WS token 改 `Sec-WebSocket-Protocol` | 浏览器 `WebSocket` 构造只能传字符串数组；nginx 是否透传该头 | 最小页面 + 现成 `docs/nginx-subpath-template.conf` 实测；测不通就退回「握手后首帧认证」 |

#### 二、需部署事实（1 小时内可问清）

| 项 | 为什么必须问 | 影响 |
|---|---|---|
| 是否多副本 / 多进程部署 | 决定 B2 的「进程内 mutex」是否够用、A2 登录限流能否用内存态 | 多副本 → 两者都要落库或共享存储，成本上调 |
| `VITE_IS_PLATFORM` 线上是否有人用 | platform 模式下 `/ws` 免 token 是**设计行为**（有测试锁定） | 决定 A2 是「改行为」还是「保留并把该模式排除在验收外」 |
| nginx 是否开了 `access_log` | 模板里**没有任何 `access_log` 指令**，等于用 nginx 默认值（默认开启） | 决定「token 进 access_log」是「可能」还是「确定」 |

#### 三、需产品拍板（技术无法单方决定）

| 项 | 决定什么 |
|---|---|
| 单用户自托管 vs 多租户 | PTY 跨用户越权是「现存漏洞」还是「潜在风险」；A2 做几级 scope；A1 是否按用户派生密钥 |
| Capacitor App 与服务端版本是否会分叉 | C4 要不要 capability table（同源 Web 不需要） |
| 完成通知默认静默与否 | D1 的推送策略与验收口径（T4） |
| Claude 是否有可读的额度数据源 | D3 限流面板能否「低成本补 reader」，还是要换数据源 |

#### 四、需实验 / 需数据（各半天）

| 项 | 做法 |
|---|---|
| 编排整组（B1/B2/B4）要不要 | 仍待回答：过去一个月**实际**出现过几次「一个任务拆多个并行 agent、且不能踩文件」 |
| 上游同步的真实冲突成本 | 做一次 merge 演练：把 upstream 近 60 天那 16 次改动合进来，数冲突文件与冲突行——用数据替代「很贵」的印象 |

#### 五、建议的二审排期（合计约一天）

1. **半天**：merge 演练 + 真实 db 副本上的 A1 迁移 dry-run（这两项成本最高、结论最硬）。
2. **半天**：tmux 原型 + WS 握手改 subprotocol 的最小验证。
3. **1 小时**：确认部署副本数、platform 模式线上使用情况、nginx access_log。

> [!TIP] 二审做完后，方案会从「需要辩论的路线」变成「只需拍 4 个决策点的施工单」：编排做不做、单用户还是多租户、jwt_secret 迁移口径、platform 模式去留。其余项都有实测数字或代码证据支撑，不再需要评审会再吵一轮。

### WorkBuddy · 对「二审清单」的实测复核

> 复核基线：`open_projects/cloudcli`，分支 `cloudcli-dev`，HEAD `17a5e907`，macOS / Darwin 24.6.0，2026-12-05。逐条复跑二审的可复现断言，命令见 §一。

#### 〇、结论

> [!IMPORTANT] **15 条可复现断言，14 条成立，1 条需改写，1 条数量被低估。**
> 二审的方法（真跑测试 + 查 upstream 历史）是对的，数字绝大部分精确到可以引用。需要修正的只有两处：① **「platform 模式有测试锁定」不成立**——全仓没有 `verifyWebSocketClient` 的测试；② **「两次各红一个不同用例」低估了红点**——单次运行就是 3–4 个失败，且失败集合两次不同。
> 另外，二审更正我上一轮的「WS 连接表已有 userId、可按用户断开」：**该更正成立，我撤回**。`RealtimeClientConnection` 只有 `{ readyState, send }`，A2 做按用户断开确实要先给连接挂身份。

#### 一、实测结果（可复现）

```bash title=复核命令
npm test                    # 服务端
npm run test:client         # 客户端
npm run typecheck           # 两侧 tsc
git log --oneline upstream/main -- server/modules/database/schema.ts | wc -l
```

| 二审断言 | 实测结果 | 判定 |
|---|---|---|
| 服务端 2175 用例 / 38.2s | **2175 用例**（2168 pass / 3 fail / 4 skip），**42.07s** | 成立（耗时差属环境） |
| 客户端 2791 用例 / 340 文件 / 31.2s | **2791 pass / 340 文件**，31.36s | 成立 |
| 合计 4966 用例 / 562 文件 | 2175 + 2791 = **4966**；222 + 340 = **562** | 成立 |
| `typecheck` 15.07s | **8.87s** | 成立（同量级） |
| 主干是红的 | 两次运行：**3 fail → 4 fail**，失败集合不同 | 成立，且更严重 |
| `connectedClients` 不含 userId | `RealtimeClientConnection = { readyState, send }` | 成立，**更正我上一轮** |
| 全仓 282 处 `kind: '...'` | server 非测试 `.ts` **恰为 282**；含 src 与测试共 814 | 精确成立（口径为 server 非测试） |
| 同库明文秘密 6 处 | 可细化为 **8 个明文列 / 7 张表**（见 §二） | 成立，数字可更精确 |
| upstream 944 commits / schema 11 次 / types 29 次 / 近 60 天 16 次 | **944 / 11 / 29 / 16**，逐项精确 | 精确成立 |
| capabilities 已含 `supportsSteering` | `provider-capabilities.service.ts:56` | 成立 |
| `/health` 已返回 version | `server/index.ts:216-222`，公开无鉴权 | 成立 |
| `message-unification.ts` 472 行，仅 claude/codex 历史读取 | 472 行；仅 `claude-sessions.provider.ts`、`codex-sessions.provider.ts` 引用 | 精确成立 |
| `provider-quota` 仅 codex + workbuddy 两个 reader | `quotaReaders` 只有这两项 | 成立 |
| C4 只剩「客户端上报 + 不匹配提示」 | 成立（capability table 仍未建，但按二审的 TRIM 口径不需要） | 成立 |
| platform 模式 `/ws` 免 token「有测试锁定」 | **未找到任何 `verifyWebSocketClient` 的测试**；`cli-environment-bootstrap.test.ts` 只验 env 传递，不验 WS 认证 | **需改写** |
| `~/.cloudcli/auth.db` 默认路径 | `server/load-env.ts:43` | 成立 |

#### 二、需要修正或补强的三条

> [!WARNING] **「platform 模式有测试锁定」应改为「有代码路径与架构文档，无测试锁定」。**
> `docs/architecture/01-websocket-transport.md:629` 确实写了这条不变量，`websocket-auth.service.ts:32-40` 也确实跳过 token；但全仓搜 `verifyWebSocketClient` 只命中实现与调用两处，**没有任何测试覆盖**。这反而加强了 A2 的论点：**这条「设计行为」目前只靠注释和文档守着，改它不会红**。方案里若引用「有测试锁定」，实施者会以为改动有保护网，实际没有。

> [!CAUTION] **红点比二审描述更多：单次 3–4 个，且两次集合不同。**
> 实测：第一次 `codex-models`（缺 `@openai/codex-sdk`）+ `dsh-runtime-permissions` 2 例；第二次又多出 `aborting one DSH session leaves another session running on the same ACP child`。其中 `codex-models` 是**确定性失败**（可选包未安装），DSH 三例是**抖动**（同机不同轮次结果不同）。
> 对 A4 的影响不变但更紧迫：入闸前不仅要「缺失即 skip」，还要**连续跑三次确认 DSH 这类依赖外部 CLI 的用例要么稳定要么 skip**。二审的结论可以直接引用，只需把「各红一个」改成「每轮 3–4 个、集合漂移」。

> [!NOTE] **「6 处明文秘密」可精确成 8 个列：** `api_keys.api_key`、`user_credentials.credential_value`、`app_config.jwt_secret`、`vapid_keys.private_key`、`push_subscriptions.keys_auth`、`push_subscriptions.keys_p256dh`、`mcp_servers.server_config`、`shared_transcripts.token`。二审的「6 处」是表级口径（push 两列算一处），两种说法都对，但**写进验收时用列级口径更可执行**。

> [!TIP] **二审「直接删掉 A4 第二步」的建议，复核后同意，且数据支持更硬。**
> 全量 = 服务端 42s + 客户端 31s ≈ **74 秒**，加依赖缓存后的 CI 预计 5–8 分钟，全部花在 install 与 runner 启动上。为省不到一分钟的测试时间引入 glob 映射 + pass 缓存 + 维护一个脚本，投入产出明确为负。建议在 §5 A4 标注「第二步本期不做，触发条件是全量测试真实超过 5 分钟」。

#### 三、复核后不变的结论

- **A4 第一步仍是全案最该先做的项**，但前提是先修红（二审的 CAUTION 成立）。
- **A2 成本需 +0.5–1 人日**（给 WS 连接挂 userId），我上一轮的估算偏低。
- **C4 / C5 / C8 的「已完成一半」判断全部成立**，二审与 LCS 在这三项上的证据可采信。
- 二审 §五 列的四项待定（编排需求、单用户/多租户、完成通知口径、Claude 额度源）确实是技术无法单方决定的，建议直接进评审议程，不要再补技术论证。

### WorkBuddy · 决策落定与范围冻结（2026-12-05）

> 依据：产品负责人本轮明确回答 + 仓库实测。本节是**结论**，不是建议；后续实施以本节为准，与正文冲突时以本节为准。

#### 一、已落定的决策

| 决策点 | 结论 | 依据 / 影响 |
|---|---|---|
| 用户模型 | **单用户，仅本人使用** | 关闭 §7-D5；A1 不做按用户派生密钥；A2 不需要 devices 表、五级 scope、配对二维码 |
| 远程执行 | **不在路线** | E 包整包 CUT；不引入 `ssh2`；A3 只剩「持久化」一个议题 |
| 并行改代码 | **目前无需求** | B1/B2/B3/B4 本期全部 CUT；保留「将来需要时再开」的入口说明 |
| 多 Agent 评审 | **有真实需求，但形态是扇出，不是编排** | 不启动 B 包；另立「多评审扇出」小项，本期不做，触发条件见 §四 |
| A3 终端持久化 | **tmux 不做、daemon 不做** | 接受「重启服务丢终端」为已知限制；聊天历史在 provider JSONL 中不受影响 |
| 完成通知 | **默认静默**；needs-you 必推；单轮运行超过阈值（建议 5 分钟）时完成也推一次；其余只加角标 | 单用户长任务场景多；阈值可配 |
| 公网暴露 | **是**（FRP 或家庭公网 IP + DDNS 二选一） | **A2 升为第一优先级，先于 C1/C4**；见 §二 |

#### 二、公网暴露带来的前置安全清单（必须最先做）

> [!CAUTION] **当前代码在公网下的实际状态：登录即等于拿到你的 shell。**
> HTTP 与 WS 鉴权共用一套 JWT，7 天有效且 logout 不失效；登录接口无任何限流；WS token 走 query string；服务默认监听 `0.0.0.0:3001`；CORS 未设白名单（`server/index.ts:190`）；终端面板在登录后可直接使用（`shell-websocket.service.ts`）。任何一条被绕过，等价于把机器交给对方。

> [!CAUTION] **首要动作：确认部署环境 `VITE_IS_PLATFORM` 不为 `true`。**
> 实测：`authenticateToken` 在 platform 模式下直接取 `userDb.getFirstUser()` 并 `next()`（`auth.middleware.ts:27-38`），`authenticateWebSocket` 同样跳过 token（`:119-127`）。若该变量在公网部署里为 true，**任何人无需登录即可使用全部功能**。当前仓库无 `.env`，但部署机需单独确认（`ps eww <pid> | grep VITE_IS_PLATFORM` 或容器 env）。

按实施顺序：

| 序号 | 动作 | 验收 |
|---|---|---|
| 1 | 确认 `VITE_IS_PLATFORM` 已关闭 | 公网匿名访问 `/health` 正常、`/api/*` 返回 401 |
| 2 | 服务改监听 `127.0.0.1`，只暴露反代 | 外网仅开放 443；3001 不可直连 |
| 3 | 反代 TLS + 登录限流 + 失败退避 | 连续错误登录被 429/延迟；不泄露账号是否存在 |
| 4 | WS 鉴权移出 URL（握手 header 或首帧） | 反代 access_log 不再出现 token |
| 5 | JWT 可撤销（全局版本号 / `credential_revision`） | 撤销后旧 token 立即 401，无需等 7 天 |
| 6 | CORS 白名单 | 非白名单 Origin 预检被拒 |
| 7 | 备份 + 存量迁移 dry-run（A1 前置） | 用 db 副本跑迁移，伪造登录与解秘密均失败 |

> [!TIP] **比 FRP / DDNS 更省事的选项：Tailscale / WireGuard。**
> 若访问方只有你自己的手机和电脑，私有网络比公网暴露严格更安全，且不需要处理 TLS 证书、暴力破解、扫描器。选它则第 3–6 项的大部分风险自动消失，第 1/5 项仍要做。

#### 三、范围冻结

**本期做（按顺序）**

1. **安全收口**：§二 的 1–6 项 + A1 明文加密（含 `app_config.jwt_secret`、`vapid_keys.private_key`、`shared_transcripts.token`、`mcp_servers.server_config`、`push_subscriptions.keys_auth/p256dh`）。
2. **工程闸门**：先修主干 3–4 个失败测试（`codex-models` 缺包 + DSH 抖动三例），再上 PR CI（typecheck + lint + test）。
3. **便宜四件套**：C1 未知帧兜底、C4 版本/能力、C6 `snapshot_required`、C8 派发策略。
4. **通知与诊断**：D1 收窄版（服务端 needs-you 计数 + Tray/Dock 角标 + 推送分级）、D5 分阶段连接诊断。

**本期不做**

| 项 | 原因 |
|---|---|
| B1/B2/B3/B4 全部编排 | 无并行改代码需求；真实需求是评审扇出，形态不同 |
| E 包（SSH / 云 VM / 端口转发） | 不在路线，且无验收手段 |
| A3 tmux / daemon | 已明确不做，接受重启丢终端 |
| C2 全量事件契约、C3 journal | 回归面覆盖核心体验，收益不抵成本 |
| D2 入站 webhook | 无外部 caller，且新增越权面 |
| D3 技能三层 / 插件能力声明 / 多账号 | 无需求方；能力声明无隔离时只是告知 |
| 多评审扇出 | 需求真实但不紧急，见 §四 |

**保留的已知限制（写进文档，不再当风险项）**

- 重启服务 → 终端会话丢失（聊天历史不丢，进行中的 run 中断）。
- `credential_revision` 撤销 → 所有设备需重新登录一次（单用户可接受）。
- 全量测试约 74 秒，PR CI 不做选择性执行。

#### 四、「多评审扇出」的触发条件

不做，但保留定义，避免以后重新论证：

- **形态**：一份材料（文件 / diff / 文档）→ 选 N 个 provider → 并发起 N 个会话 → 统一输出格式 → 一个汇总视图。无 worktree、无合并、无任务状态机。
- **触发条件**（满足任一再做）：① 每周手动开 3 个以上评审会话 ≥ 2 次；② 出现「评审结论需要机器汇总」的真实痛点。
- **前置约束**：评审会话必须限制为只读工具集；否则并发评审仍可能踩文件，届时要先做 worktree 隔离。
- **成本量级**：3–5 人日（不含汇总 UI 的精修）。

#### 五、对正文的处置建议

- §4 总览表、§8 分期：B/E 包标 `[本期 CUT]`，A3 标 `[不做，接受限制]`，C3 标 `[已降级，见 §11.3]`。
- §5 B1–B4：保留论证，条目标注 CUT 原因指向本节。
- §7 决策点：D1（编排）、D4（远程）、D5（单/多用户）关闭；D2（事件模型）取 ①；D3（主密钥托管）取 ②「部署注入主密钥文件」。
- §11.5 T1–T6：T1（协议 vs worktree）随 B 包 CUT 失效；T4/T5 由本节通知口径替代；T6 随 E 包 CUT。
- §9 风险登记：R1（远程 RCE）改为「已确认公网暴露，A2 前置」；R3（PTY 完成信号）删去，改述为「provider 结构化事件，无屏幕依赖」。
