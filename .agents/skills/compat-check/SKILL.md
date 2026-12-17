---
name: compat-check
description: 检查任一 AI CLI / harness 升级后，CloudCLI 是否仍能读取它的会话历史与实时事件。按 provider 对照真实样本与项目解析器：Claude Code、CodeX、Pi、WorkBuddy/CodeBuddy、DeepSeek Harness (DSH)、ZCode、OpenCode、OpenClaw、TRAE CLI、Antigravity CLI。用于某 provider 升级后历史消息缺失/空白、注入上下文误显示、工具卡片消失、会话不进侧栏、生成过程不出字，或兼容性复核；不用于新增 AI Provider（见 providers/README.md），也不用于纯前端样式问题（见 provider-adapter-verification）。
disable-model-invocation: true
---

# Provider 会话格式兼容性检查

CloudCLI 只**读取**各家 CLI 写下的历史会话与实时输出，从不写入。上游升级可能改变格式 ——
项目解析器不认识新结构时，消息会**渲染异常或静默消失**（CodeX 0.150 的 `user_message` → `UserMessage`
曾让用户消息全部消失；OpenCode 曾因信封解包缺失让正文整段不显示）。本 skill 是所有 provider 检查的
统一入口，逐个 provider 的详细基线在 `references/`。

## 使用方式

```text
/compat-check <provider> [--all | <样本路径>]
```

| provider | 别名 | 数据源 | 检查脚本 | 基线文档 |
|---|---|---|---|---|
| `claude` | Claude Code | `~/.claude/projects/**/<session>.jsonl` | `check-claude-format.mjs` | `references/claude-code.md` |
| `codex` | CodeX | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | `check-codex-format.mjs` | `references/codex.md` |
| `pi` | Pi CLI | `~/.pi/agent/sessions/**/*.jsonl` | `check-pi-format.mjs` | `references/pi.md` |
| `workbuddy` | WorkBuddy / CodeBuddy | `~/.workbuddy`、`~/.codebuddy` 的 `projects/**/*.jsonl` | `check-workbuddy-format.mjs` | `references/workbuddy.md` |
| `dsh` | DeepSeek Harness | `${DSH_SESSIONS_ROOT:-~/.dsh/sessions}/**/session[.vN].jsonl[.zstd]` | `check-dsh-format.mjs` | `references/dsh.md` |
| `zcode` | ZCode | `~/.zcode/cli/db/db.sqlite` | `check-zcode-format.mjs` | `references/zcode.md` |
| `opencode` | OpenCode | `~/.local/share/opencode/opencode.db` + `opencode` 二进制 | `check-opencode-format.mjs` | `references/opencode.md` |
| `openclaw` | OpenClaw | `<OPENCLAW_STATE_DIR|~/.openclaw>/agents/*/agent/openclaw-agent.sqlite` | `check-openclaw-format.mjs` | `references/openclaw.md` |
| `traecli` | TRAE CLI / trae | `~/.trae/cli/state_<n>.sqlite` → `threads.rollout_path` | `check-traecli-format.mjs` | `references/traecli.md` |
| `antigravity` | Antigravity CLI / agy | `~/.gemini/antigravity-cli/conversation_summaries.db` + `conversations/<uuid>.db` | `check-antigravity-format.mjs` | `references/antigravity.md` |

`$ARGUMENTS` 形如 `<provider> [--all | <样本路径>]`：先按上表解析 provider（`trae` 归到 `traecli`），
读对应基线，再跑脚本。脚本参数基本一致：无参数 = 最新一个会话，`--all` = 最近 5 个，位置参数 = 指定样本。
例外见各自 reference（`opencode` 还接受 `--no-binary` 与 sessionId/db 路径，`dsh` 接受绝对路径）。

**未注册的 harness**（如 Cursor、OMP）目前**没有 compat-check 脚本，本 skill 不能给出兼容结论**；
需要检查时按「新增一个 provider」补脚本与基线，不要用相近 provider 的结果代替。

## 通用不变量

- 数据源**只读**：会话文件、SQLite 及 WAL、CLI 配置一律不改；不代跑模型。
- 每个顶层 type / role / content block / 被查询的列，要么被项目读取或渲染，要么已确认无影响；
  **未分类的就是升级信号**。
- 不为"兼容未来"猜测格式 —— 以真实样本为准；没有样本不代表兼容。
- **保留既有分支**：老会话文件仍是旧格式，删旧分支会让历史回归。
- 脚本主要比对 type 与列名的**存在性**；Claude / Codex 的图片字段形状已单独校验，其余字段形状
  仍需人工核对。字符串变对象这类漂移（OpenCode 的 `error` 整条退化成兜底文案就是例子）脚本看不见。

