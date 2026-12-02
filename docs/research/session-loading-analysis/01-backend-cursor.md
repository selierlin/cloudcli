# 01 · 后端统一游标与大文件冷启动分析

- 状态：分析稿（只读调研，未改任何 `src/`、`server/` 代码）
- 日期：2026-12-01
- 范围：`rows`/`turns` 两套分页的成本与病灶、统一游标设计、接口草案、100MB 冷启动、双轨迁移
- 上游输入：[对齐纪要与方案输入](../CloudCLI会话加载重构-对齐与方案输入.md)、[消息存储与懒加载](../../architecture/04-message-store-and-lazy-loading.md)
- 参考实现：paseo `packages/server/src/server/agent/{timeline-projection.ts,agent-timeline-store-types.ts,agent-manager.ts,timeline/internal/fetch-page.ts}`、`packages/protocol/src/messages.ts`、`packages/app/src/timeline/timeline-sync-plan.ts`

---

## 0. 结论摘要

1. **今天不是“一套分页”，而是三套语义叠在一条链路上**：provider 的整份解析 + `sliceTailPage`（rows）、`paginateHistoryByTurn` 的快照游标（turns）、以及客户端 `sessionMessagePagination.ts` 的 overlap/bridge 补偿。服务端真正稳定的坐标只有 turns 的 `{snapshotTotal, snapshotVersion, boundary}`，但它没有暴露成通用游标。
2. **核心成本不在“切片”，在“每次都整份解析 + 整份哈希”**。`sessionHistoryCache` 缓存的是归一化后的完整数组，命中时只省了解析；`paginateHistoryByTurn` 每次请求仍会重新对快照全量 `JSON.stringify` + SHA-256（`createSnapshotVersion`，turn-history-pagination.service.ts:27），这是 O(total) 的固定开销，且与页大小无关。
3. **缓存的 256MB 上限量的是“源文件字节”，不是堆内存**。本机实测：10.2MB JSONL 解析后常驻堆约 +51.7MB（约 5.3×）；照此推算 100MB 会话仅原始对象就约 520MB，归一化与 `prepareTranscriptMessages` 还会叠加。256MB 预算可容纳两个 100MB 会话，实际堆可能到 1GB 以上。这是当前最大隐患。
4. **统一游标可以在不改 provider reader 的前提下实现**：`seq` 取 `prepareTranscriptMessages` 之前 reader 输出数组的行号（readers 已经返回 oldest-first 的完整数组），`lineage` 标识会话谱系（追加不变），`prefixHash` 取“快照前缀的稳定指纹”（仅用于游标自校验）。关键是指纹必须排除易变/合成字段——**现有 `createSnapshotVersion` 没有排除 `timestamp`，而 Cursor reader 的 timestamp 来自 `Date.now()`（cursor-sessions.provider.ts:443/448），导致 Cursor 的 turn 游标每次续页都必然 STALE**。这是一个现存缺陷，统一游标必须顺带修正。
5. **100MB 冷启动分三步走**：必须做的是“缓存预算改按堆/条目重算 + 追加式增量解析”；应做的是“按 Turn 的字节区间 sidecar 索引，冷启动只解析尾部”；可延后的是“持久化归一化行索引（SQLite/JSONL 镜像）”。
6. **双轨可行且低风险**：`pageMode=rows` 继续服务 load all/导出/outline，`pageMode=turns` 作为回退，新增 `pageMode=cursor` 只给前端主链路；用“新旧对拍”保证相同会话的页并集一致。

---

## 1. 现状与病灶

### 1.1 一条请求的真实路径

入口在 `server/modules/providers/provider.routes.ts:1586` 的 `GET /sessions/:sessionId/messages`：

- 解析 `limit`（默认 `null`）、`offset`（默认 0）、`pageMode`（`rows|turns`）、`byteBudget`（turns 默认 `256*1024`，上限 5MB）、`cursor`、`seekTimestamp/seekSnippet/seekAnchorId`。
- 调 `sessionsService.fetchHistory`（sessions.service.ts:1029）。

`fetchHistory` 内部：

1. 查 session 行；若有 cleared context 段，先把每段整份读回（sessions.service.ts:1051-1065），**turns 模式下这一步一定是 `limit:null` 全量**。
2. 走 `readCurrentContextHistory`（sessions.service.ts:346）：
   - 若是 claude/codex/workbuddy/pi，`transcriptPath = session.jsonl_path`，尝试 `sessionHistoryCache.getFullHistory`（sessions.service.ts:378）。
   - 命中：`sliceTailPage(fullHistory.messages, limit, offset)`（:393）；未命中但可直读：调 provider 自己的 `fetchHistory`（:402）。
3. 若 `pageMode='turns'`，把第 2 步的结果（实际是完整数组）交给 `paginateHistoryByTurn`（:1090）。
4. 所有返回行重新盖 `sessionId`（:1102）。

### 1.2 rows 与 turns 的实际成本

| 环节 | 代码 | 成本特征 |
| --- | --- | --- |
| 全量归一化 | `claude-sessions.provider.ts:1828`、`codex-sessions.provider.ts:2654`、`workbuddy-sessions.provider.ts:882`、`cursor-sessions.provider.ts:403`、`opencode-sessions.provider.ts:881` | 每个 reader 都先拿到完整数组；`prepareTranscriptMessages`（message-unification.ts:385）再做一遍全量改写、折叠、截断 |
| 子代理转录 | `claude getSessionMessages`（claude-sessions.provider.ts:698） | 额外按需读取每个 subagent 的 JSONL（:738-745），一次 history 读取可能是多文件 I/O |
| rows 切片 | `sliceTailPage`（utils.ts:782） | O(1) 下标切片，本身不是问题 |
| turns 快照哈希 | `createSnapshotVersion`（turn-history-pagination.service.ts:27） | **每次请求 O(total)**：逐条 `JSON.stringify` + hash.update |
| turns 字节预算 | `serializedBytes`（turn-history-pagination.service.ts:150） | 每个 Turn 边界重复 `JSON.stringify`，最坏 O(页内 Turn 数 × 消息数) |
| turns 前缀校验 | turn-history-pagination.service.ts:228-235 | 每次续页再对 `[0, snapshotTotal)` 做一次全量哈希 |

