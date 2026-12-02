# 前端数据层：会话 store 现状、病灶与游标化方案

- 状态：分析完成，待评审（v0.1）
- 日期：2026-12-01
- 范围：`useSessionStore` / `useChatSessionState` 的数据层与分页状态，不含滚动控制器实现细节（见滚动线）
- 输入：[对齐纪要](../CloudCLI会话加载重构-对齐与方案输入.md)、[04 消息存储](../../architecture/04-message-store-and-lazy-loading.md)、[05 滚动](../../architecture/05-scrolling.md)
- 结论口径：引用行号以本文写作时的 `cloudcli-dev` 工作区为准

---

## 0. 一句话结论

当前 store 是「**一个会话一个槽位 + 一个连续 server 窗口 + tail-offset/快照游标两套分页语义**」，
所有正确性都建立在 `sessionMessagePagination.ts` 的 overlap / bridge / shifted 补偿上。
游标化不是给它加字段，而是把「**已加载范围**」变成一等公民：槽位持有 `lineage/headVersion + ranges + 行级 seq + 双向 cursor`，
行级 overlap 探测退化为 O(1) 的 seq 邻接判断（允许空洞），实时行只做「范围感知」的裁剪。
`visibleMessageCount` 与 `prependedRowCount` 属于渲染窗口，必须留在视图层，数据层不能再让它们参与取数决策。

---

## 1. 现状与病灶

### 1.1 槽位状态

定义在 `src/modules/chat/hooks/useSessionStore.ts`：

```ts title=SessionSlot 现状（useSessionStore.ts:43-65）
export type SessionSlot = {
  serverMessages: NormalizedMessage[];   // REST 返回的连续持久后缀
  realtimeMessages: NormalizedMessage[]; // WebSocket 行，上限 500
  merged: NormalizedMessage[];           // 渲染列表，派生缓存
  _lastServerRef / _lastRealtimeRef      // merged 的失效判据
  _historyMutationQueue: Promise<void>;  // 单会话历史请求串行化
  status: 'idle' | 'loading' | 'streaming' | 'error';
  fetchedAt: number;                     // 30s 过期判据
  total: number;                         // 服务端报告的可渲染行数
  hasMore: boolean;                      // 仅表示「更旧」方向
  offset: number;                        // 已持有的持久行数（rows 语义）
  tokenUsage: unknown;
  turnPageInfo: TurnHistoryPageInfo | null; // Turn 快照游标
  turnPageByteBudget?: number;
};
```

关键事实：

| 字段 | 真实语义 | 谁写 | 病灶 |
| --- | --- | --- | --- |
| `serverMessages` | 一段**连续**持久窗口，旧→新 | `fetchFromServer` / `fetchMore` / `fetchNewer` / `truncateAt` / `refreshLatestSlotFromServer` | 一旦中断连续性（seek 中窗 + tail），没有数据结构能表达，只能整段替换 |
| `merged` | `serverMessages + realtime` 按时间排序并去重 | `recomputeMergedIfNeeded` (`:576-585`) | 每次准备都全量排序（`computeMerged :534-570`），窗口越大越贵 |
| `hasMore` | **只**表示更旧方向还有行 | 各取数路径 | 没有 `hasNewer` 字段；「是否完整」被拆到视图层的 `hasNewerMessages`（`useChatSessionState.ts:478`） |
| `offset` | rows 模式下是 tail-offset；turns 模式下被当成「已持有行数」 | `:804`、`:901`、`:947` 等 | 同一个字段两种语义，turns 页（一个 Turn 可能几百行）下与 `total` 无可比性 |
| `turnPageInfo` | `{snapshotVersion,nextCursor,newerCursor,partial}` | `:805-808`、`:896-899` | `partial.older/newer` 被校验（`:114-143`）却**从未被任何消费方使用**，部分 Turn 的边界信息丢失 |
| `status` | 仅 `fetchFromServer` 写 | `:785`、`:790`、`:810`、`:824` | 不表达「请求已返回、几何未 settle」，也没有重试/退避状态 |

> 槽位永不删除（`getSlot :763-769`，只有 `dropSession :1302` 例外），所以**迟到响应可以安全写回非活跃会话的槽位**；
> 但视图层的分页状态（`hasMoreMessages/totalMessages/messagesOffsetRef`）是按活跃会话覆盖的，
> 迟到响应一旦写进视图层就会串会话 —— 这一点由各调用点的 `activeSessionIdRef` 检查兜住，属于「散落式正确」。

### 1.2 取数函数职责矩阵

