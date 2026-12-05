# 调研证据 06：T3 Code 扩展生态 / 自动化 / 技能 / 密钥 / 第三方集成

> 只读调研（2026-12-05）。路径前缀 `t3/` = `/Users/selier/Projects/open_projects/t3code`，`cloudcli/` = `/Users/selier/Projects/open_projects/cloudcli`。
> 前序方案：`cloudcli/docs/research/CloudCLI借鉴Orca能力-方案.md`（下称「Orca 方案」，D2 入站 webhook / D3 技能与插件 / A1 凭证加密）。

## 0. 一句话结论

T3 在这一维度最值钱的不是「生态规模」，而是三个**结构性约束**：能力必须落在 service 上并由 MCP 工具/定时任务复用（`t3/AGENTS.md:61`）；事件入口统一走「签名 + 去重 + 限流 → 启动一次 run」；凭据在配置/协议/transcript 里只出现**引用**，真值只在 secret store 或外部 provider。CloudCLI 的明文落库问题**不能**被 T3 的引用模型替代（T3 自己的 secret store 也是 0600 明文文件，`t3/apps/server/src/auth/ServerSecretStore.ts:174-175,233-235`），但引用层能显著缩小暴露面，和 A1 加密是互补而非二选一。技能发现上 CloudCLI 已经比 T3 更完整，**不要反向移植**；插件能力模型 T3 也没有可借鉴的更强实现。

---

## A. T3 Code 现状

### A1. Skills：不自建分层，吃各 CLI 原生目录 + 一处「禁用」开关

- 仓库只带**一个**面向用户的技能文件：`t3/skills/t3-workflows/SKILL.md:1-6`，教 agent 写 durable workflow。它不是运行时注入，而是文档要求用户手动拷进 agent 的 skills 目录：`t3/docs/user/workflows.md:15`（`~/.claude/skills/` 或 `~/.agents/skills/`）。T3 没有 Orca 那种「桩 + 全文按版本拉取」的三层，也没有 canonical 写入器。
- 发现与调用完全交给 provider 原生能力，T3 只做归一化展示与禁用：
  - Claude：`discoverClaudeSkills(settings, cwd, environment)` 后过滤 `enabled && userInvocable !== false`，见 `t3/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:6588-6604`；Claude 的技能根是 `<CLAUDE_CONFIG_DIR>/skills`、项目 `.claude/skills` 与已启用插件，见 `t3/docs/user/providers-claude.md:38`。
  - Codex：通过 thread config 的 `skills.config` 下发 `{name, enabled:false}`，见 `t3/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts:1834-1842`。
  - 禁用是**环境级 + 项目级三态**（`true` 隐藏、`false` 在该项目恢复），见 `t3/docs/user/tools.md:74`；只有 Claude/Codex/OpenCode 能生效，其它 provider 坦白不支持。
- 调用细节有一处值得抄的兼容处理：Claude 只展开「本回合最后一个」`/skill`，且 `userInvocationOnly` 的技能会被 Claude 的 Skill 工具拒绝，于是 T3 把前面的 mention 改写成「按此路径读取」的普通文本，见 `t3/apps/server/src/provider/Drivers/ClaudeSkillDispatch.ts:40-59`。
- 技能列表进入 provider 快照（`skills: ReadonlyArray<ServerProviderSkill>`），见 `t3/apps/server/src/provider/CodexProvider.ts:168` 与 `t3/apps/server/src/provider/ProviderRegistry.ts:204`，供 composer 的 `$` 菜单使用（`t3/docs/user/composer.md:132-137`）。

**判断**：T3 的技能模型是「少管、吃原生」，不是三层分发。它真正可借鉴的只有两点：给自家自动化能力配一份可被 agent 阅读的 first-party skill；以及把「禁用」做成环境/项目三态并映射到各 provider 原生开关。

### A2. MCP / 工具暴露：service method → 工具包装 → 访问策略，三层解耦

- 规则写在 `t3/AGENTS.md:61`：「用户触发的能力应该是 service methods，MCP tools 和 scheduled tasks 可达，而不是内联 handler 代码。」
- 落地结构（以编排能力为例）：
  1. **Service**：`t3/apps/server/src/mcp/OrchestratorMcpService.ts` 持有 `scheduleTask / updateScheduledTask / listScheduledTasks / deleteScheduledTask / requestSecret / createThreads / …` 等方法。
  2. **Tool 声明**：`t3/apps/server/src/mcp/toolkits/orchestrator/tools.ts:175,188,202,214` 定义 `schedule_task / list_scheduled_tasks / delete_scheduled_task / request_secret` 等；工具只声明 schema 与 `dependencies`，不含业务逻辑。
  3. **Handler 转发 + 策略**：`t3/apps/server/src/mcp/toolkits/orchestrator/handlers.ts:92-140` 把参数交给 service；外层用 `McpToolAccess.either / reads / writes / actsAsCaller / startsThreads` 做访问分类，见 `t3/apps/server/src/mcp/McpToolAccess.ts:1-80`。
