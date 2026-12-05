# 调研证据 05：技能/插件/自动化生态 与 账号用量管理

> 来源：Orca 只读调研（2026-12-05）。路径前缀 `orca/` = `/Users/selier/Projects/open_projects/orca`，`cloudcli/` = `/Users/selier/Projects/open_projects/cloudcli`。

## Orca 的实现

**技能（三层结构）**

- 三层分别是：`skills/<name>/SKILL.md` 是源文件，带 frontmatter；`skill-stubs/<name>.md` 是精简的「发现桩」，不含 frontmatter，只拼装共享块；`skill-guides/<name>.md` 是版本匹配的全文，外加 `references/`。构建流程见 `orca/config/scripts/skills/bundle-generation/generate-bundled-skill-guides.mjs`（第 46 行注释：精简的投影会安装，全文由 `skills get` 提供）。
- 运行时只把桩装进各个 agent 的 skills 根，桩里写明「执行 `ORCA skills get <name>` 拉全文」，见 `orca/skill-stubs/orca-cli.md`（13 行）对比 `orca/skill-guides/orca-cli.md`（415 行）；桩文本生成到 `orca/src/main/skills/bundled-skill-install/bundled-skill-sources.ts`，全文生成到 `orca/src/cli/skills/bundled-skill-guides.ts`。
- 多 agent 安装矩阵：canonical 根 `.agents/skills`，Claude 为 `.claude/skills`，另有 Cursor、Droid、Continue、Trae、Grok 等，见 `orca/src/shared/skills/installation/skill-install-providers.ts`；目标解析与根冲突检测见 `orca/src/main/skills/providers/skill-provider-destinations.ts`。
- 安装事务化：预演、暂存、原子提交、中断恢复、指纹校验、自动更新标记，见 `orca/src/main/skills/install/skill-install-transaction.ts`、`orca/src/main/skills/bundled-skill-install/bundled-skill-plan-execution.ts`。
- 技能包与云端共享：打包上签名直传、按 bearer link 安装、幂等键，见 `orca/src/main/skills/sharing/skill-share-preparation.ts`、`orca/src/main/skills/cloud/skill-cloud-package-service.ts`；全量设计与验收记录见 `orca/docs/agent-skill-sharing-implementation-checklist.md`。
- 技能发现来源覆盖 home、workspace、插件提供的、远端仓库，见 `orca/src/main/skills/discovery/skill-discovery-sources.ts`；UI 见 `orca/src/renderer/src/components/skills/SkillsPage.tsx`。

**插件系统**

- manifest 声明四种执行档 `data`、`sandboxed-ui`、`declarative`、`trusted-worker`；能力是封闭枚举（workspace:read/write、agent:launch、terminal:send、secrets:own、automation:write、history:read 等 15 种），见 `orca/src/shared/plugins/capabilities/plugin-capabilities.ts`。
- 同意模型：同意指纹覆盖能力集与执行档，新增能力必须重新同意；禁用、团队强制插件也参与判定，见 `orca/src/shared/plugins/approval/plugin-consent-state.ts`、`plugin-consent-fingerprint.ts`。
- Worker 进程隔离与 host API 分层（按 SDK 版本冻结），见 `orca/src/main/plugins/workers/` 与 `orca/src/shared/plugins/workers/plugin-host-api-releases.ts`。
- 插件密钥走 OS SafeStorage 加密文件，无 OS 加密则拒绝写入，见 `orca/src/main/plugins/storage/plugin-secrets-store.ts`。
- 安装：git 源、lockfile、内容哈希、发布者推导、信任与回滚，见 `orca/src/main/plugins/installation/plugin-install-lockfile-store.ts`、`plugin-install-trust.ts`；市场目录见 `orca/src/shared/plugins/catalog/plugin-marketplace.ts`。

**Automations（定时 + 事件）**

