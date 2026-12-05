# 调研证据 01：Agent 编排与多 agent 协作

> 来源：Orca 只读调研（2026-12-05）。路径前缀 `orca/` = `/Users/selier/Projects/open_projects/orca`，`cloudcli/` = `/Users/selier/Projects/open_projects/cloudcli`。

## Orca 的实现

- **五元数据模型（Run / Task / Dispatch / Message / Gate）**：`orca/src/main/runtime/orchestration/db/schema/create-core-tables-sql.ts` 与 `create-graph-tables-sql.ts`。Run 只是命名空间+收件箱；Task 有 `deps`/`parent_id` 与 6 态（`pending|ready|dispatched|completed|failed|blocked`）；Dispatch 是一次尝试，持有 `assignee_handle`、`launch_token_hash`、`depth`、`retry_of_dispatch_id`；Message 有 9 种类型（`worker_done`/`escalation`/`decision_gate`…）；Gate 是阻塞任务的决策点。
- **协调器主循环**：`orca/src/main/runtime/orchestration/coordinator/coordinator.ts:46-52` 默认 `maxConcurrent=4`、poll 2s，状态机 `decomposing→dispatching→monitoring→merging→done`；`tick()` 每轮依次处理邮件、escalation、re-block 待决 gate、派发 ready 任务、判断收敛。终态判定要求 pending/ready/dispatched/blocked 全为 0（同文件 `executeLoop`）。
- **DAG 就绪与收敛**：`orca/src/main/runtime/orchestration/db/tasks/task-store.ts:71` 插入时按 deps 是否齐备直接算 `pending/ready`，`:214-236` 在完成事务内提升子任务，避免「已完成却无人派发」；`coordinator/coordinator-dag-convergence.ts` 区分 `empty|all-done|active`，并显式识别「无活跃任务但仍有 blocked」的死锁。
- **worker 启动参数面**：`orca/src/cli/specs/orchestration-worker-specs.ts` 支持 `--task/--spec`、`--deps`、`--parent`、`--worktree current|selector|new-child|new-top-level`、`--agent`、`--model/--effort`、`--setup run|skip|inherit`、`--retry-of`、`--on <server>`；`orca/src/cli/orchestration/workers/worker-launch-handler.ts` 负责解析与能力协商。
- **worker 契约靠注入 preamble**：`orca/src/main/runtime/orchestration/workers/launch/worker-dispatch-preamble.ts` 把 taskId/dispatchId、`ask`、`escalation`、`worker_done`（必须带双 ID、`--outcome`）、子派发规则写进首条消息，不依赖工具协议。
- **隔离：一个 worker 一个 git worktree**：`orca/docs/site/content/docs/model/worktrees.mdx` 明确「每个任务一份磁盘副本」，有 base ref/start-from（可为分支、commit、远端分支）；`orca/src/main/workspace-hooks/hooks.ts` + `effective-hook-config.ts` 在新 worktree 建好后跑 setup/archive 脚本；`orca/src/main/git/worktrees/content-paths/worktree-include-file.ts` 实现 `.worktreeinclude` 拷贝 `.env` 等未跟踪文件；`orca.yaml` 的 `worktree.sharedDirectories` 共享 `node_modules`（`orca/src/shared/workspace-setup/orca-yaml.ts:258-286`）。
- **基线漂移即拒派，防冲突**：`orca/src/main/runtime/orchestration/coordinator/dispatch/coordinator-stale-base-flag.ts` 阈值 20 个提交，超出即 `stale-base-refused`，除非 spec 里写 `allow-stale-base: true`；`coordinator-task-dispatch.ts` 在创建 dispatch 前先拒绝，避免消耗熔断预算。
- **完成权威与重复防护**：`orca/src/main/runtime/orchestration/workers/lifecycle/lifecycle-reconciliation.ts` 只认 `worker_done`，按 dispatch 归属校验；`orca/src/cli/orchestration/workers/orchestration-worker-settlement.ts` 发送后回读 dispatch+task 状态做二次确认，未确认则要求用同一 `requestId` 重发，不新建完成消息。
- **escalation 熔断 + 决策门**：`orca/src/main/runtime/orchestration/coordinator/escalation/coordinator-escalation-triage.ts` 校验发送者确实拥有该 Task，否则拒绝，并把 Task 置 failed；`coordinator/decision-gates/coordinator-decision-gates.ts` 建 gate 后强制 `blocked`，只有人工 resolve 才解锁。
- **嵌套上限**：`orca/src/shared/orchestration/workers/nested-worker-depth.ts` 深度上限默认 4（根 coordinator 为 0），只有桌面端可调，worker 不能自行抬高，防 worker 套 worker 失控。
- **结果不靠读终端**：`worker-read --source auto|transcript`、`worker-release` 归档后可再读；`orca/src/shared/orchestration/workers/orchestration-worker-transcript.ts` 提供结构化输出。
- **UI：WorkerDock + fleet 投影**：`orca/src/shared/orchestration/dock/worker-dock.ts` 定义 `starting/running/waiting/saving/failed/needs-you/idle/coordinator` 等状态与 `stoppable/ownerActionsAvailable`；`orca/src/shared/orchestration/fleet/orchestration-fleet-projection.ts` 汇总 dispatch/task/parentTask/worktreeId/终端资源。
- **注意力分流**：`orca/src/shared/orchestration/workers/dispatched-worker-attention.ts` 规定「worker 完成是给 coordinator 的新闻，只有停在权限提示才打扰人」；`orca/src/renderer/src/attention/agent-attention-policy.ts` 用 `coordinatorOnlyNews` 抑制通知。
- **自动化复用同一套 worktree 创建**：`orca/src/main/automations/launch/automation-workspace-create.ts` 用 `createManagedWorktree` + `startupAgent`，自动化运行与人工任务同构。
- **跨机联邦**：`orchestration.mdx` 的 `--on <server>` + `orca/src/main/runtime/orchestration/federation/*`，worker 可落在别的 Orca 服务器上，`new-child` 可跨机嵌套。