## 通用流程

1. **读基线**：按上方注册表指向的 `references/` 文档 —— 数据源定位、格式基线、项目读取位置、该家独有的风险点。
2. **跑脚本**（在仓库根目录）：

   ```bash
   node .agents/skills/compat-check/scripts/check-<provider>-format.mjs
   ```

3. **解读报告**：`🆕` 未分类/需评估（升级信号）、`⚠️` 项目读取但样本缺失或字段缺、`ℹ️` 已知无影响、
   `✅` 匹配。退出码约定多为 `0` 匹配 / `1` 找不到样本或用不了 / `2` 有需评估信号；未设退出码的
   以报告为准。
4. **适配**：在解析器对应分支做最小改动，保留旧分支；同步检查旁路（搜索服务、同步器、watcher、
   token 汇总），见各 reference 的「项目读取位置」。改后端代码时遵循 `$backend-module-standards`。
5. **验证**：补新格式 fixture 与单测，`npm run typecheck` 及相关测试全绿。
6. **回写基线**：更新 `references/<provider>.md` 的「格式基线」与脚本的 `KNOWN_*` 常量。

## 各 harness 格式差异速查

| provider | 字段位置 | 组织方式 | 独有风险点 |
|---|---|---|---|
| Claude Code | `message.role/content` 子对象，字段在顶层 | 线性 JSONL，按 `sessionId` 过滤 | 新顶层 type / 新 content block 被 normalize 丢弃 |
| CodeX | `payload.*` | `event_msg` / `response_item` 事件流 | 事件迁移（`user_message` → `item_completed.UserMessage`） |
| TRAE CLI | `payload.*`（Codex 同款信封） | rollout JSONL，路径由 SQLite `threads` 指路 | 注入头变样、`rollout_path` 缺失、状态库换号 |
| Pi | `entry.message.*` | `parentId` 树 + compaction | 树回溯断裂 / compaction 语义变化 → 丢分支 |
| WorkBuddy | 顶层 `role/content` | 事件流 + `<user_query>` 标签 | 提取失效 → 历史显示注入上下文 |
| DSH | `type` 字符串 + `data` | zstd 帧拼接 JSONL，按世代号命名 | `source.kind` 缺失 / 世代文件名变化 |
| ZCode | SQLite `message.data` / `part.data` | SQLite JSON 列 | 新 part 类型 / role 被静默跳过 |
| OpenCode | SQLite 四表 + stdout 信封 | 信封双层包裹，snake_case 与 kebab-case 错位 | 只读扁平字段 → 正文消失、工具入参变空 |
| OpenClaw | SQLite `event_json/event_zstd` + ACP | active 分支 + 注入剥离 | 注入特征变样 / active 悬挂 |
| TRAE CLI（实时） | ACP 帧 | `agent_message_chunk` / `tool_call*` | 未知帧被忽略，工具终态不更新 |
| Antigravity | 无 transcript：摘要库 + ACP 回放 | `conversation_summaries` 索引，历史靠 `session/load` 回放 | `title` 恒空、`workspace_uris` 需 `file://` 解码、嵌套会话要过滤 |

## 新增一个 provider

1. 复制最接近的现有脚本到 `scripts/check-<provider>-format.mjs`，改数据源定位与 `KNOWN_*`；
   输出沿用 `🆕/⚠️/ℹ️/✅` 与 `0/1/2` 退出码。
2. 写 `references/<provider>.md`：数据源与路径、格式基线、项目读取位置、独有风险点、适配指引、测试文件。
3. 在上方注册表加一行（含别名）。
4. 确认 `server/modules/providers/README.md` 与解析器路径一致；若 provider 尚未接入，先按 README 接入再检查。

## 资产

- 脚本：`scripts/`（依赖仓库根的 `better-sqlite3`，必须在仓库内运行）。
- 自检：`node .agents/skills/compat-check/scripts/self-test.mjs` —— 用 `fixtures/` 的固定样本
  断言各脚本「该报的报、该过的不误报」；**改脚本后必跑**。
- fixture：`fixtures/`，覆盖 Claude 图片（URL/base64）、Codex 图片、DSH 用户图片、
  TRAE 消息图片与工具结果图片、Pi system/v1、OpenCode 数据库。全部为脱敏合成样本。
- 基线：`references/`，按需加载，不随入口一起进上下文。
- 路径约定：`.claude/skills` 是 `.agents/skills` 的软链，git 只跟踪 `.agents/skills`。
