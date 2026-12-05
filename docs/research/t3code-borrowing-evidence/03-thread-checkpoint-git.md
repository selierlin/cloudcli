# T3 Code 会话模型 / Checkpoint / Worktree / 多 forge 调研

- 调研日期：2026-12-05
- T3 Code 源码：`/Users/selier/Projects/open_projects/t3code`，HEAD `b992c196`
- CloudCLI 源码：`/Users/selier/Projects/open_projects/cloudcli`，当前分支 `master`
- 范围：thread/turn/checkpoint 领域模型、worktree 生命周期、Git/PR 多 forge 抽象、会话持久化
- 前置：已读 `docs/research/CloudCLI借鉴Orca能力-方案.md`，本报告不重复其结论，只在 §E 标注重叠与更优实现

## 结论速览

1. T3 把 worktree 做成 **thread 的资源**：建 thread 时先建 worktree，路径直接成为 agent cwd，branch/worktreePath 落在 thread 行上，失败/取消回滚删除，重启可恢复。CloudCLI 的 worktree 只是 Git 面板对象，绑定发生在"打开成 project"这一步，与 session 无字段关联。
2. T3 的 checkpoint 是**隐藏 Git ref 快照**（非 stash、非 commit 到用户分支），每轮基线 + 轮末采集；"Edit from here" 同时做**会话回滚 + 文件回滚**，但文件回滚**只在隔离 worktree 内允许**。CloudCLI 只有 provider 原生会话回滚（编辑消息时），**完全没有文件快照**。
3. T3 的 Git 动作是**一个 action id 串起 commit→push→PR**，PR 经 `source-control-*` 多 forge 定义注册表 + 宿主 CLI 适配；CloudCLI 的 PR 只在 Agent API 里，GitHub-only Octokit，base 写死 `main`，在主 checkout 上 `git checkout -b`。
4. 最值得借鉴的三项：**会话级 worktree 生命周期**、**轮次隐藏 ref 快照 + 文件回退（以 worktree 隔离为前提）**、**commit→push→PR 的堆叠动作 + CLI 优先的多 forge 适配**。
5. 最不该借鉴：**整套事件溯源 orchestrator + projection 取代 provider JSONL**。T3 自己的事件日志只保留有界 replay 窗口、projection 不能重建（`docs/internals/01_architecture.md:52-55`），拿不到"完整重放"收益，却会撞上 CloudCLI `docs/architecture/04` 锁定的分页/懒加载不变量。

---

## A. T3 Code 现状

### A1. 领域模型：从词汇到表

| 概念 | 定义 | 证据 |
|---|---|---|
| Environment | 一台运行中的 server 及其机器、凭据、workspace 访问权 | `docs/internals/00_glossary.md:10` |
| Project | environment 内、以某个目录为根的 workspace 记录 | `docs/internals/00_glossary.md:12` |
| Worktree | thread 可使用的独立 Git checkout，替代项目主 checkout | `docs/internals/00_glossary.md:14` |
| Thread | 项目的持久会话与工作历史，provider 进程退出后仍存在 | `docs/internals/00_glossary.md:15` |
| Turn | 一次 user→agent 循环（即一次 run）；provider 工作可在 checkpoint/diff 落定前结束 | `docs/internals/00_glossary.md:16` |
| Checkpoint | 用于 diff 与恢复的 workspace 快照，存成隐藏 Git ref | `docs/internals/00_glossary.md:42` |
| Session | 挂在 thread 上的 provider runtime，可停止/恢复而不删 thread | `docs/internals/00_glossary.md:39` |
| Command/Event/Projection/Outbox | 命令只表达意图；事件持久化；projection 与事件同事务提交；副作用走 outbox | `docs/internals/00_glossary.md:23-29` |

代码落点（`statev2.sqlite`，路径见 `apps/server/src/config.ts:154`）：

| 表 | 作用 | 证据 |
|---|---|---|
| `orchestration_v2_events` | 追加式事件日志（sequence 自增），不是完整 journal | `apps/server/src/persistence/Migrations/055_OrchestrationV2.ts:20-39` |
| `orchestration_v2_projection_threads` | thread 主行；`branch`/`worktreePath` 在 `payload_json` | `.../055_OrchestrationV2.ts:54-70`；契约字段 `packages/contracts/src/orchestrationV2.ts:573-574` |
| `..._projection_runs` | 一次 turn = 一行 run，`thread_id` 内 `ordinal` 唯一 | `.../055_OrchestrationV2.ts:72-87` |
| `..._projection_run_attempts` | run 的一次尝试，指向 provider thread/turn 与 root node | `.../055_OrchestrationV2.ts:89-104` |
| `..._projection_nodes` | 执行节点树（含 `checkpoint_scope_id`） | `.../055_OrchestrationV2.ts:106-126` |
| `..._projection_provider_sessions/threads/turns` | provider 原生会话、原生 thread、原生 turn | `.../055_OrchestrationV2.ts:128-175` |
| `..._projection_checkpoint_scopes` | 快照作用域（root_run / repository / nested） | `.../055_OrchestrationV2.ts:245-261` |
| `..._projection_checkpoints` | 快照元数据；`(scope_id, ordinal_within_scope)` 唯一 | `.../055_OrchestrationV2.ts:263-279` |
| `orchestration_v2_effect_outbox` | 事务后副作用（含 checkpoint 采集） | `.../OrchestrationV2/Foundation.ts:101-120` |