| 函数 | 入口 | 当前职责 | 失败面 |
| --- | --- | --- | --- |
| `fetchFromServer :777-829` | 会话打开（turns）、搜索 seek、load all（`limit:null`）、导出 | **整段替换** `serverMessages`；turns 模式写 `turnPageInfo` | 替换语义使「中窗 + 尾部」的二段加载不可能；seek 后原 tail 窗口直接丢弃 |
| `fetchMore :834-965` | 顶部滚动 `loadOlderMessages` | turns：按 `nextCursor` 取更旧页并 `mergeOlderServerPage` 前插；rows：按 `offset` 取页 + `isOlderPageShifted` 重试一次 | stale cursor 分支（`:869-893`）用 fresh latest 页**整体替换窗口**却返回 `prependedCount: 0`，视图层既不做锚点恢复也不扩窗，读者会被瞬移且无补偿 |
| `fetchNewer :968-1030` | 搜索中窗底部下滑 | 按 `newerCursor` 追加；用 `findLatestPageOverlapLength` 去重后 append | 复用「latest 页」的 overlap 语义做 append，方向相反；stale 分支同样整体替换、`appendedCount:0` |
| `refreshLatestFromServer :1128-1152` → `refreshLatestSlotFromServer :606-729` | `complete`、WS 重连、外部更新、stale 激活 | rows tail 刷新 + overlap/bridge 缝合 | 对**中窗**无法缝合：`planLatestPageBridge` 从 tail 往旧走，触到 `hasReachedCachedTailTimeBoundary` 就放弃，最终 `nextServerMessages = null`，只 `console.warn` 保留旧窗口（`:708-711`）。新 tail 行不会进入 `serverMessages` |
| `appendRealtime :1084-1100` | WS 兜底分支 | upsert 到 realtime，裁剪到 500 | 只增不删；`pruneRealtimeSupersededByServer` 只在 tail 刷新后跑，中窗/前插不跑（04 文档明确） |
| `truncateAt :1044-1082` | `history_truncated` | 按 `transcriptAnchorId` 在**当前窗口内**找锚点并截断 | `cutIndex < 0` 直接 `return`（`:1051`）：被编辑的消息在未加载的更旧页时**整次截断静默失效**，重发后出现重复，直到刷新 |
| `seedSession :1110-1121` | 侧问恢复 | 批量灌 realtime | 与 cursor 无关，可保留 |

### 1.3 补偿机制的职责与失败面

`src/modules/chat/utils/sessionMessagePagination.ts` 的七个导出，本质是在「没有可信位置」时用内容比对推断位置：

| 符号 | 解决的问题 | 失败面 |
| --- | --- | --- |
| `messagesRepresentSamePersistedRow :45-71` | 行等价（id → toolId → rowid → sequence → 内容元组） | 内容回退含 `JSON.stringify(toolInput)`，在长窗口上是热路径；Codex 每次读都换 id，只能靠它 |
| `findLatestPageOverlapLength :74-93` | 新 tail 页与缓存后缀的重叠长度 | 最长优先、逐行比对，最坏 O(n·m) |
| `mergeLatestServerPage :156-179` | overlap>0 才拼；overlap=0 原样返回 | 靠「不拼」保正确，代价是丢弃新页 |
| `mergeOlderServerPage :186-217` | 旧页尾部 vs 缓存头部重叠 | 同上，每次前插都要扫 |
| `planLatestPageBridge :100-128` | 无重叠时按 `nextTotal-previousTotal` 规划补齐块 | 只是下界；一次 Turn 行数与 `total` 增量不一致时要多轮 20 行步进 |
| `hasReachedCachedTailTimeBoundary :135-150` | 跨过缓存尾部时间就停 | 重写脚本可能无时间重叠，导致桥接永远走不到锚点 |
| `isOlderPageShifted :252-262` | 旧页是否漂移到新位置 | 依赖 `total` 与时间序；WorkBuddy 边写边读时只能「尽量不错」 |

结论：这些补偿是**没有稳定 seq 时的必要代价**。一旦后端给出可比位置（`lineage + prefixHash + seq`），
它们应从主链路退场，只留在 rows 兼容层；每次前插的 overlap 扫描应变成
「`response.endSeq` 之后的下一个存活 seq 是否等于 `loaded.startSeq`」的 O(1) 判断（paseo `acceptOlderTimelineUnits` 的写法，见 §2.1）。因为 `prepareTranscriptMessages` 会删行，**不能假设 seq 连续**。

### 1.4 其它结构性问题

1. **两套状态源**：slot 里已有 `hasMore/total/offset/turnPageInfo`，视图层又维护
   `hasMoreMessages/hasNewerMessages/totalMessages/messagesOffsetRef`
   （`useChatSessionState.ts:472-479,668`），每个取数路径都手工同步（`:783-786`、`:1418-1421`、`:1495-1498`、`:2046-2049`、`:2162-2165`、`:2503-2506`）。漏一处就出现「显示 N / M」与实际不符。
2. **`status` 不足以驱动 UI**：没有 `settling`。而顶部滚动恰恰需要在「页已返回、几何未稳」时锁住下一次取数，
   现在靠 `topLoadLockRef` + `waitForScrollableEdge` + `anchorSettle` 在视图层补。
3. **整窗重算**：`computeMerged`、`pruneRealtimeSupersededByServer`、`carrySegmentIdentitiesIntoServerMessages`
   都是全窗口扫描；其中 `getUserTurnOrdinalBefore`（`:243-271`）每次调用还会把 `server+realtime` 全量排序。
   在 5000+ 行的真实长会话上，每次 tail 刷新都是 O(n log n) 起步。
4. **`partial` 信息未被消费**：服务端已经知道窗口两端是否切开了 Turn，客户端仍按行处理，
   表现为「半个 Turn 被当成完整 Turn」的跳转/折叠/导出问题。
5. **`hasMore` 与 `newerCursor` 的完整性判定散落**：`hasNewerPageLeft`（`:29-31`）在四个地方重复调用。

---

## 2. 游标化的 store 设计

### 2.1 游标与范围

建议后端在保留现有 opaque `cursor` 的同时，于 `pageInfo` 暴露**可比位置**（paseo 的 `{epoch,seq}` 等价物）：

