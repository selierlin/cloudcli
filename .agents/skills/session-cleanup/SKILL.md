---
name: session-cleanup
description: CloudCLI 会话清理——默认全自动评估跑批：盘点已归档会话，判定秒杀区、无价值可删、沉淀后删、阻塞，用 ~/.memory-bank/_cleanup/<run>/ledger.jsonl 抗压缩抗中断记录进度，逐会话产出 findings/*.json，最后出固定四段结果块（`ledger.py result`：会话 / 落点 / 异常 / 备注）。归档范围的终态只有删，不存在 keep/保留；本阶段不删会话、不写 Memory Bank / OV，用户点头后才进入沉淀与物理删除。触发词：清理口水会话、清理垃圾、清理无用会话、清会话、清理残留、清理孤儿目录、归档会话评估、哪些会话值得沉淀、会话沉淀、会话治理、全自动清理、会话评估跑批。
disable-model-invocation: true
---

# CloudCLI 会话清理（session-cleanup）

默认全自动：盘点 → 逐条判定 → 出报告。**评估阶段只读会话库，只写 `~/.memory-bank/_cleanup/<run-id>/`；用户明确点头前不沉淀、不写 bank/OV、不删任何东西。**

判断一条会话只问一句：**它有没有「代码/库/git 里查不到、下次干活必须先知道」的东西？** 有 → 沉淀；没有 → 可删；拿不准 → 按沉淀走。

## 0. 铁律

1. **主上下文只碰结论**。transcript 由 `Explore` 子代理逐段读；主代理只读子代理 JSON、`ledger.py status/next` 输出与最终报告。唯一例外：单轮秒杀确认（1 轮）。
2. **台账是唯一进度源**。开场、压缩、中断、接手都先 `ledger.py status` + `next`，不信对话记忆；冲突时信台账。
3. **没读完不许判**。`read` 必须覆盖 `1..turns`（`blocked` 可写实际读到的范围，不得假称读完），`ledger.py mark` 强制校验；结论必须指到轮次。
4. **子代理只读**。prompt 明令：不写文件、不删会话、不碰 bank/OV、不跑 `purge.py`。
5. **判定不覆盖用户决定**。自动只拍 `kill/discard/sediment/blocked`，不拍删不删；归档范围终态只有删，无 `keep`/保留，置顶不豁免（`isPinned=1 AND isArchived=1` 照判，落地随目标删；出现预期外置顶项停下问）。
6. **同题 ≠ 同内容**。同 provider/项目/题目不构成删除理由；同处反复迭代以 `updated_at` 最晚那条为当前口径，沉淀写清沿革。
7. **fork 与委派子会话**：fork 前缀可复用，分叉点后必须自己读、证据自己给；首问 `[CloudCLI delegated task]` 或 `parent_session_id` 非空即委派，二者并存时委派规则优先（见 §1）。
8. **删除是物理删除、不可恢复**。写前必须快照；归属三件套（`session_id` ↔ `provider_session_id` ↔ `jsonl_path`）必须来自同一行并逐字核对；删目录必须正向匹配 UUID，禁止对 `~/.workbuddy/projects/`、`~/.claude/projects/` 整目录递归删；近 10 分钟活跃会话、`auth.db-wal/shm`、当前对话自己的会话行一律不碰（当前对话必须人工排除，脚本不认）；删前查 fork 下游。
9. **按行级 `isArchived` 适用政策**。`--scope all` 混跑也不能套错归档政策：归档行不得 `keep` 或 `delete_after=false`，未归档行才可用。
10. **查重与措辞纪律**。查 OV 只能写「未检索到」，不许写「OV 里没有」；检索词用具体对象名（表名/类名/接口/报错片段），不用长句。OV 不可达不判 `discard`，改判 `sediment` 并在根级 `notes` 写「③ 未查」。

## 1. 怎么判

| # | 问题 | 在判定里的角色 |
|---|---|---|
| ① | 结论能从代码/库/git 现状重建？ | **只能否决**：答「不能」→ 有价值；答「能」≠ 可删 |
| ② | 有代码外信息吗？（被否方案及理由 / 踩坑路径 / 不可逆写操作口径 / 权宜标记） | 有 → 直接有价值，不再问 ③ |
| ③ | OV 里这个口径已有且更全？ | 删的必要条件；没查不得删 |

**判删两条路径**（满足任一）：
- ① 无代码外信息且 OV 已覆盖（0 轮空会话也属此类）；
- ② 产物已在会话外持久载体（仓库文档批注 / 迁移脚本 / 代码提交），findings 写 `carrier`（路径 + 定位）；父计划不能充当 carrier。

**四种判定（归档范围）**：
- `kill`：秒杀四条全中（`turns=1` + 内容简单 + 纯部署/重启/清理/安装 + 无下次须知）。
- `discard`：读完全部轮次，走上面两条判删路径之一（委派子会话另见下）。
- `sediment`：有代码外信息，写条目后删原文（归档范围 `delete_after` 恒 true；仅 `--scope all` 的未归档会话可写 false 保留原文）。
- `blocked`：读不到 / 解析失败 / 依赖未决（含委派父未归档或未决），是「判不了」，不是保留。
- `keep`：仅 `--scope all` 的未归档会话可用，须 `why_not` + `next_action`。

**委派子会话**：先父后子，全文读 B，不能套 fork 前缀或秒杀。
- 父未归档 / 未定位 / 依赖未决 → `blocked`。
- 父已覆盖全部成果，或独立审查无有效发现 → `discard`，reason 写父 sid 与覆盖来源/审查范围；仍需 OV 查询或真实 carrier。
- 同主题新增根因、约束或验证证据 → `sediment`（`action=update`、`existing` 写原条目标识，父仅有计划时写父 sid + 标题），只增补并追加 `s:`；独立可复用知识才新建。
- 子先落地、父后归档时，父也更新子建的原条目。

**主题查重、归属、编号、跨机 OV 权威副本统一按 `session-sediment` §2.0/§2.1/§2.2/§7 执行**：
- 归属：知识对象所属项目 > 业务/运维领域 > 启动目录；Baton 自身实现 → `baton`，PersonalHub/OneHub iOS → `personal-hub`，基础设施运维 → `server-ops`，CloudCLI 实现 → `cloudcli`，`我的笔记` 收个人通用资料与工作台自身规则；多项目各有独立结论才拆条。
- 新建前双侧（本机 entries + OV）枚举当日最大序号 +1；编号唯一不替代主题查重。
- 跨机 OV 独有条目（本机无源文件）不直接覆盖，记录 URI/来源/待增补，等用户确认权威副本；增补完成前不删对应会话。
- 沉淀落点与写法以 `session-sediment` 为准，本技能不另立副本。

## 2. 评估跑批（默认）

```text title=评估跑批流程
ledger.py init → 循环（next → 并发子代理 → mark → status）→ sync → report → result
```

**步骤、批次、子代理 prompt、校验表、中断恢复、report 结构见 `references/auto-run.md`。**

- 开场先 `status`：已有未跑完 run 续跑，不新开；`turns=-1` 先修 `extract.py`，修不了标 `blocked`。
- 一批 5 条、上限 8 条；本批全部 `mark` 且 `status` 不再 pending 才开下一批。
- 只点名一条会话也走同一台账：init 全量登记，只判该条，其余留 pending，报告 §0 会列未处理。
- `_cleanup/` 保留最近 10 个 run + 被 bank 条目引用过的（`grep -rho --exclude-dir=_cleanup "_cleanup/[0-9A-Za-z][0-9A-Za-z-]*" ~/.memory-bank`）；更早用 `trash` 移废纸篓，不硬删。
- 收尾：`ledger.py result --write --detail` 的完整输出即最终回复正文，原样粘贴，不包代码围栏、不改列/重排/省小节、块外无散文；需拍板写 ④ 备注（≤3 条），长说明写 `execution.md`。骨架与列规则见 `references/result-skeleton.md`。

## 3. 用户点头之后（落地）

默认停到报告。点头后按会话逐条落地：一条会话沉淀完就跟着删，不留到下一轮。

**沉淀**
按 `findings/<sid>.json` 的 `sediments` 走 `/session-sediment`：一条会话一次，原料用 `title`/`summary`/`target`，不再回读 transcript；它负责写 `s:`、落 entries、同步 OV。
- 同一 db dict 域文件被多条命中：改动先聚合、合并一份 diff、一次签核，不按会话逐条 apply。
- 两条会话对同一对象给出相反口径：单列问，不静默覆盖。
- 复查归属与主题，保留原来源、追加各贡献会话 `s:`；每落一个文件记一笔 `ledger.py land`（`--target`/`--file` 与 findings 一致，新建 `--action new`、增补 `--action update`；部分完成如实记，漏记会让「文件」列与完整性检查失真）。
- 新建条目的编号、归属、去重、OV 同步按 `session-sediment`；OV 独有条目不直接覆盖，未完成增补前不删会话。
- `land` 后确认条目可读再删原文。

**删除**
读 `references/cleanup.md`，严格按「快照 → 干跑 → 贴清单 → 确认 → `--apply` → 回归核对」：
- 目标写完整 `session_id` 或 `provider_session_id`；前缀命中多条时脚本拒绝而非猜，人工消歧。干跑清单即确认清单，点头后不再二次干跑。
- 置顶不跳过（干跑条目标 `pin=1`）；出现预期外置顶项停下问。
- 快照每轮 `--apply` 前做，收尾只留最新一份。
- 回归：被删数=预期、其余行 `jsonl_path` 未变、其余 transcript 0 丢失、已删 0 残留、`pragma integrity_check=ok`；zcode/opencode 另核共享库各表。

## 4. 目标与脚本

**DB** `~/.cloudcli/auth.db`：`sessions`（PK `session_id`；含 `provider`、`provider_session_id`、`jsonl_path`、`isArchived`、`isPinned`、`forked_from_session_id`、`parent_session_id`、`updated_at`）、`superseded_provider_sessions`（删会话必须连它一起删，否则旧 transcript 被重新索引）、`projects`。

**transcript**：claude `~/.claude/projects/**`；workbuddy `~/.workbuddy/projects/**`（同名 `<psid>/` 是子代理 + tool 残留）；codex `~/.codex/sessions/**`；pi/omp `~/.pi`、`~/.omp`；dsh `~/.dsh/sessions/**/session.v4.jsonl.zstd`（透明解压）。zcode / opencode 无独立 transcript，会话在共享库（`~/.zcode/cli/db/db.sqlite`、`~/.local/share/opencode/opencode.db`，**不在 `~/.opencode/`**），必须两侧都删否则复活。

**沉淀库**：本机权威 `~/.memory-bank/<project>/entries/*.md`；跨机共享层 `viking://resources/<project>/session-sediments/`（OV 独有条目正常，不做反向补齐）。**db dict**：`~/Projects/lemobar/ToC-Admin/docs/db-dictionary/`（只收 ToC-Admin 业务库，cloudcli 自己的库落 memory-bank）。**服务**：`~/.cloudcli/local-server.json` 记端口；删完 UI 仍显示旧会话先重启确认缓存。

| 脚本 | 作用 | 默认 |
|---|---|---|
| `inventory.py` | 只读盘点（含 provider 库独有、`parent_sid`/`delegated`） | 只读 |
| `ledger.py` | 台账 `init/status/next/mark/show/sync/land/report/result/detail` | 只写 `_cleanup/` |
| `purge.py` | 物理删除（DB + transcript + superseded + WorkBuddy 残留 + 共享库） | **干跑**；`--apply` 需 `--confirm` + `--backup` |
| `sediment_refs.py` | 采集 `s:`（memory-bank + db dict）并交叉匹配 | 只读 |
| `extract.py` | 抽取对话脉络，`--start/--limit` 按轮切片 | 只读 |

分段读法与命令示例见 `references/auto-run.md` §3；`extract.py` 读成 0 轮先看其附录。

## 5. 红线与失败处理

- 评估阶段不删、不写 bank/OV；判完就停等点头。
- 服务在跑不停服务、不删 `auth.db-wal/shm`；`.backup` 快照只读用 `?mode=ro&immutable=1`；活动共享库（zcode/opencode）只读用 `?mode=ro`，不能加 `immutable=1`（会跳过 WAL）。别用快照反推磁盘文件是否还在。
- `extract.py` 解析失败 ≠ 0 轮空会话：标 `blocked`，不猜。
- 子代理连续两次返回不合格 JSON → `blocked`，不用其结论凑数。
- 含明文密钥/手机号等敏感内容的转写：安全优先，读完即删，沉淀不抄敏感值。
- 删后 UI 仍显示 → 先重启确认缓存；过一会儿会话自己回来 → 是复活，查 provider 库与 superseded。
- 上下文压缩 / 台账异常：以 `ledger.py status` 与 `findings/*.json` 为准；台账丢了重开跑批，别猜。