状态机要点：

- run 的 `completed` 与"快照/PR 同步已 settle"是两个里程碑；在轮末采集提交前，读者把缺失 checkpoint 视为 pending，命令决策仍把 run 当 `waiting`，steer/排队/回滚/恢复都排在采集之后。`docs/internals/01_architecture.md:56-63`
- 队列推进直接等 `effect:checkpoint.capture:${run.id}` settle。`apps/server/src/orchestration-v2/Orchestrator.ts:3691-3724`
- 用户可见的阻塞文案："This thread is still saving a checkpoint. Try again after it finishes." `Orchestrator.ts:5038`

### A2. Worktree 是 thread 的执行单元

**入口是 thread launch 的 workspaceStrategy，不是 Git 面板。** 三种模式：`root`（主 checkout）、`existing_worktree`、`worktree`（新建，可指定 baseRef/branch/startFromOrigin/repositories）。`apps/server/src/orchestration-v2/ThreadLaunchService.ts:76-89`

创建顺序（worktree 先于 agent，且有无分支两条路径）：

1. **计算分支**：`worktree` 模式未给 branch 时先生成临时分支名，首条消息后再用 LLM 生成语义分支名并重命名。`ThreadLaunchService.ts:738-758`、`1030-1105`
2. **fetch base**（可选 remote）：`resolveWorktreeBaseRemote` → `fetchWorktreeBaseCommit`；base ref 失效时回退到 fallback base。`ThreadLaunchService.ts:800-858`
3. **checkout**：`git.createWorktree({ refName: startRef, newRefName: branch, baseRefName, path: null })`，`onWorktreeClaimed` 记录实际路径与分支；多 repo 项目走 `taskFolders.create`。`ThreadLaunchService.ts:876-975`
4. **把资源写给 thread**：`thread.metadata.update { branch, worktreePath }`，且同一 worktree/branch 的父子 thread 一起更新。`ThreadLaunchService.ts:984-1008`、`1052-1114`
5. **setup 脚本**：`ProjectSetupScriptRunner.runForThread({ threadId, projectId, worktreePath, project })`；按 `t3.json` 的 `runOnWorktreeCreate` 选脚本。`ThreadLaunchService.ts:1145-1160`、`apps/server/src/project/ProjectSetupScriptRunner.ts:504-522`
6. **agent 启动**：`markUncancellable` → `releaseWorkspace` → agent（cwd 即 worktree path）。`ThreadLaunchService.ts:1225-1244`
7. **失败/取消回滚**：若 worktree 已建但未被 thread 记录（或取消且未释放），`git.removeWorktree(force)` + `deleteLocalBranch(force)`；task folder 走 `taskFolders.remove`。`ThreadLaunchService.ts:1255-1300`

**创建过程是用户可见的阶段流**：`fetch → checkout → submodules → setup-script → agent`，带 percent、tail、error。`packages/contracts/src/worktreeSetup.ts:16-23`、`:90-97`；跟踪服务 `apps/server/src/project/WorktreeSetupTracker.ts:173-301`

**setup/settle 脚本语义**（全部来自仓库内 `t3.json`，不是 T3 私有目录）：

- `runOnWorktreeCreate`：worktree 建好后自动跑；`async` 默认 true，即 agent 与脚本并行；false 才阻塞 agent。`packages/contracts/src/t3ProjectFile.ts:38-60`
- `runOnSettle`：thread settle 时在**它自己的 worktree** 跑（没有 worktree 的 thread 跳过），例如清理 build 产物；`stopOnSettle` 顺带停掉脚本终端/子进程。`packages/contracts/src/t3ProjectFile.ts:44-55`；触发点 `apps/server/src/orchestration-v2/ThreadSettlementService.ts:802-852`
- 脚本在 thread 的终端里执行，完成信号是终端注入的随机 sentinel `__T3_SETUP_DONE__`，不是文件标记。`ProjectSetupScriptRunner.ts:141-151`、`525-528`、`609-619`
- 注意：**不存在 `.t3/setup-*` 标记文件**。仓库内 `.t3/` 唯一用途是 sparse-checkout 模式文件（`"worktreeSparsePatternsPath": ".t3/sparse-checkout"`）。`packages/contracts/src/t3ProjectFile.ts:135-143`；扫描器把 `/.t3/worktrees/` 当沙箱排除 `apps/server/src/project/AgentSessionScanner.ts:894`。任务里"`.t3/setup-*` 标记"的假设不成立。

