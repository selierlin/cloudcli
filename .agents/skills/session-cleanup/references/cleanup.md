# 清理线（cleanup）

**这是用户批准之后的执行手册。** 默认跑批只出判定与报告，不删任何东西（见 `auto-run.md`）。
删除目标来自 `~/.memory-bank/_cleanup/<run-id>/report.md` 的 §1/§2/§3，或用户当轮明确点名。

**先读 SKILL.md §0 铁律**——先快照、干跑确认、物理删除、不动活物。

## 桶定义

### 秒杀区 — 不读直接可删（四条全中）

四条判据见 `SKILL.md` §1 与 `auto-run.md` §3（轮数=1 + 内容简单 + 纯部署/重启/清理/安装 + 无下次须知），`ledger.py` 强制 `turns=1`。

口令类例子：`reply with exactly: OK`、`收到请回复：收到`、`ping`、`只回复ok`、`Bundled run`、`models`；空标题类：`Untitled Codex Session`、`New session`、smoke test。

**第 3 条是分水岭。** 单轮但属于**查询 / 事实询问 / 能力探询**的，不进秒杀区：`grafana mcp 怎么关通知`、`数独鸭小程序有没有`、`gitlab 能不能改项目备注` 这类要快速评估——仍要在 findings 写理由 + 重查成本 + ③ 的查询记录，写不出就按普通会话读完全部轮次再判。

**只删纯秒杀。** 第 2 轮及以后是真实问题的，一律按普通会话读完全部轮次再判。transcript 已丢的孤儿行默认保留（评估标 `blocked`），除非用户明确要清。

用 `inventory.py` 出候选：`--sort size` + 轮数=1 + 名字像口令，再逐条过第 3 条。

### 邻接垃圾（「清理下垃圾」时按桶确认）

不需要读会话内容，只看磁盘与库的结构性垃圾：

- **A 历史备份**：`~/.cloudcli/auth.db.before-*.backup*` 堆积。只留**最近一份**（本轮快照），其余连 `-shm`/`-wal` 边车一起删。**绝不动**活库的 `auth.db-wal`/`auth.db-shm`。
- **B 空项目行**（`projects`，0 会话）：目录**已不存在**的删行；目录在、只是暂时没会话的**保留**。
- **C 孤儿会话行**：`jsonl_path` 为空的（transcript 已丢）——**zcode 除外**（本来就恒 NULL）。只在用户明确要清垃圾时删；默认评估标 `blocked` 保留。
- **D provider 侧空目录**：`~/.claude/projects`、`~/.workbuddy/projects`、`~/.pi`、`~/.omp`、`~/.codex`、`~/.dsh` 等下的空目录。**必须加 `! -newermt '-10 minutes'`**——用户常同时开着别的 harness 会话。
- **E 仓库产物**（`test-results/`、`playwright-report/`、`dist/`、`dist-server/`）：**别动**。
- **F bench 跑批会话**：项目路径含 `harness-bench`，且 user 轮**全部**命中 `scripts/harness-bench/run-bench.mjs` 的固定 `prompt`，无一条自由输入 → 整批可删。**先报总条数让用户确认**；bench 工作目录（`/tmp/harness-bench/*`）可一并删，删完再按 B 清空项目行。

```bash title=清理空目录
# D：只删 10 分钟以上没动的空目录
# 安全前提是 -empty：memory/ 这类非空目录不会被命中。
# 绝不能去掉 -empty，也不能换成 -name '*' 之类的「按名字删」——那样会把 memory/ 一起带走。
for d in ~/.claude/projects ~/.workbuddy/projects ~/.pi ~/.omp ~/.codex ~/.dsh; do
  [ -d "$d" ] || continue
  find "$d" -mindepth 1 -depth -type d -empty ! -newermt '-10 minutes' -delete 2>/dev/null || true
done
```

### 已沉淀会话 — 只是「③ 成立」，不等于可删

「已沉淀」看 **`s:` 引用**（memory-bank 与 db dict `docs/db-dictionary/_sediment-log.md` 都算）。`s:` 绝大多数指向早已删除的会话，悬空属正常，不用追。用 `sediment_refs.py` 交叉匹配（默认同时扫 bank 与 db dict，`--no-dict` 可关）：只有**同 provider 精确命中**才标记「★已沉淀」，前缀/跨 provider 只列候选待核。