- 工具按域拆成 toolkit 目录：`t3/apps/server/src/mcp/toolkits/{orchestrator,thread,issues,workflow,worktree,project,pullRequests,preview,message,environment,attachment,device,feedback,html,theme,toolSearch}`。issue 工具直接声明能力门槛与副作用，例如 `list_issues / read_issue / create_issue / comment_on_issue / set_issue_state`，见 `t3/apps/server/src/mcp/toolkits/issues/tools.ts:244,270,284,310,333`。
- 工具多到会挤占上下文时，有**延迟暴露**：`tool_search` / `tool_call` 先只给一小撮直连工具，搜索后再把命中工具列进 session，见 `t3/apps/server/src/mcp/McpToolExposure.ts:5-14,80-130`；provider 侧可用 `deferred / deferred-proxy` 模式（同文件 `search()` 分支）。
- 工具的服务对象是「在本产品内跑的 agent」：Claude/Codex 等适配器把 T3 自己的 MCP server 注入会话（Codex 的 `mcp_servers.<name>`，含 `t3-code-direct` 变体，`t3/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts:1812-1842`）。

### A3. 自动化：定时任务只是「一次 run」，复杂编排交给 durable workflow

**定时任务（single prompt on a timer/webhook）**

- 四种 schedule：`interval / fixed_time / once / webhook`，见 `t3/packages/contracts/src/scheduledTask.ts:180-213`；`webhook` 的 `nextScheduledRunAt` 恒为 null（不参与轮询），见 `t3/apps/server/src/scheduledTasks/Schedule.ts:21`。
- 任务行本身带 `threadMode(new_thread|continue|fresh_session)`、`projectId`、`modelSelection`、`runtimeMode`、`interactionMode`、`createdBy` 等，见 `t3/packages/contracts/src/scheduledTask.ts:249-280`。也就是说「谁来跑、跑在哪个 thread、用什么模型」是任务的一等字段。
- webhook 入口的安全模型（比 CloudCLI 现有的出站 webhook 完整得多）：
  - 端点形如 `/api/hooks/<16 hex>/<token>`，URL 最后一段是 token，日志里要抹掉，见 `t3/apps/server/src/scheduledTasks/webhookUrlToken.ts:1-9`。
  - HMAC 签名：可配 header/prefix/encoding，`Mac.hmacSha256` 校验，比较用 `timingSafeEqual`，见 `t3/apps/server/src/scheduledTasks/webhookVerification.ts:17-40`。
  - body 上限 1 MiB（`webhookRoute.ts:19`），超限 413；限流 60 次/分返回 429（`t3/apps/server/src/scheduledTasks/webhookRoute.ts:133`）。
  - 去重/replay：以渲染后的 prompt 做 sha256 key，`dedupe.replayKey` 命中即丢弃，`dedupe.coalesceKey` 合并，键保留 7 天，见 `t3/apps/server/src/scheduledTasks/webhookDedupe.ts:9-56`。
  - prompt 模板支持 `{{body.path}} / {{headers.name}} / {{query.name}} / {{body}} / {{request}}`（`t3/packages/contracts/src/scheduledTask.ts:205-207`）。
- 入站 webhook 与定时任务最终走同一条「启动一次 run」路径（`ScheduledTaskService`），并可与 relay 的签名投递证明配合（`RelayDeliveryProof`，`t3/apps/server/src/scheduledTasks/webhookRoute.ts:37-79`）。

**Durable workflow（Labs）**

- 触发源：`schedule / webhook / issues / pullRequests`，见 `t3/apps/server/src/workflows/triggers.ts:14-46`；`every / daily / webhook / issuesOpened / pullRequestsOpened` 分别是构造器（`:62,:104,:125,:171,:184`）。
- 引擎：60 次/分/hook 的限流（`t3/apps/server/src/workflows/WorkflowEngine.ts:121,698`），步骤结果落库、重启重放，运行可 `sleep / wait / ask / queue / invoke`（`t3/apps/server/src/workflows/WorkflowStore.ts:32-120`、`stepServices.ts:1-16`）。
- CLI 与运维面：`t3 workflow hooks / start / list / show / resume / cancel / questions / signal / withdraw / store`，见 `t3/docs/user/workflows.md:37-65`；hook 的 secret path、>1 MiB 拒绝、60 runs/min、`X-GitHub-Delivery` 去重也写在同一文档 `:63-65`。
- 事件触发到 `agent` 步骤时，会在一个隐藏 thread 里起真实 turn（`t3/apps/server/src/workflows/WorkflowAgents.ts`、`WorkflowAgentThreads.ts`），即「事件 → run → thread」的完整链路。

### A4. 第三方集成：definition（共享、可序列化）/ driver（服务端实现）/ registry（组合根）

T3 的 forge 与 issue tracker 都按同一套方式扩展，核心包不 import 任何厂商：