```ts title=游标协议草案（pageInfo 扩展）
type TurnHistoryPageInfo = {
  mode: 'cursor';
  lineage: string;            // 会话谱系：追加不变，重写/截断/分叉时变化
  headVersion: string;        // 尾部版本：追加即变，只用于判断能否续 newer
  startSeq: number;           // 本页最旧行的 seq（可能不连续）
  endSeq: number;             // 本页最新行的 seq
  nextCursor: string | null;  // 更旧方向不透明续页
  newerCursor: string | null; // 更新方向不透明续页
  hasOlder: boolean;
  hasNewer: boolean;
  partial: { older: boolean; newer: boolean };
};
```

- `startSeq/endSeq` 只用于**比较与缺口检测**，不用于拼接；拼接仍用服务端返回的行。**seq 允许空洞**（`prepareTranscriptMessages` 会删除 supersede 行），邻接判断必须用行级 `seq` 数组，不能假设 `endSeq === startSeq - 1`。
- **rebase 由服务端 `reset=true` 驱动**，客户端不因 `lineage` 变化自行清空。`lineage` 变化只说明「不是同一份历史」，是否重取由服务端显式信号决定。
- 同一 `lineage` 内的追加只改变 `endSeq/headVersion`，不改变已加载行的 `seq` —— 这是「游标在追加时仍有效」的保证，也是 `refresh` 能安全对齐的前提。
- `partial` 必须保留并在 Turn 投影层消费（哪一侧被切开），否则搜索落点与折叠会继续有边界 bug。

> 若后端最终只能给 opaque cursor、给不出数值 seq，则本方案退化为「单窗口 + 不透明双向 cursor」：
> 仍能去掉 rows 主链路的 bridge，但 `retainedRanges` 与精确缺口检测无法实现。该依赖需与后端线确认。

### 2.2 槽位字段

```ts title=游标化 SessionSlot 草案
type LoadedRange = {
  startSeq: number;
  endSeq: number;
  hasOlder: boolean;   // 该范围左端之外是否还有行
  hasNewer: boolean;   // 该范围右端之外是否还有行
};

type SessionSlot = {
  // ── 数据（两条路径保持分离，不 eager merge）──
  serverMessages: Array<NormalizedMessage & { rowSeq: number }>; // 已加载范围的有序投影（可含多段，rowSeq 可空洞）
  realtimeMessages: NormalizedMessage[];
  merged: NormalizedMessage[];
  _lastServerRef / _lastRealtimeRef;

  // ── 位置（替代 offset + hasMore 的散装字段）──
  lineage: string | null;                // 会话谱系
  headVersion: string | null;            // 尾部版本
  ranges: LoadedRange[];                 // 已加载区间，升序；seq 允许空洞
  olderCursor: string | null;            // 最旧段左端续页
  newerCursor: string | null;            // 最新段右端续页
  total: number;                         // 服务端报告，仅展示用
  mode: 'cursor' | 'rows' | 'full';      // 分页语义，见 §4

  // ── 传输/生命周期 ──
  phase: 'idle' | 'loading' | 'settling' | 'error';
  pending: { requestId: string; direction: PageDirection } | null;
  fetchedAt: number;
  tokenUsage: unknown;
  _historyMutationQueue: Promise<void>;  // 保留串行化
};
```

要点：

- **`serverMessages` 与 `ranges` 必须同步维护**：每次 apply 页后，`serverMessages` 由 ranges 决定的有序并集重算，
  不要反向从数组推断范围（推断正是当前补偿的根源）。
- **`ranges` 是唯一的位置事实源**；`offset` 删除。rows 兼容层用单独的 `rows: { offset; hasMore }` 子对象，见 §4。
- **`merged` 仍由引用失效判据驱动**，但 `computeMerged` 只在**受影响范围**上做去重/排序投影（见 §2.5）。

### 2.3 状态机

```mermaid title=分页状态机
stateDiagram-v2
    [*] --> idle
    idle --> loading: 触发取数(initial/older/newer/seek/refresh)
    loading --> settling: 页已 apply，等待渲染窗口/锚点几何稳定
    loading --> idle: deferred(canRequest=false) 或 no-op
    loading --> error: HTTP/网络失败
    loading --> loading: STALE 游标 -> 重新拉最新快照(一次)
    settling --> idle: 几何稳定 / 锚点恢复完成 / 超时降级
    error --> loading: 用户重试或激活补拉
    idle --> idle: 重复触发被 phase!=idle 吞掉
```

- `loading` **只**由 store 写，取数入口先做 `phase !== 'idle'` 的幂等判断；
  这是把视图层的 `isLoadingMoreRef`、`topLoadLockRef` 的「防重入」职责收敛回数据层。
- `settling` 表达「数据已到、渲染几何未稳」，供滚动/自动扩窗读取；它不等同于滚动线的 restore 循环，
  后者仍由视图层持有，但**是否允许再取下一页**改由 `phase === 'settling'` 拒绝。
- `error` 必须保留已加载数据；`STALE`/`reset` 不是 `error`，是同一 lineage 下游标失效后的 rebase 重试。
- `deferred`（隐藏 tab / 非活跃会话）回到 `idle`，由 coordinator 标记 dirty（现有行为保留）。

### 2.4 分页 API 形状