## CloudCLI 的现状

- **编排层：无**。`cloudcli/server/modules/database/schema.ts` 只有 projects/sessions/scheduled_tasks/scheduled_task_runs，没有 tasks/dispatch/worker/message 表；全库 `grep orchestration` 只命中 `notifications/notification-orchestrator.service.ts`（通知分发），不是 agent 编排。
- **worktree：有 CRUD，但不绑 agent**。`cloudcli/server/modules/worktrees/services/worktree-create.service.ts`、`worktree-create-and-open.service.ts`、`worktree-merge.service.ts`（冲突则整体 abort 并回传路径，较稳）；`worktree-open.service.ts` 把 worktree 注册成一个**独立 project**。前端仅 `cloudcli/src/modules/git-panel/worktrees/WorktreesView.tsx` + `hooks/useWorktreesController.ts`，属于 Git 面板功能，没有任何「把它分配给某个 agent 去跑」的入口。
- **Task Master：外部 MCP 的看板，弱**。`cloudcli/server/modules/taskmaster/taskmaster.service.ts` 只是探测 `task-master-ai` MCP 配置；`cloudcli/src/modules/task-master/context/TaskMasterContext.tsx` 只读任务；`NextTaskBanner.tsx` 仅「预填一条 prompt」，不自动派发、无依赖、无状态机。
- **scheduled-tasks：定时单发，非编排**。`cloudcli/server/modules/scheduled-tasks/services/scheduled-task-dispatcher.service.ts` 每 30s 轮询，`MAX_CONCURRENT_RUNS = 2`，每次跑在**全新会话**，无 deps、无汇总、无失败重派。
- **Agent API：可当「起一个 agent」的原语，但无隔离**。`cloudcli/server/modules/agent/agent.routes.ts:1011-1130` 支持 `projectPath|githubUrl`、`sessionId` 续跑、`branchName/createBranch/createPR`；分支/PR 是**完成后**在主 checkout 里创建，不是先开 worktree，因此并发会互相踩文件。
- **并发基础：有**。`cloudcli/server/modules/websocket/services/chat-run-registry.service.ts` 按 session 维护独立 run，能同时跑多个会话；`runDetachedChatTurn` 被定时任务复用。
- **子 agent：只能「显示」，不能「编排」**。`cloudcli/server/shared/utils.ts:729-760`、`server/shared/types.ts:650-656` 解析 Claude/Codex 转录里的 subagent 时间线并做预览截断，属于渲染层能力。
- **注意力：按会话单点**。`cloudcli/server/modules/notifications/services/notification-orchestrator.service.ts` 按 session 发 `action_required|stop|error`，没有「这是 coordinator 的新闻、别打扰人」的分级。