**恢复与清理是 worktree 设计的一半**：

- 重启恢复：`restoreMissingWorktree` 会重建缺失的 worktree，处理半成品 submodule（admin 目录里的 pending mark）、残留空目录、被设置到一边的旧目录。`apps/server/src/workspace/restoreMissingWorktree.ts:272-346`
- 清理规则：`worktreeAfterDays` / `worktreeSettledAfterDays` / `worktreeOnMerge` / `worktreeOnDelete` / `worktreeUnchanged`，另有 `worktreeKeepWhen`（默认保护未提交改动）。`packages/contracts/src/settings.ts:1210-1221`；执行 `apps/server/src/storageCleanup.ts:129-135`、`:172-199`
- 安全边界：活跃 session、共享 worktree 不删；settle 脚本有 60s 宽限；创建后 1h 内视为 orphan。`storageCleanup.ts:112-116`

（可选、不建议借鉴：APFS CoW checkout cache。`apps/server/src/vcs/worktreeCheckoutCache.ts:20-53`）

### A3. Checkpoint：基线 + 轮末快照 + 可选文件回退

**存储形式**：隐藏 ref `refs/t3/orchestration-v2/checkpoints/<scopeHash>/ordinal/<n>`，可另有 `pre-rewind`。`apps/server/src/orchestration-v2/CheckpointService.ts:37`、`:293-300`、`:917-920`

**采集实现**（不碰用户分支、不产生用户可见 commit）：

- 独立临时 index（`GIT_INDEX_FILE`）暂存整个 worktree，`write-tree` 出 tree，再 `commit-tree` 造快照 commit，父提交含 HEAD（让 `listAuthoredPaths` 能看出 HEAD 移动）和 turn-start。`apps/server/src/vcs/GitVcsDriver.ts:1368-1400`、`:2050-2080`
- 采集 index 缓存在 git common dir（`t3-checkpoint-indexes`），下次采集靠 stat 数据跳过重哈希；闲置 14 天/上限 32 个。`apps/server/src/vcs/checkpointCaptureIndex.ts:12-19`
- 基线采集有 5s 预算，超时则该轮不带基线继续；轮末采集是 outbox 副作用，commit 后才算 settle。`CheckpointService.ts:44-46`、`apps/server/src/orchestration-v2/RunFinalizationService.ts:68-88`、`Orchestrator.ts:14288-14292`

**作用域**：root_run 之外，多 repo 项目每个被跟踪 repo 一个 scope；嵌套 scope（task folder 里的 repo）通过 `excludePaths` 从父 scope 排除，避免互相覆盖。`CheckpointService.ts:218-268`、`:1000-1047`；契约 `packages/contracts/src/orchestrationV2.ts:645`

**轮次 diff**：`getTurnDiff(fromTurnCount,toTurnCount)` 输出该范围的 patch / numstat；多 repo 时按 scope 并行。`packages/contracts/src/checkpointDiff.ts:6-46`、`apps/server/src/checkpointing/CheckpointDiffQuery.ts:66-95`

- 关键正确性细节：用 `listAuthoredPaths` 排除 `git pull/merge/rebase` 带进来的文件，只呈现"这一轮自己改的"。`apps/server/src/checkpointing/CheckpointStore.ts:108-111`、`apps/server/src/checkpointing/Diffs.ts:40-46`
- UI 明确写"Turn changes 不包含 pull/merge 带入的文件"。`docs/user/diffs.md:8-12`、`docs/user/source-control.md:50-52`

**恢复实现**：`git restore --source=<commit> --worktree --staged` + `git clean -fd`，均限定在 scope pathspec 内；sparse checkout 单独处理 skip-worktree；恢复前先拍 `pre-rewind` 快照，失败按反序还原，并保留无法还原的那份。`GitVcsDriver.ts:2402-2455`、`CheckpointService.ts:870-978`

**"Edit from here" = 会话回滚 + 文件回滚（可选）**：