- **共享定义层**：`t3/packages/source-control-core/src/shared/definition.ts:268-410` 的 `SourceControlDefinition` 是纯数据 + 纯函数（URL 解析、术语、`recognizeRemote`、settings schema、媒体 URL、关闭 PR 的 CLI 正则等），客户端与服务端共用；`makeSourceControlDefinitionRegistry` 提供 `claimChangeRequestUrlsFirst` / `recognizeRemotesIn` 两种声明顺序（`:776-792`），解决「GitHub 与 Forgejo 路由相同」「GitLab `/-/` 与嵌套路径」这类归属冲突。
- **服务端驱动层**：`t3/packages/source-control-core/src/server/driver.ts:70-100` 的 `SourceControlDriver { kind, definition, make }`，`make` 返回 `SourceControlProvider + discovery + pullRequests + issues + fetchMedia + signIn`；服务依赖（HttpClient/FileSystem/Digest/RateLimit/Host）由 core 注入。发现规格分 `cli / managed-cli / api` 三种，见 `t3/packages/source-control-core/src/server/discovery.ts:35-75`。
- **组合根**：`t3/packages/source-control-definitions/src/registry.ts:18-45` 只做「按顺序列出 definition」，`t3/apps/server/src/sourceControl/sourceControlDefinitions.ts:18-30` 只做「按同一顺序列出 driver」，新增一家 forge = 新增一个 package + 两处各加一行，core 不动。
- **Issue tracker 的两种形态**：git host 自带的 issue 能力挂在 driver 的 `instance.issues` 上；Linear/Jira 这类需要独立凭据的挂在 `STANDALONE_TRACKERS`，见 `t3/apps/server/src/issue/IssueTrackerRegistry.ts:37-45`。`IssueTrackerApi` 用 `capabilities` 声明可选能力（create/comment/labels/assignees/reactions/templates），调用方只调用被声明的可选方法，见 `t3/packages/source-control-core/src/server/IssueTracker.ts:110-210`；`StandaloneIssueTrackerApi` 额外提供 `probeCredential`（连接前先验证凭据并返回账号与 scope）与 `standalone` 描述符（`:226-247`）。
- **凭据按账号存 secret store**：每个 standalone tracker 的凭据名 = `issue-tracker-<kind>-account-<id>-token`，值为 JSON（token + fields）或裸 token，见 `t3/apps/server/src/issue/IssueTrackerHostLive.ts:21-52`；连接流程在 `t3/apps/server/src/issue/IssueTrackerConnections.ts:1-8,60-75`（先 probe 再存，删除账号时清绑定）。

### A5. 密钥模型：引用在配置/协议里，真值在 store 或外部 provider

四层，互相独立：

1. **引用类型**：`SecretReference { provider, reference }`，注释写明「secret 本身永不存储」，见 `t3/packages/contracts/src/secretReference.ts:20-28`。
2. **设置字段**：`SettingsSecretValue = TrimmedString | SecretReference`，类型一写就声明了「表单可选 secret provider，服务端为消费方读取」，见 `t3/packages/contracts/src/settingsSecretValue.ts:10-16`；当引用读不到时抛 `SettingsSecretUnresolvedError`，**不会静默回退**成空字符串（同文件 `:40-60`），避免悄悄换账号。
3. **provider 扩展点**：共享 `SecretProviderDefinition`（kind/label/configSchema/isReference/placeholder）与 `makeSecretProviderDefinitionRegistry`，见 `t3/packages/secret-provider-core/src/shared/definition.ts:15,24`；服务端 `SecretProviderDriver` 只暴露 `read(config, references)`，见 `t3/packages/secret-provider-core/src/server/driver.ts:16,29`；`SecretResolver` 做缓存、并发锁、`fresh` 重读与 `invalidate`，见 `t3/packages/secret-provider-core/src/server/SecretResolver.ts:1-20,80-120`。
4. **内置实现**：只有 1Password（`t3/packages/secret-provider-definitions/src/registry.ts:1-10`、`t3/apps/server/src/secrets/secretProviderDefinitions.ts:1-8`）。引用语法用正则限制在 `op://vault/item/field`（`t3/packages/secret-provider-onepassword/src/shared/definition.ts:25-36`）；读取走 `op read --cache=false --account=... --no-newline`，批量用 `op inject` 一次解锁（`t3/packages/secret-provider-onepassword/src/server/driver.ts:18-70`）。
5. **secret store（T3 自己的落盘）**：目录 0700、文件 0600、临时文件写完再 rename，见 `t3/apps/server/src/auth/ServerSecretStore.ts:174-175,233-235`。**是明文文件，不是加密存储**。

两个「不落明文」的关键场景：

- **设置/协议/日志**：settings.json 里只存引用；agent 保存的 MCP key 写成 `{value:"", valueRedacted:true}`，服务端从 secret store 取，见 `t3/apps/server/src/mcpServerSecrets.ts:1-5`。
- **agent 向用户要密钥**：`request_secret` 工具让用户在弹出的卡片里输入，结果只返回**一次性 `secretRef`**（`Spent by this save`）或 24h 有效的 owner-only 文件；值不进 transcript、不进模型上下文、不进客户端，见 `t3/packages/contracts/src/orchestratorMcp.ts:940-1000`、`t3/apps/server/src/secrets/SecretRequests.ts:1-11,30-45`。可交付形态分 `secretRef`（给 T3 工具用）与 `file`（给 shell 命令用），后者还支持多字段（账号+密码）。

---

## B. 与 CloudCLI 的差异

### B1. Skills

| 维度 | T3 | CloudCLI |
|---|---|---|
| 产品侧技能发现 | 交给各 provider 原生根，T3 只归一化 | 已有 per-provider adapter + 共享扫描器：`server/modules/providers/services/skills.service.ts:8-25`、`server/shared/types.ts:1115-1205`、`server/shared/utils.ts:1046-1170` |
| 根矩阵 | 文档级（Claude/Codex/Antigravity 各自） | 已覆盖 claude/codex/cursor/opencode/dsh/pi/zcode/omp/workbuddy 等十余家，含 `.agents/skills` 兼容根与去重，见 `server/modules/providers/README.md:235-242` |
| 写技能 | 无产品化写入器 | `addProviderSkills / removeProviderSkill`（`skills.service.ts:20-38`），支持整目录与附件 |
| 禁用 | 环境级 + 项目级三态，映射到 Claude/Codex/OpenCode 原生开关（`t3/docs/user/tools.md:74`） | **缺失**：只有 list/add/remove，没有「隐藏某技能」 |
| first-party 技能 | 每个自动化特性配一份可读 SKILL.md（`t3/skills/t3-workflows/SKILL.md`） | `.agents/skills/` 22 个目录是**仓库开发技能**（`cloudcli/AGENTS.md:3-7`），不是产品交付 |
| 调用兼容 | `userInvocationOnly` 回退成文件路径（`ClaudeSkillDispatch.ts:40-59`） | 未验证有同等处理 |