**`s:` 命中只买到「③ 候选」门票，买不到删除资格**：
- 命中只证明有东西落过，不证明全部落过——一条会话可能同时产出 bank 与 db dict 两类知识，要逐项核对 `findings/<sid>.json` 每个落点是否都命中；
- 条目往往只是主结论，会话里可能还挂着被否方案理由、踩坑路径、临时固定值、权限边界；
- 条目可能比会话更浅，甚至来自另一条会话。

所以必须先对照 `findings/<sid>.json` 与全文（`read` 覆盖 `1..turns`，确认没有条目外内容），再让 ①②③ 同时成立才可进删除清单；删除后 `s:` 引用悬空是正常态，别去清引用。

### 残留目录 / 孤儿文件

- 已删会话在主 transcript 之外遗留的目录（尤其 WorkBuddy 子代理目录，见下）。
- 主 transcript 已不在库的**孤儿 transcript**（例：codex `~/.codex/sessions/**/rollout-*.jsonl`，DB 行早没了文件还在）——删。
- 复扫残留时不要按名字一刀切，先判活死（下节）。

## WorkBuddy 残留目录（易踩，必读）

- **布局**：主 transcript ＝ `<project>/<psid>.jsonl`；**子代理/tool 残留 ＝ 同名 `<psid>/` 目录**（内含 `subagents/agent-*.jsonl`、`tool-results/call_*.txt`）。两者同名并列。
- 应用内「永久删除」只 unlink `jsonl`，**从不删那个 `<psid>/` 目录** ⇒ 每删一个会话就遗留一个目录。
- `~/.workbuddy/projects/` 下同时含**其它项目的会话**（不全是 cloudcli 管的）。
- 一条会话若有 superseded 记录，删它会**连带删掉那几条 superseded 的 jsonl 文件**（App 语义）——不能省。

**反判据失效：必须正向证明它是 psid，再谈删。**
`~/.workbuddy/projects/<project>/` 下混着非会话数据，最典型的是 **`memory/`**（WorkBuddy 持久记忆库：`MEMORY.md` + 主题 `.md`）。它不叫 psid、没有同名 `.jsonl`、不在 `sessions` 表，排除法全部命中，但绝不能删；`shutil.rmtree` 不走废纸篓，删掉不可逆。

**白名单式判据**（三条同时满足才可删）：
1. 目录名匹配 UUID 形态 `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`——不匹配就跳过，文件名叫 `memory`、`drafts`、`subagents`、`.cache` 的一律不碰；
2. 无同名 `.jsonl`；
3. 既不在 `sessions` 也不在 `superseded_provider_sessions`，且 mtime 早于 10 分钟。

**不要对 `~/.workbuddy/projects/` 用 `find -type d -delete` / 递归删除脚本**，只按上述三条逐个 `rmtree`。同类风险存在于别的 harness 目录：凡「项目级目录里除了会话还有别的子目录」的布局，先 `ls` 看清再动手。

`scripts/purge.py` 删 WorkBuddy 会话时会顺手 `rmtree` 同名目录，并跳过「仍是别的在库会话 psid 或仍被非目标会话引用」的目录。

## WorkBuddy 的 trace 与心跳（`purge.py` 不覆盖）

- **trace**：`~/.workbuddy/traces/<pid>/trace_<uuid>.json`（一个进程一个目录），可能比 transcript 还大。
- **心跳**：`~/.workbuddy/sessions/<pid>.json`，字段 `pid` / `sessionId` / `lastHeartbeat` / `kind`；进程退出后文件仍留着。

**归属判定靠文件内容，不靠文件名**：trace 是 JSON，读全文抽 UUID 集合——只有该会话 id ⇒ 专属可删；同时含多个会话 id ⇒ 同批并发共用，**必须保留**。