## 可借鉴清单

| 功能点 | Orca 做法 | CloudCLI 价值 | 落地成本 | 优先级 |
|---|---|---|---|---|
| Task/Dispatch 表 + DAG | SQLite `tasks.deps`，完成事务内提升子任务 | 让 Task Master 从看板变为可执行 DAG | 中 | P0 |
| worker 起停 CLI/API | `worker-start` 参数面统一，`--worktree` 决定隔离级别 | 复用已有 Agent API 作执行原语 | 中 | P0 |
| 每 worker 独立 worktree | `git worktree` + start-from + setup 脚本 | 解决并发写冲突，现有 worktrees 模块可接 | 中 | P0 |
| 完成权威双 ID | `task-id`+`dispatch-id` 绑定，派发前回验 | 防重复完成/串任务，多会话场景必需 | 低 | P0 |
| 基线漂移拒派 | 落后 20 提交即拒，`allow-stale-base` 逃生 | 防 stale 分支合并冲突 | 低 | P1 |
| 注入式 worker 契约 | preamble 写明 ask/escalation/worker_done | 不依赖各家 CLI 的工具协议 | 低 | P1 |
| 决策门 + 升级熔断 | gate 阻塞 Task，只有人可 resolve | 长任务卡点可控，不无限重试 | 低 | P1 |
| 嵌套深度上限 | 默认 4，桌面端才可调 | 防递归失控 | 低 | P1 |
| WorkerDock 状态条 | 11 态 + `needs-you` + 可停 | 浏览器端多 agent 可观测性 | 中 | P1 |
| 注意力分级 | coordinator-only 新闻不打扰人 | 减少多人并行时的通知噪音 | 低 | P2 |
| 跨机/远程 worker | `--on` 联邦放置 | 云端部署场景后期再加 | 高 | P2 |
| `.worktreeinclude`/共享目录 | 拷贝 `.env`、链接 `node_modules` | 新 worktree 免重复装依赖 | 低 | P1 |

## 落地前提与风险

- **运行模型不同**：Orca 是 Electron+PTY，能对任意 TUI agent 打字注入；CloudCLI 走 provider SDK/CLI 的事件流（`server/modules/providers/*`）。worker 契约只能通过首条 prompt 注入，不能靠「看屏幕判断状态」，需要把 `worker_done` 改成结构化回调或约定标记。
- **权限提示需另建通道**：Orca 的 `approve/deny --prompt <approvalId>` 依赖 agent hooks；CloudCLI 只有 provider 事件里的 `action_required`（`notification-orchestrator.service.ts`），要先把 approval 事件落成可寻址对象，coordinator 才能代批。
- **隔离必须前置**：Agent API 当前在主 checkout 上跑并事后建分支（`agent.routes.ts`），若直接并发会冲突；须改成「先 create worktree → 以该路径作 cwd → 完成后 merge/PR」，并接管现有的 `worktree-merge.service.ts` 冲突 abort 语义。
- **存储**：现有 SQLite（`server/modules/database/schema.ts`）可加表，但需考虑多设备/多用户隔离（Orca 用 `home_database` 与联邦表处理）。
- **冲突汇总**：Orca 只做「拒派 + 人工合并」，没有自动 rebase/自动解冲突；CloudCLI 若想自动汇总，需要额外设计，勿照抄「merge_ready 仅记录不处理」（`coordinator.ts:194` 里 `merge_ready` 是 no-op）。
- **未验证**：Orca 的 `--on` 远程 worker 在 CloudCLI 的 Web/Electron 双端下的等价物未验证；CloudCLI 是否已有 provider 级并发上限（除定时任务的 2）未找到显式证据。

## 一句话结论

Orca 的编排价值不在「更聪明的 agent」，而在**用 Run/Task/Dispatch + git worktree + 双 ID 完成权威**把并行变成可审计、可拒派、可收敛的工程问题；CloudCLI 已有 worktree、并发会话、Agent API 三块地基，缺的正是这层薄但严格的状态机与隔离绑定。