**结论**：CloudCLI 在技能发现/写入上领先，不要移植 T3 的发现模型；缺的是「禁用」和「为自家能力写技能文件」这两件小事。

### B2. MCP / 服务方法暴露

- CloudCLI 的 MCP 是**配置代理**：把用户/目录里的 MCP server 写进各 CLI 的配置文件，见 `cloudcli/server/modules/providers/shared/mcp/mcp.provider.ts:14-50`；对 agent 暴露自家能力的只有浏览器 MCP（`browser_create_session` 等 15 个工具，`cloudcli/server/modules/browser-use/browser-use-mcp.ts:92-262`），由 `cloudcli/server/modules/browser-use/browser-use.service.ts:111-162` 注入。
- CloudCLI **没有**把定时任务、会话、项目、通知等能力做成 agent 可达的 MCP 工具；这些只有 REST（`api_keys` 供外部程序调用，`cloudcli/server/modules/database/repositories/api-keys.ts:1-14`）。
- T3 则把编排/会话/定时/issue/workflow 全部工具化，且有访问策略层与延迟暴露（A2）。

### B3. 自动化

| 维度 | T3 | CloudCLI |
|---|---|---|
| 定时任务 schedule | interval / fixed_time / once / **webhook**（`t3/packages/contracts/src/scheduledTask.ts:180-213`） | once / interval / daily / weekly（`server/modules/scheduled-tasks/services/scheduled-task-schedule.service.ts:8-14`） |
| 事件触发 | webhook（HMAC+token+去重+限流）、issue/PR 轮询、workflow 信号（A3） | **无**：路由只有 CRUD + enabled + run + runs（`server/modules/scheduled-tasks/scheduled-tasks.routes.ts:106-172`），`grep webhook` 无命中 |
| 运行形态 | `threadMode` 可选新 thread/续聊/新 session；任务绑定 model/runtime/interaction（`t3/packages/contracts/src/scheduledTask.ts:249-280`） | 每轮固定新建 session（`server/modules/scheduled-tasks/services/scheduled-task-dispatcher.service.ts:78`），`runDetachedChatTurn` 跑 unattended（`:88`） |
| 调度器 | 服务端 run/step 落库、重启恢复（A3） | 30s 轮询、最多 2 并发、超限记 skipped（`scheduled-task-dispatcher.service.ts:22,32,139,290`） |
| 去重/补跑 | replay key 7 天、coalesce、错过 >10 分钟跳过 | 无 replay/coalesce；只有 `once` 语义 |
| 编排 | durable workflow（步骤检查点、等待、人工审批、并发池） | **无**；`taskmaster` 只是只读探测用户 `.claude.json` 里有没有 TaskMaster MCP（`server/modules/taskmaster/taskmaster.service.ts:1-10`） |
| 通知/出站 | 无独立通知域，webhook 是任务入口 | 出站通知多通道：desktop / bark / webhook / web push（`server/modules/notifications/services/notification-orchestrator.service.ts:301,306,319`），但 webhook 明确是 outbound（`webhook-notifications.service.ts:9-11`） |

### B4. 第三方集成

- CloudCLI 没有 forge/issue tracker 域；只有 GitHub token 用于项目 clone（`cloudcli/server/modules/database/repositories/github-tokens.ts:5,15`）。
- CloudCLI 的插件是**前端 UI/子进程插件**：manifest 必填 `name/displayName/entry`，`type` 仅 `react|module`，`slot` 仅 `tab`，`permissions` 只是字符串数组（`cloudcli/server/modules/plugins/plugin-registry.service.ts:29-30,59-110`），没有能力枚举、没有同意、没有内容哈希。插件 server 子进程只保留最小 env（`plugin-process.service.ts:23-49`），但**继承 HOME、同 OS 用户、无沙箱**。
- 插件密钥存在 `plugins.json` 的 `secrets` 里（`plugins.service.ts:151-152`），经 `x-plugin-secret-*` 头转发给插件进程（`plugins.routes.ts:37-46`）。文件权限 0600，但仍是明文。

### B5. 密钥

- CloudCLI：`api_keys.api_key` 明文、`user_credentials.credential_value` 明文，见 `cloudcli/server/modules/database/schema.ts:16-24,29-38`；写入与读取都是裸值（`repositories/api-keys.ts:13-14,31-39`、`repositories/credentials.ts:24-38,70-80`）。
- T3：配置/协议/transcript 只出现引用或用后即弃的 ref；但自己的 store 仍是 0600 明文文件。**两者的「落盘明文」问题相同，T3 多了一层「值不进配置/协议/日志」的隔离。**

---

## C. 可借鉴项（优先级 / 成本 / 风险 / 验收）

> 排序原则：先做「不改现有插件体系、能独立落地、直接降低泄露面或补上事件入口」的项。

### C1（P0，成本 M，风险 中）凭据「引用化」+ 一次性 ref，作为 A1 加密的补强

**借什么**