```ts title=分页 API 草案
type PageDirection = 'initial' | 'older' | 'newer' | 'seek' | 'refresh';

type PageRequest =
  | { direction: 'initial'; byteBudget?: number }
  | { direction: 'older'; cursor: string }
  | { direction: 'newer'; cursor: string }
  | { direction: 'seek'; target: SearchTarget }
  | { direction: 'refresh'; anchor: { lineage: string; headVersion: string; endSeq: number } };

type PageOutcome = {
  applied: boolean;
  reason: 'ok' | 'stale-rebased' | 'deferred' | 'error' | 'gap';
  prependedCount: number;   // 供渲染窗口扩窗
  appendedCount: number;
  gap?: { lineage: string; fromSeq: number; toSeq: number }; // 给 catch-up
};

fetchPage(sessionId, request, opts?: { canRequest?: () => boolean; byteBudget?: number }): Promise<PageOutcome>
```

设计约束：

1. **入口只有一个 `fetchPage`**，`fetchFromServer/fetchMore/fetchNewer/refreshLatestFromServer` 变成薄包装
   （切到游标模式时），保证 `enqueueHistoryMutation`、超时、`canRequest` 只实现一次。
2. **返回值是结果而非 slot**：视图层不再需要「拿 slot 再手抄 4 个 state」，
   扩窗只看 `prependedCount/appendedCount`，状态只看 store 派生的快照。
3. **`seek` 不再替换窗口**：在 §3 的单窗口阶段，`seek` 明确声明「丢弃既有范围、新开一段」，
   并以 `PageOutcome.reason`/事件让视图层做一次完整 rebase 和锚点恢复；多窗口阶段则保留。
4. **`refresh` 带锚点**：`anchor = 当前已加载范围的最右端`。若 `anchor.endSeq === 服务端 tail`，取 tail 页追加；
   否则走 §2.5 的 catch-up。
5. **缺口显式化**：`acceptOlder` 只接受 `response.endSeq === loaded.startSeq - 1` 的页，
   其余返回 `gap` 而不是「猜着拼」（paseo `acceptOlderTimelineUnits :696-728`）。
6. **重试/退避在 store 内**：一次 `STALE` 允许重拉一次最新快照；网络失败进入 `error`，由调用方/激活补拉。

### 2.5 realtime 与 server 的合并、run 结束对齐

保持 04 文档的三条不变量：两条数组合并前不 eager merge；持久 transcript 是事实源；每个 run 恰好一个 `complete`。

改造点：

1. **合并逻辑保留**：`computeMerged` 的排序、`readSortTime` 的 `replacesAnchorId` 地板（`:233-236`）、
   `removeOptimisticUserEchoes`、`dedupeAdjacentAssistantEchoes` 都是行为契约，不动。
2. **裁剪改为范围感知**：`pruneRealtimeSupersededByServer` 只在「新 apply 的范围覆盖了 realtime 行所在 Turn」时运行；
   前插/追加都要跑，而不是只有 tail 刷新。判据用 range + 行时间，不再全窗口扫。
3. **run 结束对齐**：`complete` → `fetchPage('refresh', anchor)`：
   - 已加载范围右端 == 快照尾部（`hasNewer === false`）：等价于现在的 tail 刷新，但**按 seq 追加**，不再 bridge。
   - 右端 < 快照尾部（中窗/用户滚走）：**必须补拉 newer 页直到当前**（有界 catch-up，见下），
     否则实时行会漂在窗口尾部之外、且下次刷新仍无法缝合。
   - 期间允许 realtime 行先显示；补齐后由范围裁剪替换为持久行，不闪空态（保留现有 `prune` 的保守性）。
4. **有界 catch-up**：仿 paseo `fetchUntilCurrent`（`viewed-timeline-sync.ts:880-927`）：
   一页一页 `newer`，直到 `hasNewer === false` 或达到页数/字节上限；超限则放弃并把 slot 保持为
   「不完整 + hasNewer」，同时记录 `gap`，绝不做「猜位置拼接」。
   `websocket_reconnected` 走同一条 catch-up，而不是无条件一次 tail 刷新。
5. **迟到响应**：每个 `pending.requestId` 校验 lineage + 服务端返回的 `startSeq/endSeq`；
   lineage 变了或服务端 `reset=true` 时直接丢弃，slot 进入一次 rebase。非活跃会话的响应仍可写回它自己的槽位（槽位常驻的既有收益）。

### 2.6 rewind / truncate

现状见 `truncateAt :1044-1082` 与 `history_truncated` 处理。重构后的规则：

| 场景 | 判据 | 处理 |
| --- | --- | --- |
| 同 lineage 重写（保留历史，截断某点之后） | 服务端给出 `retireFromSeq`（或 anchor 对应 seq） | `ranges` 裁到 `retireFromSeq-1`，`endSeq=retireFromSeq-1`，清 `newerCursor`，保留 `olderCursor`；保留最新一条 `replacesAnchorId` 的实时 echo（现有规则） |
| lineage 变化（分叉/整体重写） | `lineage` 变化 | 丢弃 `serverMessages`、`ranges`、双向 cursor，整体 rebase 最新快照；只保留替换 echo |
| anchor 不在已加载窗口 | 服务端位点可直接落 | **不再静默 no-op**：按服务端位点截断/丢弃范围，或标记 `gap` 后 rebase。这是当前 `:1051` 的确定性 bug |
| 实时行归属 | `replacesAnchorId` / `replacesKeptTailId` | 现有 `removeOptimisticUserEchoes` 语义保留 |

> 建议 `history_truncated` 帧携带 `{ lineage, retireFromSeq, anchorId }`。没有位点时客户端只能在窗口内找 anchor，
> 而「编辑一条未加载的旧消息」正是最容易命中的路径。

### 2.7 跨会话切换