- 定义同时含 schedule presets 与 `on[]` 事件；事件源包括 Slack、GitHub、Linear、webhook、Gmail、Calendar，另有 `once`（到点或首事件后自删）、`precheck` 命令、`new_per_run` 工作区、SSH 远端调度，见 `orca/src/shared/automations/automation-definition.ts`、`orca/src/shared/automation-event-triggers.ts`。
- 调度器 60s tick、按 key 串行防重入、重启补跑（`run_once_within_grace`）、漂移报告、运行历史与每轮 token 用量归属，见 `orca/src/main/automations/automation-service.ts`、`dispatch/automation-restart-catch-up.ts`、`run-history/run-usage-collection.ts`。
- 插件可创建 automation（`AutomationCreator{kind:'plugin'}`，插件移除后归属终止），见 `orca/src/shared/automations/automation-definition.ts`。

**账号与用量**

- Claude 多账号：每账号独立 managed auth path，host/WSL 分 lane 选择，切换运行中会话档位 `ask/restart/keep`，见 `orca/src/main/claude-accounts/service.ts`、`orca/src/shared/agent-accounts/claude/claude-account-switch-settings.ts`；Codex 多账号走独立 managed HOME，见 `orca/src/main/codex-accounts/managed-homes/codex-managed-home-lifecycle.ts`。
- 限流覆盖 12 家 provider（claude/codex/antigravity/cursor/kimi/minimax/grok/deepseek/…），只在被观看时轮询，见 `orca/src/main/rate-limits/providers/`、`service/service-polling.ts`；窗口模型 5h/7d 的 usedPercent 与 reset，见 `orca/src/shared/agent-usage/rate-limits/rate-limit-types.ts`。
- 用量：扫各 agent transcript 到日聚合、模型定价估成本、automation/worktree 归属，见 `orca/src/main/usage/usage-store-host.ts`、`orca/src/main/claude-usage/claude-usage-automation-attribution.ts`；状态栏用量 chip 与账号切换菜单见 `orca/src/renderer/src/components/status-bar/StatusBarUsageArea.tsx`。
- 密钥：`encrypted-api-key-file-store` 加 macOS keychain、Windows DPAPI、Linux secret-service 与 SafeStorage，见 `orca/src/main/credentials/encrypted-api-key-file-store.ts`、`orca/src/main/macos-keychain/generic-password.ts`；用量凭证按 host 保存，见 `orca/src/main/minimax/minimax-api-key-store.ts`。

## CloudCLI 的现状

- **技能：弱**。只有 per-provider shim，读写各 CLI 的 skills 目录（claude `.claude/skills` 等），见 `cloudcli/server/modules/providers/services/skills.service.ts`、`cloudcli/server/modules/providers/list/claude/claude-skills.provider.ts`；UI 见 `cloudcli/src/modules/skills/ProviderSkills.tsx`。无 canonical 根、无事务回滚、无 stub/guide 分层、无共享市场；`.agents/skills/` 只是仓库自身开发技能。
- **插件：基础可用**。单目录 `~/.claude-code-ui/plugins`，manifest 必填 `name/displayName/entry`，`type: react|module`、`slot` 仅 `tab`，支持 git URL 装/更新/卸载，server 子进程用最小环境变量，见 `cloudcli/server/modules/plugins/plugin-registry.service.ts`、`plugin-process.service.ts`。无能力声明、无同意、无内容哈希、无签名回滚；插件 `secrets` 存在 `plugins.json` 并经 RPC 路由注入，见 `cloudcli/server/modules/plugins/plugins.routes.ts`（41-45 行）。
- **自动化：弱**。仅定时任务：once/interval/daily/weekly + timezone，每轮新 session，30s 轮询，最多 2 并发，见 `cloudcli/server/modules/scheduled-tasks/services/scheduled-task-schedule.service.ts`、`scheduled-task-dispatcher.service.ts`。无事件触发、预检、错过补跑、远端调度；`scheduled-messages` 是另一条独立链路。
- **账号：弱**。每 provider 只有当前登录态与 email（`claude-auth.provider.ts`）；仅 WorkBuddy 有多账号切换（依赖本地 companion HTTP），见 `cloudcli/server/modules/workbuddy-switch/workbuddy-switch.service.ts`。无 Claude/Codex 多账号。
- **用量：弱**。per-session token 用量从 transcript 解析，见 `cloudcli/server/modules/providers/services/provider-token-usage.service.ts`；quota 只支持 codex/workbuddy，60s 缓存，见 `provider-quota.service.ts`；无限流窗口/重置/成本/跨会话汇总。
- **密钥：弱且有风险**。`api_keys` 与 `user_credentials.credential_value` 明文存 SQLite，见 `cloudcli/server/modules/database/schema.ts`（16-38 行）、`cloudcli/server/modules/database/repositories/api-keys.ts`（`ck_`+随机 hex，直接入库）。