也就是说：
- **rows 模式的成本 ≈ 解析成本 + 切片**；缓存命中后成本很低，但补偿逻辑全在客户端。
- **turns 模式的成本 ≈ 解析成本（可命中缓存）+ 每次 O(total) 哈希**；缓存命中也不能免掉哈希。
- **两者叠加**：打开会话用 turns，尾部刷新/load all/导出用 rows，客户端还要为 rows 维持 overlap/bridge 全套补偿。

### 1.3 offset 漂移补偿：为什么客户端需要那么多 helper

rows 的 `offset` 是“距末尾 N 行”，语义定义在 `sliceTailPage`（utils.ts:782-806）。它只有在 `total` 稳定时才对得上。一个正在运行的 Turn 会在请求往返期间往尾部追加行，于是：

- 新尾部页与本地缓存可能完全不重叠；
- 客户端必须 `findLatestPageOverlapLength`、`planLatestPageBridge`、`mergeOlderServerPage`、`isOlderPageShifted`、`hasReachedCachedTailTimeBoundary`（`src/modules/chat/utils/sessionMessagePagination.ts`，04 文档 §“When the tail moves under you”）。
- `refreshLatestSlotFromServer`（useSessionStore.ts:606）在桥接过程中要反复校验 `total`、重叠、时间先后，任一处不符就放弃并保留缓存。

这不是客户端写复杂了，而是**服务端给出的坐标本身不稳定**：`offset` 相对尾部，尾部一动全盘失效。turns 已经把“尾部移动”的问题解决了一半（`snapshotTotal + snapshotVersion` 允许 append-only 增长），但只解决了 turns 自己的续页，没有成为通用坐标，rows 链路仍在另一套语义上。

### 1.4 服务端全量解析缓存：设计意图与两个错位

`session-history-cache.service.ts`：

- 键：app session id；有效性：一次 `fsp.stat` 的 `path + mtimeMs + size`（:104-109）。
- 并发：`pendingLoads` 合并同一会话的并发解析（:119-140）。
- 预算：`MAX_CACHED_TRANSCRIPT_FILE_BYTES = 256MB`，`MAX_CACHE_ENTRIES = 8`，LRU 按重新插入（:56-57、:66-78）。
- 失效：无显式 API，靠 stat 变化自然失效（:143-147 仅用于显式 invalidate）。

**错位一：预算单位是文件字节，代价是堆。** 缓存条目里存的是 `FetchHistoryResult`（完整 `NormalizedMessage[]`），不是文件内容。前文实测换算约 5.3×，归一化后更高。8 条 / 256MB 的配置对“多个中等会话”没问题，对“两个 100MB 会话”直接失控。

**错位二：缓存命中并不能让 turns 分页变便宜。** 命中只跳过 provider 解析；`paginateHistoryByTurn` 仍要对整个快照做指纹哈希。10MB/3243 条实测 25.4ms；按线性外推 100MB/~32k 条约 250ms/次。向下翻页、向上翻页、搜索 seek 每次都付这笔钱。

**错位三：能流式保留尾部的 reader 被缓存绕开。** WorkBuddy 的 `readTranscript(filePath, sessionId, retention)`（workbuddy-sessions.provider.ts:931）通过 `TranscriptMessageCollector(maxMessages)`（:479）只保留尾部窗口；`fetchHistory` 在 `limit` 有限时只保留 `offset+limit` 行（:897-902）。但 `sessions.service` 为保证 turns 需要完整历史，`loadFull` 永远传 `limit:null`（sessions.service.ts:381-386），于是缓存首次加载总是全量保留，Streaming 保留优化在缓存路径上失效。pi/omp 同理。

### 1.5 一个现存的具体缺陷：Cursor 的 turn 游标永远 STALE

- `createSnapshotVersion` 只删了 `id/sessionId/segmentId`，**保留了 `timestamp`**（turn-history-pagination.service.ts:32-36）。
- Cursor reader 用 `const baseTime = Date.now()`，再派生 `new Date(baseTime + sequence*100)`（cursor-sessions.provider.ts:443/448）。
- 因此同一份 `store.db` 两次读取的归一化行，内容相同但 timestamp 不同 → `snapshotVersion` 不同 → 续页命中 `STALE_HISTORY_CURSOR`（turn-history-pagination.service.ts:230-234）。
- 前端 `useSessionStore.ts:869/1005` 对 STALE 的处理是重取最新页，于是 Cursor 用户在向上翻页时会被反复重置。

这不是 Cursor 的个例：**任何“归一化过程引入非确定性字段”的 provider 都会破坏游标**。统一游标必须把“稳定指纹”的定义从“除 id 外的整行”改成“只含有确定性的结构事实”。

### 1.6 Codex 的 id 问题与现有解法的边界

Codex 在 raw 记录缺 `uuid` 时用 `generateMessageId('codex')` 现生成 id（codex-sessions.provider.ts:2280/2416），所以 id 不能作为坐标。现有 `createSnapshotVersion` 已排除 id，这是正确的。但它把“行内容”整体纳入指纹，又把 1.5 的合成 timestamp 一起带进来，等于“排除了不该排的、保留了不该留的”。

正确的边界应是：

- **排除**：`id`、`sessionId`、`segmentId`、以及由 reader 合成的 `timestamp`。
- **保留**：`kind`、`role`、`provider`、稳定内容字段（`content/displayText`）、`toolId/toolName`、`transcriptAnchorId`、`sequence/rowid`、`parentToolUseId`。
- **慎入**：`toolResult` 内容与 ask 折叠结果——它们在流式期间会被后到的结果回填。若纳入指纹，一次工具结果落盘就会让所有游标失效；若排除，则不检测“同位置内容被回填”。对分页而言位置才是坐标，建议排除。

---

## 2. 统一游标设计

### 2.1 坐标系：`lineage / prefixHash + seq`

沿用 paseo 的 `AgentTimelineCursor`（agent-timeline-store-types.ts:23-31）与 `fetchTimelinePage` 的语义（timeline/internal/fetch-page.ts:26-80），落到 CloudCLI：