- 槽位常驻：切换只改 `activeSessionIdRef`（`:759-761`），已有设计保留。
- **视图层不再复制分页状态**：`hasMoreMessages/totalMessages/hasNewerMessages` 改为从
  `getSessionSlot(activeId)` + `mode` 派生（`useSyncExternalStore` 或每次 notify 后重算），
  删除 `messagesOffsetRef`。
- 会话切换时清空的是「视图层的渲染窗口/锚点/滚动 claim」，不是 store 的 ranges；
  `resetPaginationState :1930-1955` 保留，但只重置渲染侧字段。
- 任何异步回调写 React state 前先比较 `activeSessionIdRef` —— 保留现有约定，并集中到一个
  `if (!isStillActiveSession(expected)) return` 辅助函数，减少散落检查。

---

## 3. 窗口模型

### 3.1 是否需要 `retainedRanges`（多段已加载窗口）

结论：**目标形态需要，但不作为第一阶段**。分两步：

**阶段 A（单连续窗口）**

- 槽位只有一段 `ranges: [range]`。
- `seek` 打开中窗时，**明确替换**已加载范围（保留旧 `olderCursor/newerCursor` 中不属于被替换区间的续页指针），
  并让视图层做一次完整 rebase（清渲染窗口、重建锚点）。
- 用户从中窗回到底部继续下滑时，走 `newer` 逐页补齐直到 tail；补齐期间允许有 `gap`，不允许拼错。
- 优点：不引入多段投影、键冲突、渲染窗口切片等复杂度；能先把正确性和状态机做对。

**阶段 B（多段窗口，按需启用）**

触发条件（满足任一即值得做）：

1. 会话内搜索跳转后返回原位置需要避免重拉（当前 seek 会丢弃 tail，返回即重新请求）；
2. 需要客户端缓存（04 §7.4 / replica-cache 阶段）时，缓存天然是多段的；
3. 长会话里「先跳到底、再跳到中间、再回来」是高频路径且重拉成本已可测量地影响体验。

实现时才引入 paseo 式：

- `ranges: LoadedRange[]`，`mergeTimelineCoverage`（`session-stream-reducers.ts:140-173`）式的区间合并/保留；
- 渲染列表按 range 分段有序投影，段间不保证相邻；
- 缺口检测用 `endSeq === startSeq - 1`，不满足即 `gap`（`acceptOlderTimelineUnits :696-728`）；
- 前插合并用 paseo `mergeOlderTimelinePage`（`:808-829`）的思路：只保留「范围之外」的旧行，范围之内的以新页为准。

> 注意：`retainedRanges` 会放大 `normalizedToChatMessages`、`getIntrinsicMessageKey`、
> `LazyMessageRow` 测量缓存、搜索 `data-message-timestamp` 的所有假设。**这是阶段 B 的准入成本，不是顺手能加的。**

### 3.2 与 `visibleMessageCount` 的职责边界

必须写成一条硬规则：

| 层 | 拥有 | 不拥有 |
| --- | --- | --- |
| store（数据窗口） | 哪些行已从服务端取到、范围/缺口、双向 cursor、`phase` | 任何像素、任何 DOM、`visibleMessageCount` |
| 渲染窗口 hook（新） | 当前渲染列表是哪些已加载行（尾部切片或分段切片）、扩窗策略 | 是否发请求、请求哪个 cursor |
| `ChatMessagesPane` / `LazyMessageRow` | DOM 挂载带、测量高度、占位 | 滚动位置、取数 |

具体规则：

1. **取数只由范围边界触发**：渲染窗口触到「已加载范围的上边界」且 `hasOlder/hasNewer` 才取下一页；
   不允许因为 `visibleMessageCount` 变大而取数。
2. **扩窗只由数据到达驱动**：`prependedCount/appendedCount > 0` 时扩 `visibleMessageCount`；
   `loadEarlierMessages` 仍是无网络扩窗（04 既有语义保留）。
3. **自动扩窗**作为阶段 3 的新能力，放在渲染窗口 hook：向上滚动接近窗口顶部时，
   先把 `visibleMessageCount` 扩到已加载范围，再触发 `fetchPage('older')`；
   取数等待期间由 store `phase: 'loading' | 'settling'` 拒绝下一次触发。
4. `prependedRowCount`、`scrollRestoreEpoch`、`pendingScrollRestoreRef` 都留在视图层，
   它们描述的是「这一页刚插进来、几何未稳」，与 store 的 `settling` 是**两个不同事实**，不要合并。
5. `visibleMessages = chatMessages.slice(-visibleMessageCount)`（`:2286-2289`）在阶段 A 可以保留；
   阶段 B 改为按 ranges 分段取尾窗口，仍保持「一个渲染切片」的口径。

---

## 4. 兼容层：rows 模式

保留的调用方（对齐纪要 §5.1、04 文档）：

- `loadAllMessages`（`limit:null`，`useChatSessionState.ts:2465-2529`）；
- `loadFullTranscript` / 导出（`ChatExportMenu` → `onLoadFullTranscript`）；
- 旧调用方 / 未升级的 provider（服务端 turns 不可用时回落 rows）。

隔离原则：**两套状态不共享字段、不互相写。**

```ts title=兼容层模式判断
type SessionSlot = {
  mode: 'cursor' | 'rows' | 'full';
  // cursor
  lineage?: string; headVersion?: string; ranges?: LoadedRange[]; olderCursor?: string | null; newerCursor?: string | null;
  // rows（仅 rows/full 模式）
  rows?: { offset: number; hasMore: boolean };
  // 共用
  serverMessages; realtimeMessages; merged; total; phase; fetchedAt; tokenUsage;
};
```