- 配置/API 响应里只存 `{provider, reference}`，不存值（`t3/packages/contracts/src/secretReference.ts:20-28`、`settingsSecretValue.ts:10-16`）。
- agent 要密钥时走「卡片 → 一次性 ref / owner-only 文件」，值不进 transcript/模型上下文（`t3/packages/contracts/src/orchestratorMcp.ts:940-1000`、`t3/apps/server/src/secrets/SecretRequests.ts:1-11`）。
- 服务端自己持有值时用「redacted 标记 + storedAs」避免回写覆盖（`t3/apps/server/src/mcpServerSecrets.ts:1-5`）。
- 读不到引用要**失败**而不是回退空串（`settingsSecretValue.ts:40-60`）。

**怎么落到 CloudCLI**

- 新增 `secret_refs` 表（id、user_id、provider、reference、created_at）与会话内一次性 `secret_requests` 记录；`user_credentials` 增加 `value_ref` 列，`credential_value` 只在迁移期保留，读写路径切到「有 ref 用 ref，否则用旧列」。
- 暴露给 agent 的钥匙请求工具，先在浏览器 MCP 之外单独起一个内部 MCP（或 REST + 前端卡片），返回 `{status:'saved', secretRef}`，消费方按 ref 取用后作废。
- **不要**把「引用」误当加密：`credential_value` 的存量仍要 A1 处理（主密钥 + 版本号 + nonce，见 Orca 方案 A1，`:144-153`）。

**验收**

- `GET /api/settings/credentials` 与任何 RPC 响应中不出现明文；日志/错误体不含值。
- agent 会话 transcript 与模型上下文中搜不到用户输入的密钥。
- 引用的 provider 不可用时返回明确错误，不回退到其它账号。
- 一次性 ref 二次使用被拒。

### C2（P1，成本 M，风险 中）入站 webhook 作为事件入口（与 Orca D2 重合，T3 实现更贴合 CloudCLI）

**借什么**

- 端点 token + HMAC 签名（header/prefix/encoding 可配）+ `timingSafeEqual`（`t3/apps/server/src/scheduledTasks/webhookVerification.ts:17-40`）。
- 1 MiB body 上限、60/min 限流（`webhookRoute.ts:19,133`）。
- replay/coalesce 双键去重，键保留 7 天（`webhookDedupe.ts:9-56`）。
- prompt 模板 `{{body.path}}` 等，且对不可信输入做 `<webhook-data-…>` 包裹与 `$`/`@`/`/` 中和（`t3/docs/user/project-settings.md:66`），防止 payload 触发技能/命令。
- 与现有定时任务共用「启动一次 run」路径，避免两套执行器。

**怎么落到 CloudCLI**

- 在 `scheduled_tasks` 上增加 `schedule_kind='webhook'` 与 `webhook_secret_hash`、`dedupe_json`、`filters_json`；新增 `/api/hooks/:taskId/:token` 路由，复用现有 `runDetachedChatTurn`。
- 出站 webhook 的 URL/DNS 策略（SSRF 防护）**不能**直接用于入站；入站要自己加 body 上限、签名、时间窗（`maxDeliveryAgeMinutes`）与速率限制。
- 去重键建议直接对「渲染后的 prompt」做 sha256，和 T3 一致，能天然覆盖 retry 与重复投递。

**验收**

- 无签名/错签名/过期投递被 401；body >1 MiB 为 413；同秒超 60 次为 429。
- 同一 `X-GitHub-Delivery` 重投只启动一次 run；不同 delivery 同内容按 coalesce 配置处理。
- payload 里的 `$skill`、`/command` 不触发 agent 侧技能/命令。
- 任务 disable/删除后，旧 URL 立即失效。

**与 Orca D2 的差异**：Orca 的事件源是 Slack/GitHub/Linear/Gmail/Calendar 的**连接器 + bot 身份**，成本高且需要每家 OAuth；T3 只提供「通用签名 webhook + issue/PR 轮询」，更接近 CloudCLI 现有「任务 = prompt」的模型，适合作为第一步。Orca 的多事件源可以留到连接器子系统出现后。

### C3（P1，成本 M-L，风险 中）把自家能力做成「service → MCP tool」而非新 REST

**借什么**

- 一个能力只写一次 service 方法，MCP 工具与定时任务都调用它（`t3/AGENTS.md:61`、`handlers.ts:92-140`）。
- 工具声明与执行分离：`Tool.make(name, {parameters, success, failure, dependencies})`，handler 只做参数转换与策略（`t3/apps/server/src/mcp/toolkits/orchestrator/tools.ts:78-230`）。
- 访问策略分类：`reads / writes / actsAsCaller / readsAsCaller / startsThreads`（`t3/apps/server/src/mcp/McpToolAccess.ts`），把「只读 / 写入 / 代表调用者 / 会起线程」变成可审计的声明。
- 工具多时的延迟暴露：`tool_search` / `tool_call`（`McpToolExposure.ts:5-14`）。

**怎么落到 CloudCLI**

- 不推翻现有 REST；先挑 3 个高价值能力（`scheduled_task` 的增删改查、`list_sessions`、`project_list`）包成内部 MCP server，复用现有 service 与鉴权（`readUserId`）。
- 每个工具显式标注「是否起新 turn / 是否写库」，与 CloudCLI 现有的 `runDetachedChatTurn` 并发上限（2）联动。
- 只有在工具数上百时再引入 `tool_search`，否则直连即可。

**验收**

- 同一能力在 REST 与 MCP 下行为一致（同一 service、同一错误码）。
- 写入类工具在未授权用户/越权 project 上被拒。
- 工具调用不绕过现有 `MAX_CONCURRENT_RUNS`。