```
Cursor = {
  v: 2,
  sid: sessionId,          // 防串会话
  lineage: string,         // 会话谱系：追加不变，重写/截断/分叉时变化
  seq: number,             // 指向 prepareTranscriptMessages 之前 reader 输出数组的行号；0-based
  n: number,               // 签发该游标时的 reader 行总数
  prefixHash: string       // hash(rows[0..seq))；用于前缀校验（截断由 n 与行数比较负责）
}
```

编码：`base64url(JSON.stringify(cursor))`，对客户端完全不透明。

`seq` 的定义必须写死：**`prepareTranscriptMessages` 之前、provider reader 输出的那个 oldest-first 数组的行号**。理由：

- 所有 reader 都已经产出这个数组（claude:1900、codex:2715、workbuddy:898、cursor:415、opencode:908）；
- 只有在这个位置编号，后续 `prepareTranscriptMessages` 的折叠（`message-unification.ts:410-449` 会删除 checklist supersede 行与带 toolId 的 `tool_result`）才不会让后续行的 `seq` 左移；
- 不依赖 provider 的 id，Codex 重新生成 id 也不影响。

**行上的字段名是 `rowSeq`**，因为 `NormalizedMessage.seq` 已被 websocket 实时事件序号占用；游标里的 `seq` 与 `startSeq/endSeq` 仍指这个 rowSeq 坐标系。

**`prepareTranscriptMessages` 只过滤/改写、不重排，并给每条存活行保留 `rowSeq`。** 被删行留下空洞，响应中的 `startSeq/endSeq` 是存活行的 rowSeq 范围，可能不连续；客户端邻接判断必须用行级 `rowSeq` 数组，不能假设 `endSeq === startSeq - 1`。这与现有 `findTurnStartBefore/After` 基于数组下标的实现不同，窗口函数需要前移到 prepare 之前或维护双映射。

`seq` 的稳定性前提仍是**追加只发生在尾部**；但 provision 现在只承诺到「物理/reader 追加」，不承诺「归一化数组下标不变」。rewind/fork 会换文件或改写尾部；遇到这种情况返回 `reset`，不返回拼接页。

### 2.2 方向与窗口

对齐 paseo 的三方向（`tail | before | after`），CloudCLI 命名建议 `tail | older | newer`（与现有前端 `fetchMore/fetchNewer` 语义一致）：

| direction | 请求必带 | 语义 | 返回 |
| --- | --- | --- | --- |
| `tail` | 无（可带 `limit/byteBudget/wholeTurns`） | 最新窗口 | `startSeq/endSeq`，`hasNewer=false`，`olderCursor={seq:startSeq}` |
| `older` | `cursor={lineage,prefixHash,seq,n}` | 严格早于 `cursor.seq` 的窗口 | `endSeq < cursor.seq`，`hasOlder=startSeq>0`，`hasNewer=true` |
| `newer` | `cursor={lineage,prefixHash,seq,n}` | 严格晚于 `cursor.seq` 的窗口 | `startSeq > cursor.seq`，`hasNewer=endSeq<snapshotTotal-1` |
| `seek` | `seek*`（anchor/snippet/timestamp） | 命中行附近的定向窗口 | 两侧游标；`mergeWindow=true` |

窗口边界复用现有函数：

- 向上：`findTurnStartBefore`（turn-history-pagination.service.ts:74）+ `serializedBytes` 直到 `byteBudget`；
- 向下：`findTurnEndAfter`（:82）+ 同样的字节预算；
- 超大 Turn：沿用 `createOversizedSeekWindow`（:176）与“先向后花预算、再向前补”的策略；
- `wholeTurns`（默认 true）时窗口向外扩到 Turn 边界，`partialOlder/partialNewer` 表达“窗口落在 Turn 中间”。

`hasOlder/hasNewer` 由 `startSeq/endSeq` 与 `snapshotTotal` 直接算出，客户端不再猜（这是 rows 时代最大的不确定性来源）。

### 2.3 lineage / prefixHash：谱系与游标校验分离

原稿把两者都叫 `epoch`，导致「追加是否改变 epoch」在三份分线里出现相反结论。现在拆开：

- `lineage`：会话谱系，**追加不变**，只在重写/截断/分叉时变化；用于告诉客户端「是不是同一份历史」。
- `prefixHash = base64url(sha256(canonicalFingerprint(rows[0..n))))`，取前 22 字符；**每次签发随 `n` 变化**，只用于校验该游标指向的前缀未被改写。
- `headVersion`：尾部版本，追加即变；只用于判断 `newer` 能否续。

`prefixHash` 的规范化规则（新增一个纯函数，放在 `turn-history-pagination.service.ts` 或新的 `history-cursor.service.ts`）：

规范化规则（新增一个纯函数，放在 `turn-history-pagination.service.ts` 或新的 `history-cursor.service.ts`）：

```
fingerprintRow(row) = stableStringify({
  kind, role, provider,
  contentHash, displayTextHash,        // 大文本只入摘要，避免 O(size) 之外还要保留原文
  toolId, toolName, sequence, rowid, transcriptAnchorId, parentToolUseId,
  // 明确排除：id, sessionId, segmentId, timestamp, toolResult, toolInput.answers
})
```

要点：

1. **排除 timestamp**：修掉 1.5 的 Cursor 问题；位置本身已经表达顺序。
2. **排除 toolResult 回填**：一次工具结果落盘不应让所有旧页失效。
3. **只哈希前缀 `[0, n)`**：与现有 `paginateHistoryByTurn` 的 `snapshotMessages = slice(0, snapshotTotal)` 一致，保证 append-only 追加不影响已签发游标。
4. **大文本摘要化**：对 `content/displayText` 先取长度 + SHA-256 前 16 字节，避免为 100MB 会话构造超大临时字符串（现有实现直接 `JSON.stringify(整行)` 会把 toolResult 全文再序列化一遍）。

校验逻辑（替换 turn-history-pagination.service.ts:219-235）：

```
if (currentTotal < cursor.n)                       -> stale（截断）
if (fingerprint(currentRows[0..cursor.n)) !== cursor.prefixHash) -> stale（前缀被改写）
else                                               -> 有效，cursor.seq 可继续使用
```