- UI：用户消息上的铅笔按钮，确认框提供 "Revert files too" 与 "Revert and keep changes"；prompt 与附件回到 composer。`apps/web/src/components/chat/TimelineUserMessageRow.tsx:1225-1265`、`ChatOverlayHosts.tsx:248-300`
- 服务端：先 provider 会话回滚到目标 turn，再恢复文件；只有两者都成功才算完成。`apps/server/src/orchestration-v2/CheckpointRollbackService.ts:179-210`、`:470-490`
- **只允许隔离 worktree**：共享 checkout 直接拒绝 `shared-workspace`。`CheckpointRollbackService.ts:346`。task folder 走 repo 逐个恢复，无法恢复的仓库明确回报给用户。`:300-400`、`apps/web/src/components/chat/chatViewSend.ts:242-256`
- 审计：被回滚的 run/node 标 `rolled_back` 保留，不物理删除；stale checkpoint 标 `stale`。`CheckpointRollbackService.ts:510-560`
- 与 provider 的关系：checkpoint 是 app 级；provider 能否截断对话由 capability 决定（`providerCanRollbackConversation` / `providerRollbackReturnsSnapshot`）。`packages/contracts/src/orchestrationV2.ts:452-457`、`apps/server/src/orchestration-v2/CommandPolicy.ts:376-398`
- provider 不支持截断时，不硬回滚：保留的对话在下一轮以 handoff 重放；跨 provider 切换后也走同样策略。`CommandPolicy.ts:380-386`、`apps/server/src/orchestration-v2/ProviderTurnStartService.ts:2100-2110`

### A4. Git / PR / 多 forge

**一个 action 串起 commit→push→PR**：

- `GitStackedAction = commit | push | create_pr | commit_push | commit_push_pr`，带 `actionId`、`commitMessage`、`expectedBranch`（checkout 移动则失败）、`filePaths`、`threadId/projectId`。`packages/contracts/src/git.ts:24-31`、`:135-149`
- 进度阶段 `branch → commit → push → pr`，并有 hook 输出流。`packages/contracts/src/git.ts:32-39`
- 串行执行与 lease 在 `GitWorkflowService.runStackedAction`：同一 checkout 的 branch 变更加锁。`apps/server/src/git/GitWorkflowService.ts:446-455`、`:213-218`
- PR 创建走 source-control provider（不是内置 Octokit）：`GitManager.createPullRequest` → `pushAndOpenPullRequest` → `createChangeRequest`；支持 draft、labels、opened_existing。`apps/server/src/git/GitManager.ts:3439-3505`、`packages/source-control-core/src/server/SourceControlProvider.ts:220-232`
- PR 建好后回写 thread 的 linked PR；push 后刷新 PR 状态。`apps/server/src/git/linkCreatedPullRequest.ts:46-80`、`refreshPushedPullRequests.ts:1-25`

**多 forge 是"纯数据定义 + server driver"两层**：

- `SourceControlDefinition` 是纯数据/纯函数：图标、术语（PR/MR）、URL 解析与生成、checkout 命令、`changeRequestCreateCommand`/`changeRequestCloseCommand` 正则、CLI 名称、凭据字段、remote 识别顺序、issue scope、媒体 URL。`packages/source-control-core/src/shared/definition.ts:268-408`
- driver 每台 server 构建一次，持有该 host 共享的配额/限流状态；向 UI 暴露 sourceControl / discovery / pullRequests / issues / fetchMedia / signIn。`packages/source-control-core/src/server/driver.ts:53-100`
- 内置 8 家：GitHub、GitLab、Forgejo、Bitbucket、Azure DevOps、GitCafe、Cursor Origin、TanStack Source；识别/认领顺序显式配置。`apps/server/src/sourceControl/sourceControlDefinitions.ts:16-27`、`packages/source-control-definitions/src/registry.ts:10-49`
- 特性开关可按 host 隐藏 driver（如 TanStack 私有 beta）。`apps/server/src/sourceControl/builtInDrivers.ts:25-38`

**宿主 CLI 适配而非自建 API 客户端**：

- 认证优先顺序：保存的 token → env token → 宿主 CLI 登录（`gh`/`glab`/`fj`/`gt`/`az`/`cafe`/`origin`）。`docs/user/source-control.md:5-15`
- CLI 进程适配处理平台坑：WSL/headless 上 gh 的 godbus 会漏 dbus-launch，直接禁用 session bus。`packages/source-control-github/src/server/gitHubCliProcess.ts:10-80`
- Agent 自己用 `gh pr create` / `glab mr create` 开 PR 也能被识别并 link（正则来自各 host definition）。`docs/user/source-control.md:70-72`、`apps/server/src/sourceControl/sourceControlDefinitions.ts:32-60`

### A5. 持久化与跨端