### C4（P1，成本 S，风险 低）定时任务补强：去重、补跑、threadMode

**借什么**

- `threadMode = new_thread | continue | fresh_session`（`t3/packages/contracts/src/scheduledTask.ts:249-257`），让「每轮新 session」变成可选项而非硬编码。
- 错过 >10 分钟跳过、interval 按 elapsed 推进（`t3/apps/server/src/scheduledTasks/Schedule.ts:29-50`），避免服务重启后集中补跑。
- 任务绑定 `modelSelection/runtimeMode/interactionMode`（`scheduledTask.ts:259-280`）。
- webhook 任务的 `enabled=false` 即暂停，而不是删除（`t3/apps/server/src/mcp/toolkits/orchestrator/tools.ts:202-204`）。

**怎么落到 CloudCLI**

- 给 `scheduled_tasks` 增加 `thread_mode` 与 `missed_run_policy`；`executeTask` 按 mode 决定 `createAppSession` 还是复用 `task.thread_id`。
- 现有 30s 轮询保留，但把「同一任务上一轮未结束」从 skipped 改成「记录并顺延」，避免长任务永久丢轮。

**验收**

- 服务停机 2 小时后重启，不产生 120 次补跑。
- `continue` 模式能看到同一会话的连续上下文；`fresh_session` 仍每轮新会话。
- 同一任务不会并行两轮。

### C5（P1，成本 S，风险 低）技能：补「禁用」与「first-party 技能文件」

**借什么**

- 环境级 + 项目级三态禁用，映射到各 provider 原生开关（`t3/docs/user/tools.md:74`、`ClaudeAdapterV2.ts:6588-6604`、`CodexAdapterV2.ts:1834-1842`）。
- 给自动化/插件能力写一份 agent 可读的 `SKILL.md`，并在文档里写清「拷到哪个根」（`t3/skills/t3-workflows/SKILL.md`、`t3/docs/user/workflows.md:15`）。
- `userInvocationOnly` 的回退：Claude 拒绝 Skill 工具时改写成文件路径指令（`ClaudeSkillDispatch.ts:40-59`）。

**怎么落到 CloudCLI**

- 在现有 `ProviderSkills` 增加 `enabled` 与 per-project override；Claude 写 `.claude/settings.json` 的 disable 列表，Codex 写 config 的 `skills.config`，其它 provider 明确显示「不支持隐藏」。
- 为「定时任务/插件开发」各写一份 CloudCLI 自有 SKILL.md，放入 `cloudcli/.agents/skills/` 之外的产品模板目录，由 UI 一键安装到所选 provider 根。

**验收**

- 禁用后该技能不再出现在 composer 的 `$` 菜单，且 agent 侧确实不可调用（读 provider 配置验证）。
- 项目级 `false` 能在环境级隐藏后恢复。
- first-party 技能安装后能被对应 CLI 识别（用各 provider 的 compat-check 脚本验证）。

### C6（P2，成本 M，风险 中）集成注册抽象：definition / driver / registry 三层

**借什么**

- 纯数据、可序列化的共享 definition（URL 解析、能力声明、settings schema、识别顺序）+ 服务端 driver（`make`）+ 组合根只做列表（A4）。
- `capabilities` 驱动可选方法：未声明就不调用，避免「假装支持」。
- `probeCredential`：连接前先验证凭据并返回账号/scope，再决定是否入库（`IssueTracker.ts:226-247`、`IssueTrackerConnections.ts:60-75`）。
- 凭据名按「账号」而不是「类型」生成（`IssueTrackerHostLive.ts:21-29`），支持同一 tracker 多账号。

**怎么落到 CloudCLI**

- 不要改现有 UI 插件体系。把它用在**未来的 connector 子系统**（issue tracker、forge、IM、日历）：`packages/connector-core/shared/definition.ts` + `server/driver.ts` + `connectors/registry.ts`，组合根一行注册。
- 插件 manifest 若要演进，只补 `capabilities` 枚举与 `probe` 钩子，不引入 T3 的 Effect 类型。

**验收**

- 新增一家 connector 只改新 package + 组合根，不改 core。
- 未声明能力的操作在 UI 与 API 都被拒绝。
- 同一 connector 可并存两个账号，凭据互不覆盖。

---

## D. 不适用项及理由

1. **T3 的 durable workflow 引擎（TypeScript + Effect + `~/.t3/workflows`）**：它假设「单机、单 owner、服务常开、用户能写 TS」。CloudCLI 是多用户 Web，run 需要归属、权限、审计与配额；直接搬会带来一套无法按用户隔离的执行器。等 C2/C4 稳定、确有「多阶段编排」需求再评估。
2. **T3 的 `ServerSecretStore` 当加密方案**：它只是 0700/0600 文件（`t3/apps/server/src/auth/ServerSecretStore.ts:174-175,233-235`），不是加密。CloudCLI 的 A1 仍需独立做主密钥/版本/nonce，不能拿 T3 的实现当「已解决」。
3. **T3 的 secret 目录/环境变量模型**：`secretsDir` 与 `${ENV}` 注入都假设「一台机器一个主人」；CloudCLI 多用户必须按用户命名空间 + 服务端主密钥，不能直接复用。
4. **T3 的技能发现/写入**：CloudCLI 的 per-provider 根矩阵与共享扫描器已更完整（`server/modules/providers/README.md:235-242`），反向移植是退步。
5. **T3 的 1Password driver 作为必选依赖**：需要每台机器有 `op` CLI、每用户独立账号与解锁；只能作为可选 provider，不能成为默认路径。
6. **T3 的 `tool_search/tool_call` 延迟暴露**：只有在工具数达到几十上百、上下文成为问题时才值得；CloudCLI 当前工具很少，引入会增加一层失败模式。
7. **T3 的插件能力模型**：T3 没有第三方插件系统，没有能力声明/同意/沙箱可借鉴。Orca 的「封闭能力枚举 + 同意指纹」仍强于 T3；CloudCLI 现有 `permissions: string[]` 不构成安全边界，且插件与 daemon 同用户继承 HOME（`plugin-process.service.ts:23-49`），先做进程隔离再谈能力。
8. **T3 的 issue/forge driver 直接复用**：CloudCLI 没有该领域，且 T3 的 definition 体量很大（`definition.ts` 993 行），直接引入会过度设计。只借分层，不借实现。