客户端**不因 `lineage` 变化自行 rebase**；rebase 只由服务端 `reset=true` 驱动。`lineage` 仅用于索引失效判断与诊断。

`cursor.seq >= currentTotal` 时：`direction=older` 可视为“已到快照末尾之前”，返回空页并 `hasOlder=false`；`direction=newer` 则 `stale/gap`。

### 2.4 stale / gap / reset

直接采用 paseo `fetchTimelinePage` 的三态（fetch-page.ts:40-51）：

| 信号 | 触发 | 服务端动作 | 客户端动作 |
| --- | --- | --- | --- |
| `stale` | `prefixHash` 不匹配，或 `currentTotal < cursor.n` | 丢弃该游标 | 重新从 `tail` 取窗，替换缓存 |
| `gap` | `direction=newer` 且 `cursor.seq < minSeq-1` 或 `> maxSeq`（历史被裁剪/恢复快照） | 丢弃 | 从 `tail` 重取 |
| `reset` | `stale || gap` | 返回 `reset=true` + 一个 fresh tail 窗口 | 用该窗口整体替换 |

CloudCLI 目前对 STALE 的返回是 **409 + `STALE_HISTORY_CURSOR`**（turn-history-pagination.service.ts:222-234），前端靠错误码重启（useSessionStore.ts:869/1005）。建议：

- `pageMode=turns` 保持 409，不动现有行为；
- **`pageMode=cursor` 改为 200 + `reset=true` + fresh tail page**。理由：游标模式下“重置”是正常状态转移，不是异常；客户端不用维护错误分支，也避免重试循环。这是需要拍板的点之一。

---

## 3. 接口草案

### 3.1 请求

复用现有路由，新增 `pageMode=cursor`，不新增 path：

```
GET /api/providers/sessions/:sessionId/messages
  ?pageMode=cursor
  &direction=tail|older|newer
  &cursor=<opaque>
  &limit=<n>            // 行数提示；与 byteBudget 二选一或同时作为双上限
  &byteBudget=<bytes>   // 默认 256KB，上限 5MB（沿用）
  &wholeTurns=1|0       // 默认 1
  &mergeWindow=1|0      // seek 时允许客户端窗口外合并
  &seekTimestamp=...&seekSnippet=...&seekAnchorId=...
```

规则：

- `direction` 缺省为 `tail`；`tail` 忽略 `cursor`。
- `older/newer` 缺 `cursor` → 400 `MISSING_HISTORY_CURSOR`。
- `seek*` 只能与 `direction=tail`（或独立 `seek` 动作）组合，行为等价于旧 `pageMode=turns` 的 seek 首窗。

### 3.2 响应

在现有 `FetchHistoryResult`（types.ts:1001）上**新增可选字段**，不动既有字段：

```json
{
  "messages": [ /* NormalizedMessage[]，oldest-first */ ],
  "total": 3243,
  "hasMore": true,
  "offset": 0,
  "limit": null,
  "tokenUsage": {},
  "cursorPageInfo": {
    "mode": "cursor",
    "lineage": "sess-7f3a...",
    "headVersion": "h9K2...",
    "snapshotTotal": 3243,
    "direction": "older",
    "startSeq": 2800,
    "endSeq": 3000,
    "hasOlder": true,
    "hasNewer": true,
    "olderCursor": "eyJ2Ijoy...",
    "newerCursor": "eyJ2Ijoy...",
    "partial": { "older": false, "newer": true },
    "stale": false,
    "gap": false,
    "reset": false
  }
}
```

- `offset/limit/hasMore` 继续按 rows 语义填写，保证只读旧字段的调用方不炸。
- `olderCursor` 指向 `startSeq`，`newerCursor` 指向 `endSeq`（可直接作为下一次的 `cursor.seq`）。到边界时为 `null`。
- `reset=true` 时 `messages` 是 fresh tail 窗口，`startSeq/endSeq` 对应它，两个 cursor 都重新签发。
- `partial` 复用现有含义：窗口是否切在 Turn 中间（types.ts:988-993）。

### 3.3 与 turns/rows 的兼容关系

| 模式 | 服务谁 | 保留策略 |
| --- | --- | --- |
| `rows` | load all（`fetchFromServer(limit:null)`）、导出 `loadFullTranscript`、`fetchOutline`、外部 API/脚本 | **永久保留**，行为不变 |
| `turns` | 当前前端主链路（打开、fetchMore、fetchNewer、搜索 seek） | **回退通道**，游标灰度期保留；稳定后标记 deprecated，再评估删除 |
| `cursor` | 前端主链路的新实现 | 新增 |

关键不变：三种模式最终都切自同一个 `prepareTranscriptMessages` 数组，所以**内容一致**，只是坐标不同。对拍测试可以逐行比较。

---

## 4. 100MB 冷启动

### 4.1 瓶颈拆解

一次冷启动（进程刚起、缓存为空）打开 100MB 会话，成本分四段：

1. **文件 I/O**：读 100MB。SSD 顺序读通常 50-200ms（推算）。
2. **JSON 解析**：实测 10.2MB/3243 行 22.6ms；线性外推 100MB/~32k 行约 220ms（推算，假设行结构同质）。
3. **归一化 + `prepareTranscriptMessages`**：实测无法直接覆盖（需要真实 provider fixture），按经验是解析的 1.5-3×，且会构造第二套对象；推测 0.5-1.5s。
4. **首次建索引/哈希**：`createSnapshotVersion` 实测 25.4ms/10MB；外推约 250ms。

**冷启动 e2e 推测 1.5-3s**，其中真正无法避免的是 1+2；3 是 CloudCLI 特有的归一化税；4 是一次性成本，但当前每页都付。

内存方面：原始对象约 520MB（5.3× 实测比例外推），归一化后的 `NormalizedMessage[]` 再叠加，峰值可能 0.8-1.5GB。这已经接近/超过许多开发机的安全线，更不用说这里还是**服务端**常驻。

> 说明：用户预估 100MB 尚未证实。本机 `~/.claude/projects` 下最大真实 transcript 为 10.2MB / 3243 行；没有 100MB 样本。所有 100MB 数字均为线性推算，必须在阶段 0 用真实大样本校正。