- 单一 `statev2.sqlite`（`~/.t3/userdata/` 默认）。`apps/server/src/config.ts:154`、`apps/server/src/serviceLauncher.ts:1140`
- EventSink 一个事务里提交事件、projection、command receipt、outbox；ack 只代表"意图已提交"，不代表副作用完成。`docs/internals/01_architecture.md:30-38`
- 事件日志只保留有界 replay 窗口，**projection 不能从日志重建**；保留事件必须跨版本可解码。`docs/internals/01_architecture.md:52-55`
- provider 会话只是 resume 通道：`provider_session_runtime` 存 `resumeCursor` / `runtimePayload`，历史真值在 projection。`apps/server/src/persistence/ProviderSessionRuntime.ts:25-38`
- 原生 provider 会话可被发现并导入成 thread（v1_import / native thread ref），但导入后历史仍由 T3 投影承载。`apps/server/src/project/AgentSessionScanner.ts:1-50`、`AgentSessionImporter.ts:92-131`
- 跨端：thread detail 是独立订阅，离线时缓存 projection 与 replay cursor，重连不自动全量重放；shell snapshot 刻意是部分快照，缺行不能当作"已删除"。`docs/internals/09_connection-runtime.md:28-55`

---

## B. 与 CloudCLI 差异

| 维度 | T3 Code | CloudCLI | 证据（两侧） |
|---|---|---|---|
| worktree 归属 | thread 资源，launch 时创建并写回 thread | Git 面板 CRUD；"open" 时创建/激活一个 project | T3: `ThreadLaunchService.ts:671-1008`；CloudCLI: `server/modules/worktrees/services/worktree-open.service.ts:31-83` |
| worktree 与 agent | 路径即 agent cwd，先建后派 | session 只有 `project_path`，无 branch/worktree 字段 | T3: `ThreadLaunchService.ts:1225-1244`；CloudCLI: `server/modules/database/schema.ts:195-247` |
| 创建后置动作 | fetch/submodules/setup 脚本/阶段流 | 无；只 `git worktree add` | T3: `packages/contracts/src/worktreeSetup.ts:90-97`；CloudCLI: `worktree-create.service.ts:63-100` |
| 失败清理 | 创建即登记，失败/取消删 worktree+branch | 仅手动 remove；open 会建 project，remove 会 archive project | T3: `ThreadLaunchService.ts:1255-1300`；CloudCLI: `worktree-remove.service.ts:36-83` |
| 自动清理 | 按天/合并/删除/无改动 + 保护规则 | 无 | T3: `packages/contracts/src/settings.ts:1210-1221`；CloudCLI: 无对应文件 |
| 轮次身份 | run 行 + ordinal + checkpoint ordinal | 无 turn 表；turn 由客户端/分页推导 | T3: `.../055_OrchestrationV2.ts:72-87`；CloudCLI: `docs/architecture/04-message-store-and-lazy-loading.md:267-285` |
| 文件快照/回退 | 隐藏 ref + `git restore` + `clean`，限隔离 worktree | 无 | T3: `GitVcsDriver.ts:2402-2455`、`CheckpointRollbackService.ts:346`；CloudCLI: 无 checkpoint 表（`schema.ts:195-247` 全表扫描） |
| 会话回滚 | provider 回滚 + 可选文件回滚，保留审计 | 编辑消息时 provider 原生回滚/分叉，仅对话，不动文件 | T3: `CheckpointRollbackService.ts:470-490`；CloudCLI: `server/modules/websocket/services/chat-websocket.service.ts:519-610` |
| Git 动作 | 一个 action 串 commit/push/PR，带进度 | 分开的 commit/push/publish；无 PR | T3: `packages/contracts/src/git.ts:24-39`；CloudCLI: `server/modules/git/git.routes.ts:615,1440,1511` |
| PR 创建 | 多 forge provider，任何 host | Agent API 内 GitHub Octokit，base 写死 `main` | T3: `apps/server/src/git/GitManager.ts:3439-3505`；CloudCLI: `server/modules/agent/agent.routes.ts:1342,1470` |
| 历史真值 | 自有 projection（provider 只做 resume） | provider JSONL，服务端按 stat 切片 | T3: `docs/internals/01_architecture.md:30-55`；CloudCLI: `docs/architecture/04-message-store-and-lazy-loading.md:10-17,382-420` |

### B1. CloudCLI 的 worktree 为什么"不是"执行单元

- `createWorktree` 只做 Git：路径固定为 `<repoParent>/<repoName>-worktrees/<sanitizedBranch>`，已存在则 409，分支已 checkout 则 409。`server/modules/worktrees/services/worktree-create.service.ts:52-104`
- `openWorktreeAsProject` 校验路径确属该仓库的 worktree，然后 `createProject` / `restoreProject`，把 worktree 变成一个 **project 行**；之后的 session 通过 `project_path` 间接落在这里。`worktree-open.service.ts:31-83`
- 因此"绑定"是手动、一次性、项目级的；session 行没有 branch/worktreePath，worktree 也没有所属 session、setup、owner、创建阶段、失败回滚。`server/modules/database/schema.ts:195-247`
- 合并语义本身不差：要求源与目标都干净，冲突时 `git reset --merge` 整体回退并回传冲突文件，默认不自动解冲突。`worktree-merge.service.ts:50-157`。这块**不需要重做**。