---

## E. 与 Orca 方案 D2 / D3 / A1 的重叠与更优实现

| Orca 方案项 | T3 的对应 | 谁更优 | 结论 |
|---|---|---|---|
| **D2 入站 webhook**（Orca 方案 `:356-364`） | 签名（HMAC，header/prefix/encoding）+ URL token + 1 MiB + 60/min + replay/coalesce 双键 + prompt 模板 + 与定时任务同路径（A3） | **T3 更贴合 CloudCLI**：不依赖 Slack/GitHub bot 身份，实现是服务端原生的，能直接复用现有「任务 = prompt」模型 | 采用 T3 形状做第一步；Orca 的多事件源连接器留到 connector 子系统 |
| **D3 技能三层**（`：372`） | T3 没有三层；只有 per-provider 原生 + 环境/项目三态禁用 + first-party skill 文件 | **Orca 更完整**（桩/全文/事务），但 CloudCLI 已有 per-provider 根矩阵，缺的是「禁用」与「交付技能文件」 | 保留 Orca 的三层作为长期方向；短期只做 C5（禁用 + 技能文件） |
| **D3 插件能力/同意**（`:373`） | T3 无插件体系 | **Orca 明显更优**，T3 无可借鉴 | 仍按 Orca 做「封闭能力枚举 + 同意指纹」，但前提是进程隔离 |
| **A1 凭证加密**（`:144-153`） | T3 不做加密；做的是「引用而非明文 + 一次性 ref + 值不进 transcript/设置」 | **正交**：T3 补的是暴露面，Orca 补的是落盘加密 | A1 继续做；C1 作为 A1 的上层补强，先做 C1 的「值不进 API/transcript」部分，再做 A1 的加密迁移 |

**对 Orca 方案的修正建议**：Orca 方案 `:482` 的矩阵把 `05-ecosystem.md` 概括为「凭证明文是 P0；能力模型需多用户设计」。本次补充两点：其一，CloudCLI 的技能发现并不弱，真正的缺口是「禁用」与「产品化技能交付」；其二，入站 webhook 不必等 Orca 的连接器，T3 的通用签名 webhook 就能先落地。

---

## F. 两个重点问题的直接回答

### F1. secret-provider 的「引用而非明文」能否替代/补强 CloudCLI 的明文落库？

**不能替代，能显著补强，且两者解决的不是同一层问题。**

- T3 的引用模型覆盖的是「值会流向哪里」：settings.json、RPC 响应、日志、agent transcript、模型上下文。它让这些位置只有 `{provider, reference}` 或一次性 `secretRef`（`t3/packages/contracts/src/secretReference.ts:20-28`、`t3/apps/server/src/secrets/SecretRequests.ts:1-11`）。
- T3 自己的落盘仍是 0600 明文文件（`t3/apps/server/src/auth/ServerSecretStore.ts:174-175,233-235`），说明**引用模型本身不解决 at-rest 加密**。CloudCLI 的 SQLite 备份/只读泄露问题，仍然只能靠 A1（主密钥 + 版本 + nonce + 轮换）。
- 对 CloudCLI 的正确组合是：
  1. **先做 C1**：`user_credentials` 增 `value_ref`，API/前端/日志只出 ref；agent 侧密钥走一次性 ref/file。这一步不改加密，就能消掉「接口/日志/transcript 泄露」这条最高频路径。
  2. **再做 A1**：对仍落在 SQLite 的值（以及 ref 指向的本地 store）做应用层加密，主密钥按部署形态选 OS keychain / 注入文件 / KMS（Orca 方案 `:414-417`）。
  3. **可选**：接入 1Password 这类外部 provider，让高价值凭据根本不落 CloudCLI 的盘（T3 的 `SecretProviderDefinition` 扩展点可直接照抄形状，见 `t3/packages/secret-provider-core/src/shared/definition.ts:15,24`）。
- 多用户注意：T3 的 `provider → account` 配置是单机的；CloudCLI 必须把 provider 配置按 `user_id` 命名空间隔离，否则用户的 1Password 账号会互相覆盖。

### F2. issue-tracker / source-control 的注册模式对 CloudCLI 插件体系有什么可借鉴的抽象？

**可借鉴的是「三层 + 能力门槛 + 账号级凭据」，不是它们的领域模型。**