- `fetchPage` 根据 `mode` 分派：`cursor` 走 §2；`rows` 走现有 `fetchMore`/`refreshLatestSlotFromServer`。
- `loadAllMessages` 成功后把 slot 置为 `mode:'full'`：`serverMessages` 是全量、`ranges` 为单段整表、
  `olderCursor/newerCursor=null`。之后 `fetchMore` 直接 no-op（`hasOlder=false`），不再碰 rows 补偿。
- 导出只读 `fetchFromServer(limit:null)` 的返回值，**不改渲染窗口**（04 既有规则保留）。
- 行级 helper（overlap/bridge/shifted）只服务 `mode:'rows'`；主链路的 cursor 模式不得调用它们。
- 双轨期间的禁止项：cursor 页响应不写 `rows.offset`；rows 页响应不写 `lineage/ranges`。
  任何一条被写混，`serverMessages` 的连续性假设就会在两个语义间漂移。

---

## 5. 迁移步骤与对拍

原则：**先把「位置」做对，再把「滚动/扩窗」接上，最后才谈多段窗口与缓存。**
每步都能单独上线、单独回滚，旧实现默认在。

| 步 | 改动 | 开关 | 对拍/验收 |
| --- | --- | --- | --- |
| 0 | 基线：真实长会话录制页序列（请求参数 + 响应体 + merged ids + 耗时/内存） | 无 | 7 类症状可复现；`merged` 序列基线留档 |
| 1 | 后端 `pageInfo` 增加 `lineage/headVersion/prefixHash/startSeq/endSeq/hasOlder/hasNewer`，保留旧字段 | 后端灰度 | 新旧响应对同一会话内容一致；追加/重写时 seq 行为正确 |
| 2 | store 增加 `ranges/lineage/headVersion/行级 seq/cursor/phase`，旧函数改为在它们之上实现；行为不变 | 无（纯内部） | 现有测试全绿；`merged` 与基线逐帧一致 |
| 3 | 新增 `fetchPage` 游标主链路（initial/older/newer），`fetchMore`/`fetchNewer` 在 cursor 模式下转调；去掉主链路 overlap/bridge/stale 重试 | `cursorStore`（localStorage/诊断开关，默认旧） | 回放步骤 0 的页序列给两套实现，断言 `merged ids`、`hasOlder/hasNewer`、请求次数一致；重复/丢行用例 |
| 4 | `refresh` 改为 cursor catch-up；`complete`/重连走 newer 补齐 | 同上 | 中窗 + 新 turn、重连、外部更新三类用例；无拼错、无丢 tail |
| 5 | 视图层分页状态改为派生；删除 `messagesOffsetRef` 与手抄 setter | 跟随开关 | 分页 UI 数字一致；会话切换无串写 |
| 6 | `truncateAt` 改为服务端位点驱动；补「anchor 不在窗口」用例 | 跟随开关 | 编辑未加载旧消息不再 no-op；替换 echo 规则不变 |
| 7 | `phase: settling` 与自动扩窗接入滚动线 | 独立开关 | 顶部翻页不跳、不重复；一页一次；iOS 不连翻 |
| 8（可选） | `retainedRanges` 多段窗口 | 独立开关 | seek→tail→seek 往返；缓存恢复（若做） |

双轨开关落点建议：

- 单点：`resolveSessionStoreMode()` 收敛到 `@/shared/utils`（读 localStorage，快速设置抽屉的
  实验开关可切），`useSessionStore({ mode? })` 接收覆盖值；`useChatSessionState` 只透传，不各自判断。
- 调试：`window.__cloudcliSessionStoreMode = 'cursor' | 'rows'` 仅诊断构建可用。
- 验收后删除开关，避免长期双轨（两套语义并存正是本次要消灭的病灶）。

对拍 harness 建议放在测试侧（不要进产品代码）：喂同一份「请求→响应」脚本给旧实现与新实现，
比较 `serverMessages` 的 id/时间序列、`ranges` 覆盖、`phase` 终态、请求次数。

---

## 6. 测试影响

### 6.1 绑定实现细节、可重写的测试

| 测试 | 现状绑定 | 重写方向 |
| --- | --- | --- |
| `turnSessionStorePagination.test.tsx` | 断言精确请求参数（`cursor:'older-1'`、`byteBudget`）与前插后的数组 | 保留「结果连续、双向 cursor 推进、stale 只重开一次」的行为断言；请求形状断言下移到 `sessionMessagePagination.test.ts` 的 wire 层 |
| `sessionMessagePagination.test.ts` | rows overlap/bridge/shifted 的纯函数细节 | 保留，但明确标注为 **rows 兼容层**；新增游标邻接/缺口纯函数用例 |
| `sessionTranscriptCompleteness.test.tsx` | 通过 mock `pageInfo` 驱动 hook | 行为断言（两个方向分别报告）必须保留；fixture 改为 `lineage/startSeq/endSeq` |
| `sessionStoreTruncate.test.tsx` | `truncateAt` 的窗口内行为 | 行为断言全部保留（替换 echo、重写时间戳、只留最新替换）；新增 anchor 不在窗口的用例 |
| `transcriptScrollOwnership.test.tsx`（约 99k） | 大量用 mock 页响应驱动真实 hook | 断言是行为级的，绝大多数保留；只改页 fixture 与「请求了几次」的期望值，不改「不拽回/不跳/一页一次」的语义 |