### 4.2 方案 A（必须）：内存增量解析 + 预算修正

**A1. 预算按堆而非文件字节。**
- 在 `session-history-cache.service.ts` 里记录 `estimatedHeapBytes = size * HEAP_RATIO`（先用实测 5.3 保守取 6），并改 `MAX_CACHED_TRANSCRIPT_FILE_BYTES` 的语义/命名。
- 新增单条上限：单会话源文件超过阈值（如 20MB）时，缓存只保留“结构摘要 + 窗口”，不保留完整 `NormalizedMessage[]`（见 A3），或直接不缓存、每次走 provider 的尾部保留读。
- 保留“最新一条永不淘汰”，但允许超大条目被标记为 `cacheable:false`。

**A2. 追加式增量解析。**
- 缓存条目记录 `lastParsedByteOffset`。`stat.size` 变大且 `mtime` 变化时，只读 `[lastParsedByteOffset, newSize)` 的新行，解析并追加到完整数组；`size` 变小或前缀指纹变化才全量重读。
- 这解决“运行中每个 `complete` 都重解析 100MB”的问题（当前 `stat` 变化即全量重解析，session-history-cache.service.ts:104-140）。
- 限制：归一化有跨行状态（tool_result 归属、checklist 折叠、subagent 关联）。追加解析必须保留这些状态的 checkpoint（例如 `toolResultMap`、`ChecklistState`、`turns` tracker）。若状态保持成本太高，可只对“新增行做局部归一化”，再整体跑一次 `prepareTranscriptMessages`——但 `prepareTranscriptMessages` 仍是 O(total)。**这是本方案的主要实现成本，必须在阶段 1 预留。**

**A3. 大会话窗口化缓存。**
- 对超阈值会话，缓存只保存最近 K 个 Turn 的归一化行 + 每个 Turn 的 `startSeq/endSeq`，而不是全部。向上翻页按需回读文件。
- 需要先有“按 Turn 的字节区间索引”（方案 B），否则回读仍要全量解析。

### 4.3 方案 B（应做）：按 Turn 的分块字节索引 sidecar

**目标**：进程重启后的冷启动，只解析尾部若干 Turn，而不是 100MB。

**索引内容**（每会话一个 sidecar，放在 `~/.cloudcli/` 或源文件同目录的缓存区，按 `transcriptPath` 哈希命名）：

```
{
  version: 1,
  transcriptPath,
  fileSize, mtimeMs,
  prefixHash,             // 前 N 字节/前 N 行的稳定指纹
  turns: [
    { startSeq, endSeq, byteStart, byteEnd, rowCount, userPromptSnippet? }
  ]
}
```

构建方式：第一次全量解析时顺手记录每行的字节偏移与 Turn 边界；之后只在文件追加时补尾部 Turn。

冷启动读尾部：先 `stat`，校验 `fileSize/mtime/prefixHash`；有效则 seek 到倒数第 K 个 Turn 的 `byteStart`，只读该区间并局部归一化。无效则回退全量。

**风险/代价**：
- 归一化的跨行依赖仍存在（tool_result 可能在更早行、checklist 折叠需要上下文）。对“只读尾部窗口”可以接受轻微语义差异（例如窗口起点处缺一个更早的 tool result 归属），但**必须与 rows 模式做对拍**，确认显示行一致。
- sidecar 是第二份磁盘状态，需要失效与清理策略；不能替代源文件事实源。
- 初次构建仍需全量一次；只有“第二次及以后冷启动”受益。

### 4.4 方案 C（可延后）：持久化归一化行索引

把归一化后的 `NormalizedMessage[]` 以 JSONL 或 SQLite 落盘，按 `(transcriptPath, prefixHash)` 建索引，分页直接 seek 行区间。paseo 的 `sqlite-backend.ts` 就是这个形态，但前提是它自建 store。对 CloudCLI：

- 优点：冷启动接近 O(页大小)，连归一化都省。
- 缺点：归一化逻辑一改就要全量重建；磁盘占用可能接近源文件；外部 provider 可能随时改写文件，索引失效判定复杂。
- 结论：**不在阶段 1 做**。等 A+B 的真实收益数据出来再评估。

### 4.5 必须 / 应做 / 延后

| 优先级 | 项 | 理由 |
| --- | --- | --- |
| 必须（阶段 1） | 缓存预算按堆重算、单会话上限、超大条目降级 | 直接防 OOM，改动小 |
| 必须（阶段 1） | 稳定指纹（排除 timestamp/toolResult） | 修 Cursor 游标必 stale；统一游标的前提 |
| 必须（阶段 1） | 游标接口 + turns/rows 兼容 | 主链路切换的基础 |
| 应做（阶段 1 末/2） | 追加式增量解析 | 消除运行中重解析 100MB |
| 应做（阶段 2） | Turn 级字节 sidecar 索引 | 冷启动只解析尾部 |
| 可延后（阶段 5+） | 持久化归一化行索引（SQLite/JSONL 镜像） | 成本高，先看 A+B 数据 |

---

## 5. 双轨迁移

### 5.1 旧接口保留给谁

- `rows`：
  - “Load all” `loadAllMessages`（useChatSessionState.ts:2490 附近）→ `fetchFromServer(limit:null)`；
  - 导出 `loadFullTranscript` → `fetchFromServer(limit:null)`；
  - 服务端 `fetchOutline`（sessions.service.ts:1110）内部 `fetchHistory({limit:null, offset:0})`；
  - 现有外部调用方/脚本。
  - **这些都不改**：它们要的就是“完整数组”，与游标无关。
- `turns`：灰度期作为回退开关。前端通过一个特性开关决定 `fetchFromServer` 用 `cursor` 还是 `turns`；出问题一键回退。
- `cursor`：新的主链路（打开、向上/向下翻页、seek）。

### 5.2 前端如何切换

存量调用点（用于评估改动面）：