### B2. CloudCLI 的 checkpoint 类似物：只有"对话回滚"

- 编辑消息会走 `chat.edit-send`：Claude 用 resume anchor，Codex 只能 `thread/fork` 再切过去；被丢弃的 transcript 记入 `superseded_provider_sessions`。`chat-websocket.service.ts:519-610`、`server/modules/providers/services/sessions.service.ts:908-945`、`schema.ts:390-412`
- 这条链**完全不动工作区文件**；`resolveEditAnchor` / `rewindSession` 的契约里没有任何文件快照。`server/shared/interfaces.ts:282-310`
- 结论：CloudCLI 已有"对话级 Edit from here"，缺的是"文件也能退"与"每轮 diff"。这两件共用一套快照基建。

---

## C. 可借鉴项

### C1. 把 worktree 变成会话的执行单元（P0，成本 M）

**做法**（按 t3 的最小闭环，不做 task folder / 多 repo）：

1. `sessions` 增列 `branch`、`worktree_path`（SQLite `ALTER TABLE` 可加），新建会话时若项目是 Git repo 且用户选"隔离"，先建 worktree，再以该路径作为 provider 进程 cwd。
2. 创建流程固定为 `fetch?(可选) → checkout → setup-script → agent`，失败或用户取消时删除刚建的 worktree 与分支；只有已把路径写进 session 行之后才不再回滚（t3 的 `workspaceRecorded` 闸门，`ThreadLaunchService.ts:1000-1015,1255-1268`）。
3. 分支命名沿用现有能力：首条消息生成语义分支名，失败/冲突回退临时名（`ThreadLaunchService.ts:738-758`）；CloudCLI 现有 `autogenerateBranchName` 可复用（`agent.routes.ts:1363`）。
4. setup 脚本从项目配置读（`runOnWorktreeCreate`），先同步 spawn + 超时，**不要**抄 t3 的终端 sentinel 机制（那是为"脚本在真实终端里跑、可见可交互"服务的，成本高）。
5. 清理交给策略：完成后 N 天 / PR 合并 / 会话删除 / 无改动；保护有未提交改动或仍被活跃 session 引用的 worktree。语义对齐 T3 `settings.ts:1210-1221`，但 CloudCLI 必须按 `user_id` 隔离，且删除前确认没有其他用户的活跃 session 指向同一路径。

**验收**：两个会话对同一仓库并行改同一文件互不影响；创建失败后仓库 `git worktree list` 无残留、分支被删；重启服务后缺失 worktree 能被识别（可先只报告不自动重建）；session 列表能显示 branch/worktree。

**风险**：磁盘与依赖安装时间；多用户环境下"共享 worktree"必须拒绝而不是复用；UI 上 worktree 与 project 的概念重叠（当前 open 会建 project，需要决定是保留 project 壳还是改 session 字段；建议**保留 project 行做导航，session 字段做执行绑定**，迁移成本最低）。

**与 Orca B2 重叠**：同一目标。t3 更优的是**生命周期与回滚**（登记-失败删除-重启恢复-清理策略）与**阶段可观测**；Orca 更优的是 `.worktreeinclude`（带 `.env` 等未跟踪文件）与"落后基线拒派"。CloudCLI 可先取 t3 的生命周期，`.worktreeinclude` 用现有复制能力补，stale-base 闸门本期不做。

### C2. worktree 创建阶段流 + 恢复/清理（P1，成本 M）

**做法**：把 C1 的创建过程做成服务端快照流（thread/session 维度）：`phase`、`stages[]`（pending/running/done/skipped/warning/failed）、`percent`、`tail`、`error`，通过现有 WS 推送；完成后保留 30s 再清。参考 `packages/contracts/src/worktreeSetup.ts:25-70`、`WorktreeSetupTracker.ts:173-301`。恢复先做"检测 + 报告"，自动重建放二期（t3 的 `restoreMissingWorktree` 处理了半成品 submodule 与残留目录，`restoreMissingWorktree.ts:103-205`）。

**验收**：前端能看到"正在 checkout / 正在跑 setup"；失败时错误可见且 worktree 已清；服务重启后 UI 能标出缺失 worktree。

**风险**：阶段事件与现有 session WS 广播的频道/顺序；不要把阶段快照无限累积（t3 用 30s retention + 1-slot sliding mailbox，`WorktreeSetupTracker.ts:98,389-411`）。

### C3. 轮次快照 + "Edit from here 连文件一起退"（P1，成本 H；**前置 C1**）

**做法**：