1. **共享定义层（纯数据/纯函数）**：把「怎么识别、怎么拼 URL、支持哪些动作、需要哪些设置字段」放进一个可序列化、客户端与服务端共用的 definition（`t3/packages/source-control-core/src/shared/definition.ts:268-410`）。CloudCLI 插件现在把 UI/服务端/权限/密钥都塞进一个 `manifest.json`，导致服务端无法在不加载插件代码的情况下做校验与能力判断。
2. **服务端驱动层**：`make` 返回能力实现，依赖由 core 注入（`t3/packages/source-control-core/src/server/driver.ts:70-100`）。对应到 CloudCLI，就是「插件声明的能力由 host 注入的适配器实现」，而不是插件自己拿 `process.env` 和 `HOME`。
3. **组合根注册 + 声明顺序**：core 不 import 任何厂商；新增一家只改一个新 package + 一行注册（`t3/packages/source-control-definitions/src/registry.ts:18-45`、`t3/apps/server/src/sourceControl/sourceControlDefinitions.ts:18-30`）。CloudCLI 的 `scanPlugins()` 是「扫目录 + 读 manifest」，没有显式顺序与冲突裁决；引入 `claimOrder` 能解决「两个插件都想处理同一 URL/同一工具名」的归属问题。
4. **能力门槛驱动可选方法**：`IssueTrackerApi.capabilities` 决定 `create/comment/update/...` 是否可调用（`t3/packages/source-control-core/src/server/IssueTracker.ts:110-210`）。这正好补上 CloudCLI 插件 `permissions: string[]` 的空洞：能力应是**封闭枚举 + 逐项声明**，而不是自由字符串。
5. **账号级凭据 + 连接前 probe**：凭据名带 account id，连接前先 `probeCredential` 验证并返回账号/scope（`t3/apps/server/src/issue/IssueTrackerHostLive.ts:21-29`、`IssueTracker.ts:226-247`）。CloudCLI 的 `user_credentials` 是「一类型一条 active」，同一 GitHub 账号无法并存两个 token；若未来做多账号/多 workspace，这个模式可直接复用。

**落地边界**：这套抽象适合**新的 connector 子系统**（issue/forge/IM），不适合直接改造现有 React/子进程插件。现有插件体系保留，只在 manifest 上增量补 `capabilities`（封闭枚举）与 `probe`；等进程隔离与多用户权限成型后，再把 connector 能力暴露给插件。

---

## G. 证据索引（关键文件）

**T3 Code**

- 规则：`t3/AGENTS.md:61`
- MCP：`apps/server/src/mcp/OrchestratorMcpService.ts`、`apps/server/src/mcp/toolkits/orchestrator/{tools,handlers}.ts`、`apps/server/src/mcp/McpToolExposure.ts`、`apps/server/src/mcp/McpToolAccess.ts`
- 定时/webhook：`apps/server/src/scheduledTasks/{Schedule,webhookRoute,webhookVerification,webhookDedupe,webhookTemplate,webhookUrlToken}.ts`、`packages/contracts/src/scheduledTask.ts:180-280`
- workflow：`apps/server/src/workflows/{triggers,WorkflowEngine,WorkflowStore,stepServices,WorkflowAgents,WorkflowAgentThreads}.ts`、`skills/t3-workflows/SKILL.md`、`docs/user/workflows.md`
- 密钥：`packages/secret-provider-core/src/{shared/definition,server/driver,server/SecretResolver}.ts`、`packages/secret-provider-definitions/src/registry.ts`、`packages/secret-provider-onepassword/src/{shared/definition,server/driver}.ts`、`apps/server/src/{secrets/SecretRequests,secrets/secretProviderDefinitions,auth/ServerSecretStore,mcpServerSecrets}.ts`、`packages/contracts/src/{secretReference,settingsSecretValue}.ts`
- 集成：`packages/source-control-core/src/{shared/definition,server/driver,server/discovery,server/IssueTracker}.ts`、`packages/source-control-definitions/src/registry.ts`、`apps/server/src/{sourceControl/sourceControlDefinitions,issue/IssueTrackerRegistry,issue/IssueTrackerConnections,issue/IssueTrackerHostLive}.ts`、`packages/issue-tracker-{jira,linear}/src/server/driver.ts`
- 技能：`apps/server/src/provider/Drivers/ClaudeSkillDispatch.ts`、`apps/server/src/orchestration-v2/Adapters/{ClaudeAdapterV2,CodexAdapterV2}.ts`、`docs/user/{tools,providers-claude,composer}.md`

**CloudCLI**

- 密钥/凭据：`server/modules/database/schema.ts:16-38`、`server/modules/database/repositories/{api-keys,credentials,github-tokens}.ts`
- 插件：`server/modules/plugins/{plugin-registry,plugin-process,plugins}.service.ts`、`server/modules/plugins/plugins.routes.ts`
- 定时：`server/modules/scheduled-tasks/services/{scheduled-task-schedule,scheduled-tasks,scheduled-task-dispatcher}.service.ts`、`server/modules/scheduled-tasks/scheduled-tasks.routes.ts`
- 通知：`server/modules/notifications/services/{notification-orchestrator,webhook-notifications}.service.ts`
- 技能：`server/modules/providers/services/skills.service.ts`、`server/shared/types.ts:1115-1205`、`server/shared/utils.ts:1046-1170`、`server/modules/providers/README.md:235-242`、`AGENTS.md:3-7`
- MCP：`server/modules/providers/shared/mcp/mcp.provider.ts`、`server/modules/browser-use/{browser-use,browser-use-mcp}.ts`
- TaskMaster：`server/modules/taskmaster/taskmaster.service.ts`