```bash title=筛选WorkBuddy trace
# 先筛再删：只打印，不删除
python3 - <<'EOF'
import glob, os, re
target = "<session-id>"
pat = r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
only, shared = [], []
for f in glob.glob(os.path.expanduser("~/.workbuddy/traces/*/trace_*.json")):
    ids = set(re.findall(pat, open(f, errors="ignore").read()))
    if target in ids:
        (only if ids == {target} else shared).append((f, os.path.getsize(f)))
print("专属", len(only), sum(s for _, s in only) // 1024 // 1024, "MB")
print("共用保留", len(shared), sum(s for _, s in shared) // 1024 // 1024, "MB")
EOF
```

**心跳按 pid 判活**，`kill -0` 失败（进程已退）才删；pid 还活着的一律不动。

```bash title=检查心跳存活
for f in ~/.workbuddy/sessions/*.json; do
  pid=$(basename "$f" .json)
  kill -0 "$pid" 2>/dev/null || echo "dead $f $(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["sessionId"])' "$f")"
done
```

## zcode / opencode 的特殊口径（**单侧删除必然复活**）

这两个 provider 把所有会话放在**一个共享 sqlite 库**里，没有各自的 transcript 文件：

| provider | 库路径 |
|---|---|
| zcode | `~/.zcode/cli/db/db.sqlite`（另有 `~/.zcode/cli/rollout/model-io-<sid>.jsonl`）|
| opencode | `~/.local/share/opencode/opencode.db` —— **不在 `~/.opencode/`**，那个目录不存在 |

**头号坑：只删 cloudcli 侧等于没删。** app 行删了、provider 库里的行还在 ⇒ watcher 下一轮就把会话重新索引回来，删掉的会话又出现。

- 两侧删除都**在删 app 行之前**完成：失败时两侧都还在、可以重试。`purge.py` 同时清两侧。
- **读活动中的库不能加 `immutable=1`**（会跳过 WAL，把未 checkpoint 的会话读成 0 行）；用 `?mode=ro`。`immutable` 只给静态快照用。
- 破坏性操作**不依赖级联生效**：`PRAGMA foreign_keys=ON` 之外，还要按 `session_id` 显式删从属表：
  - zcode：`part` / `message` / `input_history` / `dwf_actor`。`part` 挂在 `message` 上，不是挂在 `session` 上。
  - opencode：`part` / `message` / `session_context_epoch` / `session_input` / `session_message` / `todo` / `session_share`，外加 `event` / `event_sequence` 两张以 **`aggregate_id`** 为键的表（没有 session 列）。
- 动手前先 `.backup`：`db.sqlite.before-<场景>-<ts>.backup` / `opencode.db.before-<场景>-<ts>.backup`。
- 清完要核对 provider 库各表行数（`session` 按预期减少、`message`/`part` 无孤儿），不能只看 cloudcli 库。

**cloudcli 对这两个 provider 是增量收录**（游标 + watcher 只补最新）⇒ 早于游标、之后不再被写到的会话可能**根本不在 cloudcli 库**：`inventory.py` 会额外列出「provider 库独有」会话（arch 列显示 `-`），`purge.py` 也接受这类目标。若某条会话同时在 cloudcli 与 provider 库查不到，先跑 `inventory.py` 看「库独有」段。

## 流程

**入口二选一：**

- **有跑批台账**（默认路径）：目标取 `report.md` 的 §1 秒杀区 / §2 无价值可删 / §3 沉淀后删（必须先完成沉淀，再删原文）。不再重新盘点、不再重读。
- **没有台账**（用户当轮点名）：先 `inventory.py` 盘点，再用 `auto-run.md` 判据补判定，或按用户明确指定的范围执行。

执行步骤：