### 6.2 必须保留的行为断言

1. 两条数据路径分离：`serverMessages`/`realtimeMessages` 独立，合并才渲染。
2. `merged` 的时间序、`replacesAnchorId` 排序地板、相邻 assistant echo 去重、乐观 user echo 一对一退休。
3. 每个 run 恰好一次 `complete` 结算；`error` 不是终态。
4. prepend 不动读者：锚点恢复优先于 `scrollHeight` 差值兜底。
5. 顶部一页一次：`topLoadLock` / `TOP_LOAD_LOCK_MIN_PROGRESS_PX` 语义保留。
6. 跟随只在不 `isUserScrolledUp` 时写；手势 stand-down、iOS rubber band、隐藏 tab 不取数、延迟写回读意图。
7. stale cursor 不进入无限重试；一次 rebase 后回到可用状态。
8. 中窗必须同时报告 `hasOlder` 与 `hasNewer`，不能只凭行数判定完整。
9. load all 得到完整数组；导出不依赖 DOM。
10. 跨会话/迟到页不写错会话；搜索跳转不跟到下一个会话。
11. 重复/丢行：任意分页序列下 `merged` 无重复 id、无时间序断裂。

### 6.3 必须新增的用例

- 同 lineage 追加后 cursor 仍有效；lineage 变化或服务端 `reset` 后 ranges 清空并 rebase。
- `prepareTranscriptMessages` 删除中间行（checklist supersede）后，后续行 seq 不左移，ranges 允许空洞。
- `older` 页与已加载范围不相邻时返回 `gap`，不拼接。
- `refresh` 在「已加载范围右端 < 快照尾」时补齐到当前；补齐失败保留 gap 且 UI 仍可用。
- `truncateAt` 的 anchor 在未加载窗口时仍正确截断（当前是 no-op）。
- 双轨对拍：同一页序列，旧/新实现 `merged` 一致。

---

## 7. 风险与需要拍板的决策

### 7.1 最大风险

1. **后端能否给稳定 seq**：这是本方案的硬依赖。没有可比位置，`retainedRanges`、精确缺口、O(1) 邻接判断都做不了，
   只能继续用内容 overlap，收益减半。需与后端线（`backend-cursor`）先对齐。
2. **Turn 页远大于 20 行**：一个 byte budget 页可能一次插入数百行，自动扩窗与 `settling` 的节奏若按「页」而非「行」设计，
   会出现一次手势连翻多页（正是 iOS 症状 5）。需要以「插入高度 / 可滚动高度」作为锁判据，而非页数。
3. **双轨期间状态漂移**：slot 与视图层两套状态一旦继续手工同步，双轨本身就是新 bug 源。步骤 5 应尽早做。
4. **整窗重算的性能**：5000+ 行时 `computeMerged` / `prune` / `carrySegmentIdentities` 的全量扫描会放大到可感知的卡顿；
   游标化应同时把这三处变为范围局部计算，否则「加载更快」会变成「每页更慢」。
5. **多段窗口对渲染的连锁影响**：keys、锚点、搜索定位、折叠状态都建立在「单段有序列表」上，
   阶段 B 必须独立评估，不能与阶段 A 混做。

### 7.2 需要用户拍板的决策点

1. **`retainedRanges` 现在做还是后做？**
   建议：阶段 A 只做单连续窗口 + 明确 rebase；把多段窗口放到阶段 B，以「seek 往返需不需要避免重拉/是否做客户端缓存」为准入条件。
   若要求「搜索跳到中间后再回到底部必须保留原来已加载的 tail 且不重新请求」，则阶段 A 就要引入多段窗口，工期与风险显著上升。

2. **Load all 是否接受「数据全量、DOM 窗口化」？**
   04 文档 §7.1 已把它列为待确认。若接受，`visibleMessageCount` 不必 `Infinity`，
   store 置 `mode:'full'` 即可，iOS 内存风险最低；若不接受（要求 Ctrl+A 能选到全部），
   则必须保留全量挂载，游标化对这条路径的收益有限，还需单独做内存提示/上限。

> 另有一个不经用户拍板、但需与后端确认的事实：`history_truncated` 是否能携带 `{epoch, retireFromSeq}`。
> 不能带则「编辑未加载旧消息」的静默失效无法在客户端根治。

---

## 8. 附：引用索引

- CloudCLI store：`src/modules/chat/hooks/useSessionStore.ts`
- CloudCLI 分页补偿：`src/modules/chat/utils/sessionMessagePagination.ts`
- CloudCLI 视图层：`src/modules/chat/hooks/useChatSessionState.ts`
- CloudCLI 刷新协调：`src/modules/chat/utils/messageHistoryRefreshCoordinator.ts`
- CloudCLI 合并对账：`src/modules/chat/utils/sessionMessageReconciliation.ts`
- CloudCLI 投影：`src/modules/chat/hooks/useChatMessages.ts`
- paseo 槽位/游标：`/tmp/paseo-src/paseo-main/packages/app/src/stores/session-store.ts`（`:320-347`、`:511-578`）
- paseo 归约器：`.../timeline/session-stream-reducers.ts`（`mergeTimelineCoverage :140-173`、`mergeTimelineWindow :461-545`、`applyTimelineIncrementalPath :1263-1331`、`acceptOlderTimelineUnits :696-728`、`processTimelineResponse :1384-1584`、`processTimelineRewind :1741-1793`）
- paseo catch-up：`.../timeline/viewed-timeline-sync.ts`（ports `:390-428`、`fetchUntilCurrent :880-927`）
- paseo 本地副本：`.../runtime/replica-cache/index.ts`（`CachedTimeline :73-80`、预算 `:82-84`）