1. 每轮开始拍基线，轮末拍终态，存隐藏 ref：`refs/cloudcli/checkpoints/<sessionScope>/ordinal/<n>`。实现用临时 index + `write-tree` + `commit-tree` + `update-ref`，不碰用户分支（`GitVcsDriver.ts:1368-1400,2050-2080`）。
2. 轮次 diff 直接由相邻快照算 patch/numstat；过滤"不是本轮作者"的路径需要 T3 的 `listAuthoredPaths` 思路，否则 `pull/merge` 的文件会污染轮次 diff（`CheckpointStore.ts:108-111`）。
3. `chat.edit-send` 已有对话回滚；在它之上增加可选 "revert files too"：先确认 session 独占 worktree，再 `git restore --source=<ref> --worktree --staged` + `git clean -fd`，恢复前拍 `pre-rewind`，失败反序还原（`GitVcsDriver.ts:2402-2455`、`CheckpointService.ts:903-978`）。
4. **硬门槛**：`worktree_path` 为空（会话跑在主 checkout）时**拒绝**文件回退，只允许"对话回退 + 保留改动"。这是 t3 的 `shared-workspace` 拒绝（`CheckpointRollbackService.ts:346`），也是 CloudCLI 多会话共享主 checkout 时的唯一安全做法。
5. 回滚后把被丢弃的 run 标 `rolled_back` 而非删除，作为审计；与 `superseded_provider_sessions` 的现有语义并存（一个记 app 轮次，一个记 provider transcript）。

**验收**：轮次 diff 只含该轮改动；"revert files" 后 `git status` 与快照一致；共享 checkout 下按钮不可用且服务端也拒绝；并发 session 不会看到对方文件被改；回滚失败时工作区回到回滚前而不是半成品。

**风险**：Git index lock（t3 专门映射了 `GIT_INDEX_LOCKED` 文案，`CheckpointRollbackService.ts:92-99`）；大仓库每轮快照的 CPU/磁盘（t3 用采集 index 缓存与 5s 基线预算压低，`checkpointCaptureIndex.ts:12-19`）；submodule / sparse 的边界；快照 ref 的 GC（T3 在删除 thread 时清 ref，`storageCleanup.ts:2154-2205`）。

**值不值得做**：值得，但**排在 C1 之后**。它带来的差异是"每轮可审计的 diff + 编辑消息同时回退文件"，这是 CloudCLI 现在唯一完全没有、且与 agent 工作流强相关的能力。若 C1 不做，文件回退会变成跨 session 的数据破坏，坚决不做。

### C4. commit→push→PR 堆叠动作，CLI 优先的多 forge（P1，成本 M）

**做法**：

1. 后端加一个 `git.runStackedAction` 语义的端点：`action ∈ {commit,push,create_pr,commit_push,commit_push_pr}`，带 `expectedBranch`（checkout 变了就失败）、可选 `filePaths`、以及 `commit→push→pr` 的阶段进度。参考 `packages/contracts/src/git.ts:24-39,135-149`。
2. PR 创建不要复制 T3 的 8 家 provider。先做**宿主 CLI 适配层**：按 remote host 选 `gh` / `glab` / `fj|gt` / `az`，执行 create 命令并解析输出 URL；失败回退到现有 GitHub Octokit。T3 的 host definition 里 `changeRequestCreateCommand` 正则可直接借用（`definition.ts:313-322`），认证顺序（token→env→CLI）也照抄（`docs/user/source-control.md:5-15`）。
3. 把 `create_pr` 的结果回写 session 的 linked PR，并在 push 后刷新状态（`linkCreatedPullRequest.ts:46-80`、`refreshPushedPullRequests.ts:1-25`）。
4. 修掉现有 Agent API 的三个硬编码：**GitHub-only**、`baseBranch='main'`、在主 checkout 上 `git checkout -b`（`agent.routes.ts:1342,1364,1380,1470`）。至少让 base 取 remote HEAD / 项目默认分支，并让分支创建发生在 C1 的 worktree 内。

**验收**：GitHub/GitLab/Gitea 三家的 remote 都能从 Git 面板一键开 PR；checkout 被切走后动作失败而非误提交；推送被拒时不显示"PR 已创建"；PR 出现在 session 的 linked items。

**风险**：六家认证矩阵（CLI 未登录、token 权限不足、自建 host）；CLI 输出解析脆弱（T3 用正则 + URL 解析双层，`sourceControlDefinitions.ts:32-60`）；不要把 issue tracker / PR review 一起做进来（T3 那部分是数千行，CloudCLI 没有对应产品面）。

### C5. 项目级 setup/settle 脚本（P2，成本 S）