1. **快照**：`sqlite3 ~/.cloudcli/auth.db ".backup $HOME/.cloudcli/auth.db.before-<场景>-$(date +%Y%m%d-%H%M%S).backup"`。**zcode / opencode 有目标时同样快照它们的库**。把 timestamp 存到 `/tmp` 备收尾用。快照必须是独立可读 SQLite 文件、能查询 `sessions` 表（`purge.py --apply` 会校验）。
2. **写目标文件**：每行一个 `session_id` 或 `provider_session_id`，`#` 注释；**推荐完整 ID**。逐条核对三件套在同一行（`SKILL.md` §0 铁律 8）。前缀命中多条时 `purge.py` 直接拒绝，不猜。
3. **干跑**：`python3 scripts/purge.py --targets /tmp/targets.txt`（默认干跑）。核对：命中数、完整 ID/provider、每条磁盘 EXISTS/absent、fork 依赖、superseded 数、WorkBuddy 目录、**各 provider 库将被删的行数**；以及干跑输出的 `--confirm <摘要>`。前缀歧义/未匹配会报错；非目标会话仍引用的 transcript/superseded 路径及相关目录会打印告警并跳过；已单独索引且未选中的 DSH 子会话连同子树保留。
4. **确认后 apply**：
   ```bash
   python3 scripts/purge.py --targets /tmp/targets.txt \
     --apply --confirm <干跑输出的摘要> --backup <刚做的快照路径>
   ```
   `--confirm` 绑定直接目标集合及归档/置顶状态；目标集合或状态变了会拒绝，必须重新干跑核对。干跑清单即确认清单，用户点头后不再二次干跑；若清单出现预期外置顶项（`pin=1`）停下问。
5. **回归核对**（见下）—— **含 provider 库的 `session` 表行数**。
6. 若 UI 仍显示已删会话 → 重启服务刷新（`deploy-cloudcli`）或告知用户是内存缓存。

> 删除明细以 `findings/<sid>.json` + `report.md` 为准；报告里的建议不等于已执行，`--apply` 前仍要用户点头。执行记录写同目录 `execution.md`，不要改 `report.md`。

## 回归核对

用备份快照当 before，比较现在当 after：

```python title=删除后回归核对
import sqlite3, os
cur=os.path.expanduser('~/.cloudcli/auth.db')
bak=os.path.expanduser('~/.cloudcli/auth.db.before-<场景>-<ts>.backup')
c=sqlite3.connect(f'file:{cur}?mode=ro',uri=True)
b=sqlite3.connect(f'file:{bak}?mode=ro&immutable=1',uri=True)   # 快照是 WAL 库，必须 immutable
before={r[0]:r[1] for r in b.execute("select session_id,jsonl_path from sessions")}
after ={r[0]:r[1] for r in c.execute("select session_id,jsonl_path from sessions")}
deleted=set(before)-set(after); added=set(after)-set(before)
print("删除", len(deleted), "预期", "<N>", "新增", len(added))
print("其余行 path 变更", [s for s in set(before)&set(after) if before[s]!=after[s]])
print("剩余 transcript 缺失", [(s,p) for s,p in after.items() if p and not os.path.exists(p)])
print("已删会话 transcript 残留", [before[s] for s in deleted if before[s] and os.path.exists(before[s])])
print("integrity_check:", c.execute("pragma integrity_check").fetchone()[0])
```

四个数都要干净：**被删数=预期、新增=0、其余 path 未变、已删 0 残留且剩余 0 缺失**。

**zcode / opencode 另加一项**：两个 provider 库里各表也要核对（`session` 行数按预期减少、`message`/`part` 无孤儿）。

## 常见坑

- 活动目录被误清 → 必须 `! -newermt '-10 minutes'`。
- 孤儿行（`jsonl_path` 为空）不是 zcode 独有；判 zcode 要看 `provider`。
- **WorkBuddy 活会话误删**（见上）；**trace / 心跳不在 `purge.py` 范围**：删完大会话要单独筛 `~/.workbuddy/traces/<pid>/`，共用文件不能删。
- superseded 漏删 → 旧 transcript 被 watcher 重新索引成新会话。
- 备份命名不统一 → 收尾找不到对应快照；收尾只留最新一份，其余连边车删掉。
- 服务在跑也能写 WAL 库，**不要**为清理停服务；也不要删活库 `-wal`/`-shm`。
- **provider 库只删一侧 ⇒ 会话必然复活**（zcode / opencode，见上）；**opencode 库不在 `~/.opencode/`**，在 `~/.local/share/opencode/`。
- 干跑时 provider 库「命中 0 条」要分清是「已清空」还是「路径写错」：后者会静默什么都不删。
- **按「同题/像重复」打包删**是最贵的错——题目相同不构成理由（`SKILL.md` §0 铁律 6）。
- **单轮 ≠ 秒杀** —— 查询类单轮也要读完全文再判，第 3 条（纯 ops）才是分水岭。