---

## 审阅批注

### WorkBuddy

> [!IMPORTANT] **槽位缺「每行 seq / 每页 startSeq」，§2.2 的「由 ranges 重算 serverMessages」无法实现。**
> §2.2（`:170`）要求「`serverMessages` 与 `ranges` 必须同步维护……由 ranges 决定的有序并集重算」，但 `LoadedRange` 只有区间，没有行到 seq 的映射；后端响应（01 §3.2）也只给 `pageInfo.startSeq/endSeq`，消息体不带 seq。结果是客户端拿着 `[startSeq,endSeq)` 却无法判断某一行属于哪一段、也无法把 `targetSeq` 映射到具体行。建议二选一并写进 §2.2：① 每页保存 `(startSeq, rows[])`，`serverMessages` 按页序拼接；② 服务端在消息上带 `seq`。04 §3.3（`04-jump-navigation.md:313`）的 `serverSeqs: number[]` 可作为参考。

> [!IMPORTANT] **`epoch` 的消费规则与 01 的定义冲突。**
> §2.1（`:127`）规定「`epoch` 变化 = 重写/截断/分叉，客户端必须丢弃全部范围和 cursor，整体 rebase」。但 01 §2.3 的 `epoch` 是对 `[0,snapshotTotal)` 的指纹，**追加也会改变它**。按本条执行，流式 `complete` 的每次追加都会触发整窗 rebase。建议把「重写/分叉」与「尾部追加」拆成两个信号：`epoch` 只做谱系判定，追加只推进 `endSeq/headVersion`。

> [!IMPORTANT] **`phase: 'settling'` 由 store 持有，但 store 没有任何通道知道「几何已稳定」。**
> §2.3（`:193-196`）把 `settling → idle` 定义在「几何稳定 / 锚点恢复完成 / 超时降级」，§2.4 的 `fetchPage` 返回值（`:210-218`）却没有「settle 完成」的回执 API。store 读不到 DOM 几何，只能靠超时退出；这样 `settling` 要么永久卡住、要么退化成固定延时，和 03 的分页状态机重复发明超时。建议在 §2.4 增加 `markSettled(sessionId, requestId)`（由视图层在锚点恢复完成后调用），或把 `settling` 留在视图层、store 只保留 `loading`。

> [!NOTE] **`PageRequest` 的 `'refresh'` 方向不在后端 wire protocol 里。**
> §2.4（`:201/208`）定义了 `{ direction:'refresh'; anchor:{epoch,endSeq} }`，但 01 §3.1 的请求只有 `tail/older/newer` + `seek*`，没有 `refresh` 也没有 `anchor`。建议注明它只是客户端编排（循环 `direction=newer` 直到 `hasNewer=false`），不是新端点；或者同步给 01 增补协议字段。

> [!TIP] **步骤 5 的「视图层派生」需要同时约束 `resetPaginationState`。** §2.7（`:274-278`）要求删掉 `messagesOffsetRef`、让分页状态从 `getSessionSlot(activeId)` 派生；但 `resetPaginationState`（`:1930`）仍会被多处调用。建议在迁移表里明确：该函数此后只允许重置渲染窗口/锚点/滚动 claim，不得写回 store 的分页字段，否则派生值会被手动清空。

### Codex

> [!IMPORTANT] **§2.3 的“`idle → idle`：重复触发被 `phase != idle` 吞掉”会把 `complete`/重连触发的 refresh 直接丢掉。**
> 场景：用户向上翻页的 `loading` 期间 run 结束，refresh 被吞；older 页返回后没有人再补 tail，`hasNewer` 一直为真，follow 也看不到新行。建议把 `refresh` 建模成可合并的 dirty 标记（pendingRefresh + anchor），在当前请求结束后自动补跑；不要和幂等去重共用“吞掉”语义。

> [!WARNING] **§2.5 第 1 条要求保留 `computeMerged` 的时间排序，但 cursor 模式已经把 `seq` 作为权威位置。**
> 若持久行按 timestamp 排序，而同一 timestamp/合成 timestamp 的行在 `seq` 上并非同一顺序，`merged` 的数组下标就与 `ranges` 的 seq 区间不一致，`targetSeq → 行` 和窗口切片都会错位。建议明确：持久行内部按 `seq` 升序投影，时间排序只用于把 realtime 行插入到对应 Turn；并在 §6.3 加“同一 timestamp 多行 + 合成 timestamp”用例。

> [!IMPORTANT] **§2.5 第 4 条的有界 catch-up 达到上限后没有定义续跑者。**
> 达到页数/字节上限后只“保持不完整 + hasNewer + 记 gap”，但若 `complete` 只触发一次、用户又停在中间不滚动，tail 会永久落后；follow 也可能因为 `hasNewer` 不消费而不恢复。建议补一个 `catchUpPending` 状态和下次 idle/激活时的续跑策略，或在 UI 明确标记“尾部未同步”并提供手动刷新；并加入“连续两次 complete 间隔内只补一页”的用例。

> [!NOTE] **`PageOutcome.gap` 被引入，但 §5 迁移表和 §6 验收都没有消费方/UI 语义。**
> 建议至少在 P2 验收里写清楚：gap 时是保留旧窗口、禁用 follow，还是提示重试；否则实现会各自决定，回到“分布式正确”。