- `useSessionStore.ts` `requestSessionHistoryPage`（:157）增加 `pageMode=cursor` 分支与 `cursorPageInfo` 解析。
- `fetchFromServer`（:805 存 `turnPageInfo`）改为存 `cursorPageInfo`；`fetchMore`（:834-960）与 `fetchNewer`（:974-1015）从“传 cursor 字符串 + 失败兼容 STALE”改为“传 `{direction, cursor}`”。
- **移除** rows -era 的 overlap/bridge 补偿：`mergeLatestServerPage`、`planLatestPageBridge`、`findLatestPageOverlapLength`、`isOlderPageShifted` 等（`sessionMessagePagination.ts`）在主链路不再使用；`refreshLatestSlotFromServer` 的桥接循环由 `direction=newer` 直接补页替代。
- `useChatSessionState.ts` 的 `loadOlderMessages`（:1403）与 `fetchNewer` 触发（:1479）只改协议参数，滚动/锚点逻辑不动。

保留两条不变量：`serverMessages`/`realtimeMessages` 分离、`merged` 派生缓存——游标只改“怎么取”，不改“怎么合并”。

### 5.3 新旧对拍

1. **纯函数对拍**：给定同一份 `NormalizedMessage[]`，`paginateHistoryByTurn` 的 turns 页并集 vs `cursor` 各方向页并集，断言行序列完全一致（含 partial 边界）。
2. **HTTP 对拍**：对每个 provider fixture，分别用 `pageMode=turns` 与 `pageMode=cursor` 从 tail 一直翻到 head，断言：
   - 页并集去重后顺序一致；
   - 每页 `messages` 是同一数组的连续切片；
   - `total`、`hasOlder/hasNewer` 在边界一致。
3. **动态对拍**：
   - 追加一行 → 旧 `older` 游标仍可用，`newer` 能取到新行；
   - 追加一整 Turn → 同上；
   - 截断/rewind → `reset=true` + tail，不返回拼接页；
   - 运行中（tool result 后到）→ 旧游标不因 toolResult 回填而 stale。
4. **Cursor 回归**：专门用例覆盖“两次读取 timestamp 不同但游标仍有效”。

---

## 6. 性能与内存估算

### 6.1 实测（本机，2026-12-01）

样本：`/Users/selier/.claude/projects/.../fbb9bb17-....jsonl`，10,226,368 字节 / 3,243 行。

| 指标 | 实测值 | 方法 |
| --- | --- | --- |
| 读文件 + 解码 | 4.7 ms | `readFileSync` |
| `JSON.parse` 逐行 | 22.6 ms | 3,243 条全部成功 |
| 解析后常驻堆 | +51.7 MB（5.3× 源字节） | `--expose-gc` 前后 RSS 差 |
| 现有 `createSnapshotVersion` | 25.4 ms / 3243 条 | 复刻其逻辑，逐条 `JSON.stringify`+SHA-256 |

### 6.2 推算（线性外推，需真实样本校正）

假设 100MB 约 32k 行（按样本行密度 3,243/10.2MB 外推）。

| 指标 | 推算值 | 依据 |
| --- | --- | --- |
| 读取 | ~50 ms | 线性 |
| JSON 解析 | ~220 ms | 22.6ms × 10 |
| 原始对象常驻 | ~520 MB | 51.7MB × 10（5.3×） |
| 归一化 + prepare 峰值 | 0.8-1.5 GB | 经验倍数，**未实测** |
| 现有 turns 哈希/页 | ~250 ms | 25.4ms × 10 |
| 缓存 256MB 可容纳 | 2 个 100MB 会话 | 文件字节口径 |
| 上述两会话的实际堆 | ~1.0-1.5 GB | 5.3× 以上 |

### 6.3 游标化后的预期

- 每页固定开销从 `O(total)`（哈希）降为 `O(prefixHash 长度)`；前缀哈希可缓存到会话条目，`stat` 不变时复用。**单页 CPU 预计从 ~250ms 降到 <5ms**（推算）。
- 增量解析后，运行中 `complete` 的刷新成本从「重解析 100MB」降为「解析新增几 KB-几 MB」，但 **`prepareTranscriptMessages` 仍是 O(total)**，除非同时做跨行状态 checkpoint。因此只承诺「省 JSON.parse、不省归一化」，不承诺「1-2 个数量级」；实际收益需要用 P0 样本测量（10.2MB 样本实测全链路约 50ms，解析只占约 30ms，归一化占比更高）。
- sidecar 冷启动后，首次打开只解析尾部 K 个 Turn；**100MB 冷启动从 1.5-3s 降到 100-300ms**（推算，取决于 K 与尾部占比）。

---

## 7. 风险

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 稳定指纹过严/过松 | 过严：每页都 stale；过松：改写检测不到，拼接错页 | 只保留结构事实；用 1.5 的 Cursor 与“toolResult 回填”两类用例钉住 |
| 归一化中间态导致 seq 偏移（checklist 折叠、tool result 归属） | 旧游标错位 | 契约限定“追加只发生在尾部”；older 方向安全；newer 遇偏移返回 reset；对拍覆盖 |
| 100MB 样本不存在 | 所有大文件结论都是推算 | 阶段 0 收集真实大 transcript，重跑 6.1 基准 |
| 增量解析的跨行状态 | 尾部局部归一化与全量结果不一致 | 保留状态 checkpoint；与 rows 全量结果对拍；不一致则回退全量 |
| sidecar 与源文件并发写 | 索引读到半截数据 | 以 `stat` 的 size/mtime + 前缀哈希三重校验；校验失败回退全量 |
| 缓存预算改动引发命中率下降 | 频繁重解析 | 分档阈值 + 指标（命中率、解析耗时、堆占用）观测后再调 |
| 双轨期间两套坐标并存 | 维护成本、行为分叉 | 游标只做“读取坐标”，不改合并/渲染；用开关回退；稳定后删 turns |
| 移动端（WKWebView） | 5MB/页的 byteBudget 上限可能造成解析尖峰 | 移动端下调 `byteBudget`；本分析只涉及服务端，客户端窗口另议 |

---

## 8. 分阶段验收用例

### 阶段 1：统一游标（后端）