**做法**：项目配置增加 `runOnWorktreeCreate` / `runOnSettle` / `stopOnSettle` 三个布尔（可直接放现有 project 配置 JSON），语义照 T3（`t3ProjectFile.ts:38-55`）；执行只在隔离 worktree 内，无 worktree 的 session 跳过 settle。CloudCLI 已有定时任务和进程管理，直接 spawn 即可。

**验收**：新 worktree 自动装依赖；settle 后 build 产物被清理；脚本失败不阻塞 agent（async 默认）除非显式关掉。

**风险**：脚本是用户代码，必须限制在 worktree cwd 与既有权限模型内；不要引入"项目脚本可被远程链接触发"的面（T3 专门对 link 来源跳过 setup，`ProjectSetupScriptRunner.ts:54-61,465-466`）。

---

## D. 不适用项及理由

| 项 | 理由 |
|---|---|
| 整套事件溯源 orchestrator + projection 取代 provider JSONL | T3 的事件日志只保留有界 replay 窗口，projection 不能重建（`docs/internals/01_architecture.md:52-55`）——它买到的是"同事务读模型 + outbox 幂等"，不是"完整重放"。CloudCLI 迁移会直接冲撞 `docs/architecture/04` 的分页/懒加载/锚点不变量，收益与风险不成比例 |
| run / run_attempt / node 三层执行树 | T3 支撑 subagent、task folder、多 provider 切换；CloudCLI 没有 subagent 编排，三层表会变成空转 |
| task folders（多 repo 的 worktree 容器）、custom `worktreeLayout` shell、sparse checkout、submodules 全矩阵 | 都是 T3 的多 repo/大型仓适配（`t3ProjectFile.ts:100-143`、`restoreMissingWorktree.ts:272-320`）；CloudCLI 单项目单 checkout，做了没有用户 |
| APFS CoW checkout cache、git-lfs 私有 object 隔离、capture index 缓存 | 纯性能优化，前置是每天大量建 worktree；CloudCLI 还没有这个量 |
| 多 environment / Client / relay / environment auth / PR sharing across environments | T3 是"多端控制多台环境"，CloudCLI 是单服务多用户（`docs/internals/01_architecture.md:7-15`、`09_connection-runtime.md`）；直接搬会破坏 CloudCLI 的账号模型 |
| provider capability matrix 全量（fork/handoff/context budget/rollback snapshot） | 与 CloudCLI 现有 "provider 实现可选方法" 的适配方式重复（`server/shared/interfaces.ts:282-310`）；只取本报告用到的 `supportsConversationRollback` 等价物即可 |
| PR review guide、issue tracker、Linear/Jira、PR watch | 产品面不同，T3 对应数千行；不属于本维度借鉴范围 |
| 自动解冲突 | 两边都明确不做：T3 的 worktree 合并/回滚不自动解冲突，CloudCLI 现有 `worktree-merge` 冲突即整体 abort（`worktree-merge.service.ts:100-140`）。保持 |
| 假设"`.t3/setup-*` 标记文件" | 不存在。setup 完成靠终端 sentinel（`ProjectSetupScriptRunner.ts:141-151`），仓库内 `.t3/` 只用于 sparse 模式文件（`t3ProjectFile.ts:135-143`） |

---

## E. 与 Orca 方案 B2 / C3 的重叠

| Orca 方案项 | 重叠 | T3 的更优实现 | 对 CloudCLI 的取舍 |
|---|---|---|---|
| **B2 每 worker 独立 worktree** | 同一目标：隔离执行目录 + setup + 失败不污染 | **更优**：worktree 是 thread 的资源而非 dispatcher 的资源——launch 输入、写回 thread 元数据、失败/取消回滚、重启恢复、阶段流、按策略 GC（`ThreadLaunchService.ts:671-1300`、`WorktreeSetupTracker.ts:173-301`、`storageCleanup.ts:129-199`）。**不如 Orca**：`.worktreeinclude` 拷贝未跟踪文件、落后基线的拒派闸门（T3 只有 base 失效回退） | 取 T3 的完整生命周期；`.worktreeinclude` 与 stale-base 作为 B2 的补充，不替换 |
| **C3 自有 append-only journal** | 都想摆脱"provider JSONL 是唯一真值" | T3 实际上是 **event log + projection + outbox**，且日志有界不可重建（`01_architecture.md:52-55`）；它的价值在"轮次边界由服务端裁决"（run 完成 ≠ 快照落定，`01_architecture.md:56-63`）与"副作用幂等"，而不是 journal 重放 | **拆开看**：不要建 journal；只借鉴"轮次 settle 屏障"——任何快照/PR 副作用提交前，该轮对用户显示为"仍在保存"，命令排队（`Orchestrator.ts:3691-3724`）。这比 Orca 的 journal-store 更贴合 CloudCLI 现状 |