## 可借鉴清单

| 功能点 | Orca 做法 | CloudCLI 价值 | 落地成本 | 优先级 |
|---|---|---|---|---|
| 技能三层 stub/guide | 桩装进 agent 根，全文按版本从 app 拉取 | 解决多 CLI 技能漂移与上下文占用 | 中 | P1 |
| canonical `.agents/skills` + provider 矩阵 | 单一规范根 + 别名/冲突检测 | 统一 10 个 provider 的技能读写 | 低 | P1 |
| 敏感凭证加密存储 | OS keychain/DPAPI/SafeStorage，失败不降级明文 | 直接修当前明文 SQLite 风险 | 中 | P0 |
| 插件能力声明 + 同意指纹 | 封闭能力集，加能力强制重新同意 | Web 多用户场景必须有 | 中 | P0 |
| 插件内容哈希/锁定/回滚 | lockfile + tree hash + 发布者校验 | 防 git 源被替换 | 中 | P1 |
| Claude/Codex 多账号 | 每账号独立 config/home + 运行中会话切换策略 | 订阅额度轮换、按人分配 | 高 | P1 |
| 限流/用量面板 | 12 provider reader + 被观看才轮询 + 状态栏 chip | 补 quota 只两家、无窗口数据的缺口 | 中 | P1 |
| 定时任务补强 | precheck、错过补跑、漂移报告、每轮用量归属 | 现实现漏跑、无成本可见 | 低-中 | P2 |
| 事件触发 automation | Slack/GitHub/Linear/webhook 事件 + 权限归属 | 需要连接器与 bot 身份，不能直接搬 | 高 | P2 |
| 技能打包共享/市场 | 签名上传 + bearer link 安装 | 团队分发技能 | 高 | P2 |

## 落地前提与风险（密钥/账号安全）

- **架构差异是硬约束**：Orca 是单用户本地 Electron，账号 HOME、keychain、SafeStorage 都假设「一台机器一个主人」；CloudCLI 是 Express 多用户 Web 服务。Orca 的账号隔离方案不能直接照搬，必须改成「每用户独立目录/命名空间 + 服务端主密钥」。
- 多账号需要真实重登流程（OAuth/粘贴码/CLI login），CloudCLI 目前是「跑 CLI login 改全局态」（`cloudcli/src/modules/provider-auth/ProviderLoginModal.tsx`），改成多账号必须先引入独立 config dir 注入，否则会互相覆盖凭据。
- 插件在 CloudCLI 是同一 OS 用户的子进程且继承 `HOME`，无沙箱；只加能力声明而不做进程隔离等于纸面安全。Orca 的 worker 隔离是前提，顺序不能颠倒。
- 明文 `user_credentials` 一旦迁移加密，需处理存量数据、导出/回填与 key 轮换；没有 KMS/主密钥时，Web 部署的「加密」容易变成把密钥放在同一台机器上。
- 用量采集依赖读 agent 本地 transcript，多用户 Web 部署下要防止跨用户读到别人的会话文件（路径必须按用户根限制）。
- `ai-vault` 实际是「跨 agent 会话历史库与搜索」，不是密钥保险库，见 `orca/src/main/ai-vault/session-scanner.ts`；CloudCLI 若要借鉴其检索能力，应归到「历史/搜索」维度，不要当密钥方案引用。

## 一句话结论

CloudCLI 已有「能跑」的技能/插件/定时/单账号骨架，缺的是 Orca 那套「分层瘦客户端 + 能力同意 + 加密存储 + 多账号/限流可见性」；优先做凭证加密与插件能力模型（P0），再做技能三层与多账号（P1），事件驱动自动化与技能市场留到连接器与多租户隔离成型之后。