1. **静态对拍**：同一 fixture 下，turns 全页并集 == cursor 全页并集（顺序、去重后逐行相等）。
2. **tail**：空缓存打开，返回最新窗口；`hasNewer=false`，`hasOlder` 正确。
3. **older 链**：从 tail 的 `olderCursor` 连续翻到 head，无重复、无丢失，最后一页 `hasOlder=false`。
4. **newer 链**：从中间窗口用 `newerCursor` 翻回 tail，与 tail 页一致。
5. **seek**：`seekAnchorId` / `seekSnippet` / `seekTimestamp` 三种命中各自落点正确；超大 Turn 返回命中窗口且 `partial` 正确。
6. **append-only**：取一页后追加 1 行 / 追加一整 Turn，旧 `olderCursor` 仍有效；`newerCursor` 能取到新行。
7. **截断/rewind**：`currentTotal < cursor.n` → `reset=true` + tail；客户端不进入重试循环。
8. **Cursor 合成 timestamp**：两次读取 `timestamp` 不同，游标不 stale（修复 1.5）。
9. **toolResult 回填**：同一位置 toolResult 从空变为有内容，旧游标不 stale。
10. **跨会话**：把 A 的游标发给 B → 400/`INVALID_HISTORY_CURSOR`（沿用 `decodeCursor` 的 `sid` 校验）。

### 阶段 1 末：缓存与增量

11. **预算**：构造两个“大”会话（可用膨胀 fixture），验证按堆预算淘汰，进程 RSS 不超阈值。
12. **增量**：向 transcript 追加 N 行，缓存只解析新增段（用计数器/日志断言），页内容正确。
13. **降级**：超过单会话阈值的会话不进入全量缓存，打开仍可用（走尾部保留读）。

### 阶段 2：sidecar

14. **冷启动**：kill 进程后用 sidecar 打开 100MB（或现有最大）会话，首屏时间与解析量符合预期。
15. **失效**：改写文件前缀 → sidecar 拒绝，回退全量并重建。
16. **追加**：追加后 sidecar 只补尾部 Turn，与全量解析结果对拍一致。

### 阶段 2：双轨

17. **开关**：cursor 开关关闭时，前端行为与今天完全一致（turns + rows 补偿链）。
18. **导出/Load all**：仍走 `rows`，文件内容与 cursor 模式显示一致。
19. **回归**：现有 `sessions.service.test.ts`、`slice-tail-page.test.ts`、turn 分页测试全部通过；新增对拍测试独立成文件。

---

## 9. 需要用户拍板的决策点

1. **stale 的返回形态**：`pageMode=cursor` 下用 **200 + `reset=true` + fresh tail**（推荐，客户端无错误分支），还是继续 **409 `STALE_HISTORY_CURSOR`**（与 turns 一致，但前端要保留重试逻辑）？**已确认：200 + reset。**
2. **100MB 大会话的服务端策略**：接受“超大会话不常驻全量缓存、每次按窗口回读”（省内存、单页可能稍慢），还是坚持“全量常驻 + 更大预算”（首屏快、内存风险高）？这直接决定阶段 1 的缓存改造幅度，也决定是否需要提前做 sidecar。**已确认：不常驻全量 + 窗口回读 + sidecar；两级阈值 20 MB / 50 MB。**
3. **turns 的退役时机**：游标稳定并完成 1-2 个版本灰度后，是否允许删除 `pageMode=turns` 代码路径，只留 `rows`（load all/导出）与 `cursor`？（不删则长期双轨维护。）**已确认：灰度后删除。**

---

## 附：关键符号索引

| 符号 | 位置 |
| --- | --- |
| `sessionsService.fetchHistory` | `server/modules/providers/services/sessions.service.ts:1029` |
| `readCurrentContextHistory` | 同上 :346 |
| `sessionHistoryCache.getFullHistory` 调用 | 同上 :378 |
| `paginateHistoryByTurn` | `server/modules/providers/services/turn-history-pagination.service.ts:212` |
| `createSnapshotVersion` | 同上 :27 |
| `decodeCursor` / `STALE_HISTORY_CURSOR` | 同上 :46 / :222-234 |
| `findTurnStartBefore` / `findTurnEndAfter` / `serializedBytes` | 同上 :74 / :82 / :150 |
| `sessionHistoryCache` 常量与 LRU | `server/modules/providers/services/session-history-cache.service.ts:56-78` |
| `sliceTailPage` | `server/shared/utils.ts:782` |
| `prepareTranscriptMessages` | `server/shared/message-unification.ts:385` |
| Claude `fetchHistory` | `server/modules/providers/list/claude/claude-sessions.provider.ts:1828` |
| Codex `fetchHistory` / `getCodexSessionMessages` | `server/modules/providers/list/codex/codex-sessions.provider.ts:2654` / `:1502` |
| WorkBuddy `fetchHistory` / streaming collector | `server/modules/providers/list/workbuddy/workbuddy-sessions.provider.ts:882` / `:479` |
| Cursor `fetchHistory` / `baseTime` | `server/modules/providers/list/cursor/cursor-sessions.provider.ts:403` / `:443` |
| OpenCode `fetchHistory` / outline 分页 | `server/modules/providers/list/opencode/opencode-sessions.provider.ts:881` / `:900-920` |
| history 路由 | `server/modules/providers/provider.routes.ts:1586` |
| `FetchHistoryOptions` / `FetchHistoryResult` | `server/shared/types.ts:958` / `:1001` |
| paseo `AgentTimelineCursor` / fetch 结果 | `packages/server/src/server/agent/agent-timeline-store-types.ts:23-71` |
| paseo `fetchTimelinePage`（stale/gap/reset） | `packages/server/src/server/agent/timeline/internal/fetch-page.ts:26-80` |
| paseo `selectPage` 各方向 | `packages/server/src/server/agent/timeline-projection.ts:659-820` |
| paseo 协议请求/响应 | `packages/protocol/src/messages.ts:2213` / `:5400` |
| paseo 客户端请求计划 | `packages/app/src/timeline/timeline-sync-plan.ts:40-102` |

---

## 审阅批注

### WorkBuddy

> [!CAUTION] **本节的 `epoch` 定义与 02/04 的消费语义冲突。**
> §2.3（`:150/167/173`）把 `epoch = hash(rows[0..n))`，`n = snapshotTotal`；对新建 tail 页来说 `n` 是当前总数，**追加即换 epoch**。但 02 §2.1（`02-frontend-store.md:127`）规定「epoch 变化 → 丢弃全部范围整体 rebase」，04 §2.4（`04-jump-navigation.md:225`）又说「追加……epoch 会变，标记 dirty 即可」。建议本节先给出两个字段的独立定义（谱系 epoch 与尾部 headVersion），再写游标校验，否则 P1 与 P2 无法同时成立。

> [!WARNING] **§4.2 A2 与 §6.3 的性能结论自相矛盾。**
> A2（`:296`）承认增量解析后仍要整体跑 O(total) 的 `prepareTranscriptMessages`，§6.3（`:420`）却写「运行中 `complete` 的刷新成本……预计降低 1-2 个数量级」。省掉的是 JSON.parse（实测 22.6ms/10MB），留下的是归一化（经验 1.5-3× 解析）。要么把 `prepareTranscriptMessages` 也做成增量并保留跨行状态 checkpoint，要么把该结论改为「省解析、不省归一化」，并相应下调 P1 1b 的收益预期。

> [!IMPORTANT] **§4.3/§4.4 的「局部解析」必须显式保证全局 `seq`。**
> 本节把 `seq` 定义为「`prepareTranscriptMessages` 之后完整数组的下标」，但 A3/B 又允许「只解析尾部窗口」或「按 Turn 字节区间回读」。如果窗口解析后按窗口内下标编号，`seq` 就不再是全局坐标，游标与 sidecar 的 `startSeq` 会整体错位。建议在 2.1 的不变量里补一条：**任何局部解析结果都必须经 sidecar 的 `startSeq/endSeq` 平移成全局 seq**，并加一条对拍用例（窗口解析 vs 全量解析，同一行 seq 相等）。

> [!NOTE] **`epoch` 与现有 `snapshotVersion` 字符串不可直接对拍。**
> §2.3（`:150`）写「取前 22 字符（与现有 `snapshotVersion` 长度一致，便于灰度对拍）」。长度确实一致，但新指纹排除了 `timestamp/toolResult`，同一份历史算出的值必然不同，「便于对拍」不成立。真正的对拍应按 §5.3 做页并集逐行比较，版本字符串只能各自内部使用。

> [!NOTE] **单会话阈值与总方案不一致。** 本节 A1（`:290`）写「如 20MB」，总方案 §P1 1b（`00-总方案.md:136`）写「>50 MB 或 >20 万行」。建议统一成两级阈值，并在 P0 用真实样本校准。

> [!TIP] **非确定性字段的防线建议从「个例」升级为「回归」。** 我已复核：归一化路径里只有 `cursor-sessions.provider.ts:443` 用 `Date.now()`，`message-unification.ts` 无时钟/随机源。建议把「provider reader 不得在归一化中读取时钟/随机数」写成 reader 契约并加 lint 或单测，避免下一个新 provider 再制造一次「游标必然 STALE」。

### Codex

> [!WARNING] **§2.1 的 `seq` 稳定性前提写的是“追加只发生在尾部”，但 `seq` 定义在 `prepareTranscriptMessages` 之后。**
> 该函数会在 checklist 快照被后一条 supersede 时删除更早的行（`server/shared/message-unification.ts:425-447`）。因此“磁盘 append-only”不等于“归一化数组 append-only”：一条 TaskCreate 追加就会让 `[0,n)` 变短、后续 `seq` 左移，`older` 方向也会 stale。建议把 `seq` 移到归一化前的物理行，或把 P1 的 append 验收拆成“普通追加”与“折叠型追加”，后者按 reset 契约处理。

> [!WARNING] **§6.3 的“单页 CPU 从 ~250ms 降到 <5ms”与 §2.3 的 epoch 计算方式不一致。**
> `epoch` 仍要对 `[0,n)` 每行计算 content/displayText 摘要再哈希；`stat` 在流式期间每次 `complete` 都变，“stat 不变时复用”正好在最需要的时候失效。结果仍是每个 `complete`/翻页 O(total)，和要消灭的 `createSnapshotVersion` 同阶。建议把前缀哈希设计成可增量追加的 Merkle/分段哈希（按 Turn 或固定块），并按 `(epoch,n)` 缓存；P1 验收要测“流式追加期间每页 CPU”，不能只测静态会话。

> [!IMPORTANT] **`seek` 的方向语义与 §3.1 的请求枚举互相矛盾，`endSeq` 还有一行边界的歧义。**
> §2.2 定义了 `seek` 方向，§3.1 的 `direction` 枚举却只有 `tail|older|newer`，且把 `seek*` 绑到 `direction=tail`；而 `tail` 又被定义为“最新窗口，hasNewer=false”。同一请求无法既是 tail 又是 seek 窗口。建议把 `seek` 作为独立 direction 或独立动作，并明确 `tail` 不接受 seek。另一个边界：§2.2 说 `newer` 返回“严格晚于 cursor.seq”，§3.2 的 `newerCursor` 指向 `endSeq`；若 `endSeq` 是半开区间（04 §3.2 的写法），严格大于会跳过 `endSeq` 那一行。请统一“所有区间半开 `[startSeq,endSeq)`，`newer` 接受 `seq >= cursor.seq`”，并加一条首尾相邻页的逐行断言。

> [!NOTE] **A2/A3 的“字节偏移增量”只对部分 provider 成立。**
> `sessionHistoryCache` 只覆盖有 `jsonl_path` 的 JSONL provider；Cursor 是每会话 `store.db`，OpenCode 是共享 `opencode.db`，Claude 还会额外读 subagent JSONL。“追加式增量解析”和 sidecar 不能只按主文件字节偏移描述，否则 P1 1b 的“所有 provider”会被低估。建议在 §4.2/§4.3 明确适用范围：JSONL transcript 走字节增量；SQLite/共享库走 rowid/updated_at 游标或保持整库快照，并单列验收。

> [!NOTE] **A2 没有定义并发写入时的半行边界。**
> provider 正在写 JSONL 时，新增段末尾可能是半行；直接 `JSON.parse` 会失败并把整个增量读回退成全量。建议约定：只消费到最后一个换行符，尾部的半行留在 `lastParsedByteOffset` 之前，下次再读；并把“读到半行”加入阶段 1 单测。
