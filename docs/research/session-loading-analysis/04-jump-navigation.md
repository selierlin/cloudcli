# 04 跳转与定位：搜索命中 / 会话内任意消息

- 状态：分析稿（v0.1），只读分析，未改任何 `src/` 或 `server/` 代码
- 日期：2026-12-01
- 作者：跳转与定位分析员
- 上游输入：[CloudCLI 会话加载重构 — 对齐与方案输入](../CloudCLI会话加载重构-对齐与方案输入.md)（§5.5、§7.2、§8、§9 阶段 4、§11 问题 4）
- 关联架构：[消息存储与懒加载](../../architecture/04-message-store-and-lazy-loading.md)、[滚动](../../architecture/05-scrolling.md)、[工具视图](../../architecture/06-tool-view.md)
- 参考实现：`/tmp/paseo-src/paseo-main/packages/app/src/**`、`packages/server/src/server/agent/**`、`packages/protocol/src/messages.ts`

---

## 0. 结论摘要

1. **"跳转不准"不是单一算法问题，而是三个定位器各自独立、可以互相矛盾**：
   - 服务端 `findSeekIndex`（`turn-history-pagination.service.ts`）：anchor → snippet → 精确 timestamp → 最近 timestamp；
   - 客户端 `findSearchTargetIndex`（`src/modules/chat/utils/searchTargetLocator.ts`）：snippet → 最近 timestamp，**完全忽略 `transcriptAnchorId`**；
   - DOM 层 `findRenderedMessageElement`（`useChatSessionState.ts`）：按 `data-message-timestamp` 精确匹配，**只有最后一次重试才退化为最近时间**。

   三者对同一命中可能得出不同行；客户端还能把服务端已经选对的行覆盖掉。

2. **snippet 是有损的，且两侧有损方式不同**：服务端搜索生成的 snippet 是 150 字窗口、**换行被替换成空格**（`session-conversations-search.service.ts` `buildSnippet`），客户端再剥 ellipsis、截前 80 字、小写后对 `displayText/content/toolInput/toolResult.content` 做 `includes`。跨行命中几乎必然 miss，随后落到"最近 timestamp"。

3. **会话内 seek 采用"替换窗口"而非"合并窗口"**：`useSessionStore.fetchFromServer` 直接覆盖 `slot.serverMessages`，没有 paseo 的 `mergeWindow` / `retainedRanges`。跳转一次就丢掉跳转前的已加载窗口，`slot.offset` 对 seek 窗口也算错。

4. **没有落点 settle**：现在是一次 `scrollIntoView({behavior:'smooth'})` + 固定 150 ms 间隔的 20 次重试。折叠展开、`LazyMessageRow` 从 100 px 估算高度切到实测高度、图片/代码块迟到加载都会在滚动之后再改变高度，而没有任何逐帧校正。

5. **折叠内命中只覆盖了一半**：搜索跳转通过 `searchRevealRequest` → `revealedExecutionDisclosureKey` 能展开 Process Run，也能通过 `ToolGroupContainer.revealRequestId` 展开工具批；但会话内 `revealMessage` 不发 `searchRevealRequest`，且按 timestamp 匹配在多行同时间戳时不可靠，折叠展开后也没有二次落点校正。

6. **可复用的现成资产**：服务端已有 `GET /sessions/:id/outline`（`sessions.service.ts` `fetchOutline` / `buildOutlineItems`，`SessionOutlineItem = {timestamp, snippet}`），可以升级为 prompt 索引；turn 分页已有 `snapshotVersion` + opaque cursor，可以作为索引的 lineage/headVersion 与 seq 坐标系，避免再造一套。

7. **建议路线**：服务端建 prompt 索引（seq + preview + timestamp + anchor），请求带"目标前后各若干 Turn"的定向取窗并**合并保留**已加载窗口；前端用 `pendingJump` 状态机 + `settle` 控制器替代 `scrollIntoView` 重试链；折叠通过 disclosure key 在滚动前展开。

---

## 1. 现状与病灶

### 1.1 链路全貌

侧栏搜索命中的当前路径（`Sidebar.tsx` `onConversationResultClick` → `useChatSessionState.ts` 搜索 effect → `ChatMessagesPane` → `LazyMessageRow`）：

```mermaid
flowchart TD
  A["Sidebar search result<br/>SidebarContent.tsx:1362<br/>session.matches[0]"] --> B["Sidebar.tsx:369<br/>__searchTargetSnippet / Timestamp / AnchorId"]
  B --> C["useChatSessionState.ts:2121 arming effect<br/>searchScrollActiveRef = true"]
  C --> D{"allMessagesLoaded?"}
  D -->|"否"| E["fetchFromServer(pageMode=turns, seek)<br/>useChatSessionState.ts:2152"]
  E --> F["provider.routes.ts:1586<br/>seekTimestamp / seekSnippet / seekAnchorId"]
  F --> G["turn-history-pagination.service.ts<br/>paginateHistoryByTurn → findSeekIndex"]
  G --> H["slot.serverMessages 被整窗替换<br/>useSessionStore.ts:797"]
  D -->|"是"| I["直接在当前全量数据里找"]
  H --> J["findSearchTargetIndex<br/>searchTargetLocator.ts:56"]
  I --> J
  J --> K{"targetIndex >= 0?"}
  K -->|"否"| L["searchScrollActiveRef=false，静默放弃"]
  K -->|"是"| M["resolveSearchWindowSize<br/>setVisibleMessageCount"]
  M --> N["setSearchRevealRequest<br/>展开折叠用"]
  N --> O["setTimeout 150ms<br/>findRenderedMessageElement + scrollIntoView"]
  O --> P{"找到?"}
  P -->|"否"| Q["每 150ms 重试，共 20 次<br/>最后一次才 allowNearest"]
  P -->|"是"| R["scrollIntoView(smooth)<br/>+ search-highlight-flash"]
```

### 1.2 服务端 seek 窗口

`turn-history-pagination.service.ts`：

- `findSeekIndex(messages, seek)`：`transcriptAnchorId` 优先，其次 snippet（≥10 字，`normalizeSeekSnippet` 截 80 字），再次 timestamp 精确相等，最后最近时间。
- `seekIndex = !decoded && seek ? ... : null`（第 237 行）：**只有首包且没有 cursor 时才认 seek**。续页时 seek 被静默忽略——这是对的，但也意味着"带 seek 的定位"只能发生一次。
- 窗口：
  - 普通 Turn：`endExclusive = findTurnEndAfter(seekIndex)`，然后从 `endExclusive` 向前走整 Turn 直到字节预算。**目标 Turn 基本在窗口尾部**，窗口之前是若干整 Turn，窗口之后只有 `newerCursor` 指过去，内容没有预取。
  - 超大 Turn：`createOversizedSeekWindow` 以命中为中心，先向后（更晚的行）花预算、再向前，`findSeekWindowStart` 把 `tool_result` 与它的 `tool_use` 绑定在一起。这是当前唯一"以目标为中心"的路径。
- 返回：`pageInfo.nextCursor`（older）、`pageInfo.newerCursor`（newer）、`partial.{older,newer}`。

病灶：

| 问题 | 位置 | 后果 |
| --- | --- | --- |
| 窗口不按"目标前后 N 个 Turn"表达，只按字节预算 | `paginateHistoryByTurn` | 无法稳定保证目标周围有上下文；目标贴着窗口下沿，点开时目标在视口底部附近 |
| 非超大 Turn 不预取命中之后的 Turn | 同上 | 跳转后向下滚动必须先发一页，落点期间下方内容可能还是空的 |
| seek 只在无 cursor 时生效 | 第 237 行 | 无法"在已加载窗口基础上再定向补一段" |
| 返回体没有 `startSeq/endSeq/targetSeq` | `FetchHistoryResult` / `TurnHistoryPageInfo` | 客户端只能靠"再搜一遍"来知道目标在窗口里的位置 |

### 1.3 客户端 snippet → timestamp 回退

`searchTargetLocator.ts`：

- `findSearchTargetIndex` 只做两件事：
  1. snippet 命中：`normalizeSearchSnippet` 去首尾 ellipsis、`trim`、截 80 字、小写，然后对 `getSearchableText()`（`displayText`、`content`、字符串 `toolInput`、`toolResult.content`）做 `includes`；
  2. snippet 未命中（或短于 `MIN_SNIPPET_LENGTH=10`）才用 timestamp，而且返回**时间最近**的一条，不是精确匹配。
- `SearchTarget` 类型里明明有 `transcriptAnchorId?: string`，但 **`findSearchTargetIndex` 从头到尾没有读过它**。

这意味着：服务端可能已经按 anchor 精确 seek 到了目标 Turn，客户端却在同一批数据里用有损 snippet 重新猜一行，二者不一致时以客户端为准——"定位到相邻消息"的直接来源。

### 1.4 `visibleMessageCount` 扩窗与 DOM 重试

`useChatSessionState.ts`：

- `resolveSearchWindowSize(count, index, 20) = count - index + 20`：因为 `visibleMessages = chatMessages.slice(-visibleMessageCount)`（第 2286 行）是**尾部切片**，要显示索引 N 就必须把 N 之后的全部渲染出来。窗口只会 `Math.max` 变大，不会缩小。
- 目标定位用 `data-message-timestamp`。`LazyMessageRow` 的**外层占位 wrapper** 始终带这个属性（`LazyMessageRow.tsx:365`），所以未挂载的行也能被查到并滚到占位高度。
- 重试：`setTimeout(150ms)` 起步，`SEARCH_SCROLL_RETRIES=20`，`SEARCH_SCROLL_RETRY_DELAY_MS=150`，总计约 3.15 s；`findRenderedMessageElement(container, ts, allowNearest=retriesLeft===0)`。

病灶：

| 问题 | 位置 | 后果 |
| --- | --- | --- |
| 扩窗后一次性 commit 大量行 | `setVisibleMessageCount` | 每行都跑 markdown/工具渲染；20 次 ×150 ms 的预算本质是在等 commit，不稳定 |
| 只滚一次，`smooth` 动画结束前高度已变 | `scrollIntoView` | 图片/代码块/折叠展开会把目标推走，落点偏移 |
| 最后一次才允许 nearest | `findRenderedMessageElement` | 折叠组内第二个工具命中时，前 20 次都找精确 timestamp，最后一次落到**组行**；用户看到的是组，不是目标行 |
| `revealMessage` 不设 `searchRevealRequest` | `useChatSessionState.ts:2546` | 会话内定位（如 `BackgroundTasksStrip.onReveal`）即使目标在折叠组里，也只会滚到组行，不会展开 |

### 1.5 失败路径清单

| 症状 | 触发条件 | 关键符号 |
| --- | --- | --- |
| 完全没滚动 | snippet 未命中且 timestamp 非有限值 | `findSearchTargetIndex` 返回 `-1`；`searchScrollActiveRef=false` 静默退出 |
| 落到相邻消息 | snippet 跨行 / 被截断 / provider 原始文本与 normalized 文本不一致 | `buildSnippet` 的 `replace(/\n/g,' ')`；`MAX_SNIPPET_LENGTH=80`；`normalizeSearchSnippet` |
| 落到组行而非组内目标 | 命中是一组 tool 里的非首条 | `groupConsecutiveTools` 用首条 timestamp 标记组；`allowNearest` 只在最后一次 |
| 目标不在已加载窗口 | 跳转前窗口被新 seek 覆盖 / 目标页尚未拉到 | `fetchFromServer` 直接替换 `slot.serverMessages` |
| 跳转后立刻又跳回去 | 初始 settle / 贴底 follow 抢写 | `searchScrollActiveRef` 保护，但失效时机靠 `setTimeout`，不是状态机 |
| 跨会话误滚 | 会话切换后旧跳转仍持有定时器 | `transcriptScrollOwnership.test.tsx` 已 pin；但取消依赖 effect 清理 |
| 折叠内命中不展开 | 走 `revealMessage` 而非 `searchTarget` | `revealMessage` 不写 `searchRevealRequest` |

### 1.6 精确性的三个硬缺陷（必须单独修）

**A. 客户端忽略 anchor。** `findSeekIndex` 用 `transcriptAnchorId`，`findSearchTargetIndex` 不用。修复最小动作：客户端先按 `transcriptAnchorId` 找，找不到再走 snippet/timestamp，与服务端顺序一致。

**B. anchor 覆盖不完整。**
- Claude：normalized 只为 `role === 'user'` 写 `transcriptAnchorId`（`claude-sessions.provider.ts:1260` 附近），assistant 行没有。搜索命中 assistant 时，`messageUuid` 是 assistant entry 的 uuid，seek 的 anchor 永远匹配不上。
- Codex：normalized 的 `transcriptAnchorId` 是 `raw.turnId`（`codex-sessions.provider.ts:2337`），而搜索结果的 `messageUuid` 字段**根本没填**（`session-conversations-search.service.ts:1140` 附近只传 timestamp）。Codex 命中只能靠 snippet/timestamp。
- 其余 provider（dsh/omp/pi/workbuddy）anchor 形态各异，不能假设与搜索的 `messageUuid` 同源。

**C. snippet 有损且两侧不对称。**
- 搜索侧：150 字窗口、换行→空格、可能带 `...`；
- 客户端：剥 ellipsis、截 80 字；
- 服务端 seek：`normalizeSeekSnippet` 也截 80 字，但对 `toolResult` 用 `JSON.stringify`，客户端只用 `toolResult.content`。

这三处任何一处不一致，就会退回到"时间最近"的模糊匹配。**结论：snippet 只能作为辅助信号，主坐标必须是服务端给出的稳定身份（seq 或 anchor）。**

---

## 2. prompt 索引方案

### 2.1 服务端生成，客户端只消费

**结论：服务端生成。** 理由：

1. 客户端只有当前窗口；索引必须覆盖整个 transcript，才能让"侧栏打开旧命中"不依赖先把全文拉进浏览器。
2. 服务端在分页时已经解析过全量 normalized messages（`sessions.service.ts` `fetchHistory` + 解析缓存），生成索引是顺手的投影。
3. `seq` 只有在服务端投影上才稳定；客户端拿到的只是窗口切片，无法独立编号。
4. 现有 `fetchOutline` 已经在做同一件事（遍历 user 文本行、截 80 字），只需扩展。

**不要让客户端生成 prompt 索引。**

### 2.2 复用现有 outline

现状：

- `GET /sessions/:sessionId/outline` → `sessionsService.fetchOutline(sessionId)` → `buildOutlineItems(history.messages)` → `SessionOutlineItem[]`，元素是 `{ timestamp, snippet }`。
- `buildOutlineItems` 跳过非 `text/user`，跳过 `<task-notification>`，snippet 取首个非空行、截 `MAX_OUTLINE_SNIPPET_LENGTH=80`。

升级为 prompt 索引只需在元素上加坐标与身份：

```ts
// 建议的 SessionPromptIndexItem（扩展 SessionOutlineItem）
export type SessionPromptIndexItem = {
  /** 快照内 normalized message 的行序号，与 turn cursor 的 boundary 同一坐标系 */
  seq: number;
  timestamp: string;
  /** 首行、120 字以内，供大纲/跳转列表展示 */
  preview: string;
  /** provider 原生稳定身份，能拿到才给；这是 anchor 精确 seek 的首选 */
  anchorId?: string;
};
export type SessionPromptIndex = {
  /** 会话谱系，追加不变；重写/截断/分叉时整份失效 */
  lineage: string;
  /** 尾部版本，追加即变；用于判断索引是否需要补尾部 */
  headVersion: string;
  prompts: SessionPromptIndexItem[];
};
```

```ts
// 建议的服务端响应形状（路由：GET /sessions/:sessionId/prompt-index）
type PromptIndexResponse = {
  lineage: string;         // 会话谱系，追加不变
  headVersion: string;     // = createSnapshotVersion(snapshotMessages)，追加即变
  prompts: SessionPromptIndexItem[];
};
```

服务端实现要点：

- `lineage` 标识会话谱系（追加不变）；`headVersion` 复用 `turn-history-pagination.service.ts` 的 `createSnapshotVersion` 作为尾部版本（已排除 `id/sessionId/segmentId` 等易变字段）。
- `seq` 用 `prepareTranscriptMessages` 之前 reader 输出数组的行号；prepare 只过滤/改写并保留 seq，允许空洞。窗口函数需要前移到 prepare 之前或维护双映射。
- `preview` 复用 `buildOutlineItems` 的首行逻辑，长度从 80 提到 120（对齐 paseo `PROMPT_PREVIEW_MAX_LENGTH = 120`）。
- `anchorId`：能取到就带上（Claude user 的 `transcriptAnchorId`、Codex user 的 `turnId` 等），取不到省略。

### 2.3 与现有 turn cursor 的复用

CloudCLI 的 turn cursor 当前是：

```ts
// turn-history-pagination.service.ts
type TurnHistoryCursor = {
  version: 1;
  sessionId: string;
  snapshotTotal: number;
  snapshotVersion: string;
  direction: 'older' | 'newer';
  boundary: number;
};
```

`boundary` 就是快照内的行下标。因此 **prompt 索引的 `seq` 天然就是 seek cursor 的边界**，不需要新协议：

- 方案 A（推荐，改动小）：seek 请求新增 `seekSeq`，服务端把它当 `boundary` 用，`findSeekIndex` 直接返回 `boundary`；不需要 snippet/timestamp 猜。
- 方案 B：把 `seq` 编码成既有 cursor 形状的 base64（`direction` 字段对 seek 无意义，可新增 `direction: 'seek'`），客户端只透传。
- 方案 C：继续用 `seekAnchorId`，但要求索引行一定带 `anchorId`；受 §1.6-B 限制，覆盖不全，只能作 fallback。

索引与 cursor 的一致性：**服务端在返回 seek 窗口时，把 `lineage/headVersion` 和 `startSeq/endSeq/targetSeq` 一起放进 `pageInfo`**，客户端不重算。这样即使窗口被合并，客户端也知道目标在合并后的哪一段。

### 2.4 刷新与失效

- `lineage` 变化 → 整份索引失效，重新拉取；`headVersion` 变化只补尾部索引。
- 触发失效的信号：
  - 收到 `STALE_HISTORY_CURSOR`（provider 重写/截断）；
  - 会话 `complete` 帧之后 transcript 追加（`realtime` 结束时与 REST 对齐）——追加不改变旧行的 seq，`lineage` 不变、`headVersion` 变；建议保留旧索引并把 `headVersion` 标记为 dirty，下一次跳转前补尾部；
  - tab 重新激活且 slot `isStale`（复用现有 `STALE_THRESHOLD_MS = 30_000` 语义）。
- 隐藏 tab 不拉索引（保持现有"隐藏 tab 不发请求"不变量）。
- 可选持久化：单会话上千条、源文件 100 MB 级别时，冷启动每次 `fetchHistory(limit:null)` 解析全量成本高。建议阶段 4 先用内存缓存；若实测冷启动 > 1 s，再落一个按 `(sessionId, mtime, size)` 失效的索引文件。**这与后端游标化方案（阶段 1）是同一个"是否需要持久索引"的问题，应合并评估。**

---

## 3. 定向取窗

### 3.1 请求形状

推荐在现有 turn 分页上**增量扩展**，不新开一套：

```ts
// provider.routes.ts 的 /sessions/:id/messages 新增 query：
//   pageMode=turns
//   seekSeq=<number>          // 与 cursor.boundary 同坐标
//   seekBeforeTurns=<number>  // 目标 Turn 之前整 Turn 数，默认 2
//   seekAfterTurns=<number>   // 目标 Turn 之后整 Turn 数，默认 1
//   byteBudget=<number>       // 软预算，超大 Turn 仍允许超
//   mergeWindow=true          // 明确要求客户端合并保留旧窗口
```

`HistorySeekTarget` 扩展：

```ts
export type HistorySeekTarget = {
  /** 新增：快照内行序号，最高优先级 */
  seq?: number;
  transcriptAnchorId?: string;
  timestamp?: string;
  /** 保留：仅在没有 seq/anchor 时兜底 */
  snippet?: string;
  /** 新增：目标前后各取多少 Turn */
  beforeTurns?: number;
  afterTurns?: number;
};
```

为什么按 Turn 对齐而不是按"前后各 N 条消息"：

- Process Run 折叠以 Turn 为单位（ADR-0003），按 Turn 取窗能保证折叠组完整。
- 现有 `findTurnStartBefore` / `findTurnEndAfter` / `partial.older|newer` 已经是按 Turn 定义的，复用零成本。
- 目标可以落在 Turn 中间（比如第 5 个 tool），前后整 Turn 保证上下文语义完整。

### 3.2 窗口算法

服务端 `paginateHistoryByTurn` 建议改写 seek 分支：

1. `seekIndex`：`seek.seq` 优先 → `transcriptAnchorId` → `timestamp` 精确 → `snippet` → 最近 timestamp（顺序与客户端统一，见 §4 的"单一解析器"要求）。
2. `turnStart = findTurnStartBefore(seekIndex + 1)`，`turnEnd = findTurnEndAfter(seekIndex)`。
3. 先纳入目标 Turn；若目标 Turn 超预算，走现有 `createOversizedSeekWindow`（以命中为中心）。
4. 向前扩 `beforeTurns` 个整 Turn（不超预算就继续）；向后扩 `afterTurns` 个整 Turn（**这是新增的"向下预取"**）。
5. 返回 `pageInfo` 增加：

```ts
type TurnHistoryPageInfo = {
  mode: 'turns';
  snapshotVersion: string;
  lineage: string;               // 别名，便于前端统一
  startSeq: number;
  endSeq: number;                // exclusive
  targetSeq: number | null;      // seek 命中行
  nextCursor: string | null;     // 向前
  newerCursor: string | null;    // 向后
  partial: { older: boolean; newer: boolean };
};
```

### 3.3 与已加载窗口的合并语义

现状 `fetchFromServer` 是覆盖：

```ts
// useSessionStore.ts:797 附近
slot.serverMessages = carrySegmentIdentitiesIntoServerMessages(
  data.messages,
  slot.serverMessages,
  slot.realtimeMessages,
);
```

跳转后旧窗口消失。采用 paseo 的模型：

```ts
// SessionSlot 扩展
type TimelineLoadedRange = { startSeq: number; endSeq: number };
type SessionSlot = {
  // ...
  serverSeqs: number[];             // 与 serverMessages 平行，或直接给每行带上 rowSeq
  retainedRanges?: TimelineLoadedRange[];
  loadedRange?: TimelineLoadedRange; // 主连续段
};
```

`mergeSeekWindow(current, incoming)` 规则（参考 `session-stream-reducers.ts` `mergeTimelineCoverage` / `mergeTimelineWindow`）：

1. incoming 覆盖 `[startSeq, endSeq)`；与旧 `loadedRange` 重叠的行按稳定 key 去重（复用 `messagesRepresentSamePersistedRow`）。
2. 若 incoming 与主段相邻/重叠 → 合并成新的主段；否则把旧主段降级为 `retainedRanges`，incoming 成为新主段。
3. `retainedRanges` 只保留有界数量（建议 ≤ 4 段）与总字节上限，超出按 LRU 丢弃。
4. 排序始终按 `seq`/时间稳定，避免"重复行"。

这样：

- 跳转到一个远处命中时，之前的阅读位置仍在内存里，用户滚回去不需要重新请求；
- 向上滚动用主段/最近 retained 段的 older cursor，向下用 newer cursor；
- 与现有 `mergeOlderServerPage` 的区别：后者只处理"older 页与缓存尾部重叠"，不做"远离主段的新窗口"。

**注意与 realtime 覆盖层的关系**：`serverMessages` 与 `realtimeMessages` 仍然分离（不变量 1）。`retainedRanges` 只描述 `serverMessages` 的已加载段，不参与合并算法。`carrySegmentIdentitiesIntoServerMessages` / `pruneRealtimeSupersededByServer` 需要在"窗口被合并"时继续工作——这是最容易引入重复/丢行的地方，必须有对拍测试。

### 3.4 跳转后向上/向下继续滚动

- 向上：`handleScroll` 顶部 100 px 触发 `fetchMore`；`fetchMore` 用 `slot.turnPageInfo.nextCursor` 拉更早的整 Turn，`mergeOlderServerPage` 前置。
- 向下：现在只有 `isNearBottom()` 时 `loadNewerMessages`（`useChatSessionState.ts:2386/2411`）；它用 `fetchNewer` + `newerCursor` 追加，并 `visibleMessageCount += appendedCount`。
- 跳转后目标通常不在底部。建议：
  - 跳转窗口预取 `afterTurns` 个 Turn，目标是"命中所在 Turn 的下沿之上"而不是窗口下沿；
  - 向下滚动接近窗口下边界（`endSeq`）时触发 `loadNewerMessages`，而不是只依赖 `isNearBottom`；
  - 向下补页时保持滚动锚点（复用 `captureScrollRestoreState`），不要因为追加在下方而跳动。

---

## 4. 前端 pendingJump 状态机

现状是一组 ref + `setTimeout`：`searchScrollActiveRef`、`searchScrollTimerRef`、`searchRevealRequestIdRef`，没有显式状态，失败/取消靠副作用清理。建议改成一个显式控制器（可以是一个 hook 内的 reducer，不要求独立库）。

### 4.1 状态

```ts
type JumpPhase =
  | 'idle'
  | 'locating'    // 在 prompt index / 已加载数据里找目标
  | 'fetching'    // 定向取窗（目标不在已加载段）
  | 'fetchSettled'// 窗口已合并，等待目标进入已加载段
  | 'expanding'   // 目标在折叠组内，展开 disclosure
  | 'mounting'    // 等待目标行被渲染窗口与 LazyMessageRow 挂载
  | 'scrolling'   // 发出首次滚动
  | 'settling'    // 逐帧 settle
  | 'done'
  | 'failed'
  | 'cancelled';

type PendingJump = {
  requestId: number;      // 每次 jump 自增；所有异步回调必须校验它
  sessionId: string;
  targetSeq: number;
  targetAnchorId?: string;
  targetTimestamp?: string;
  phase: JumpPhase;
  fetchSettled: boolean;
  hasScrolled: boolean;
  attempts: number;
  startedAt: number;
};
```

paseo 的对应实现是 `use-chat-outline.ts` 的 `PendingPromptJump { requestId, seq, fetchSettled, hasScrolled }`：它没有把所有 phase 展开，但用 `requestId` + `fetchSettled` + `hasScrolled` 三个字段 + 一个 effect 完成了同一件事。CloudCLI 因为多了折叠展开，建议显式到 `expanding`。

### 4.2 事件与转移

| 事件 | 转移 | 动作 |
| --- | --- | --- |
| `JUMP(seq/anchor)` | idle → locating | 自增 `requestId`，清空旧 jump；`searchScrollActiveRef=true`；prevent default follow |
| 目标在已加载段 | locating → expanding/scrolling | 直接定位，不必 fetch |
| 目标不在已加载段且索引可用 | locating → fetching | `fetchFromServer(seekSeq, beforeTurns, afterTurns, mergeWindow)` |
| `FETCH_OK` | fetching → fetchSettled | 合并窗口；校验 `requestId`、`sessionId`、`lineage` |
| `FETCH_ERR(STALE)` | fetching → locating | 刷新索引一次，重试一次；第二次失败 → failed |
| 目标进入已加载段 | fetchSettled → expanding | 用 `seq` 找目标 message key |
| 目标 `memberDisclosureKeys.has(key)` | expanding → mounting | 写入 `executionDisclosure`（`user_open`）并设置 `revealRequestId` |
| 目标行外层 wrapper 可查 | mounting → scrolling | `findRenderedMessageElement` 精确匹配（不 nearest） |
| `SCROLL_ISSUED` | scrolling → settling | 启动 settle 控制器 |
| `SETTLE_DONE` | settling → done | 移除 `searchScrollActiveRef`、高亮 |
| `USER_INTENT` | 任意 → cancelled | wheel/touchstart/keydown；释放 claim，不再写 `scrollTop` |
| `SESSION_CHANGED` | 任意 → cancelled | 会话切换；丢弃定时器/帧回调；禁止高亮 |
| 超时（建议 fetch 15 s、mount 3 s、settle 1.5 s） | 任意 → failed | 记录可观测事件；不静默落 nearest |

关键不变式：

- **所有异步回调校验 `requestId` 与 `sessionId`**：`fetchFromServer` 的 `canRequest` 已有 `isActive && activeSessionId === sessionId`，jump 层再加 `requestId` 校验，防"旧请求晚到覆盖新跳转"。
- **`searchScrollActiveRef` 继续作为滚动 ownership 的独占 claim**，但现在由状态机在 done/cancelled 时统一释放，而不是散落的 `setTimeout`。
- 目标已加载但尚未挂载时，只做 `revealLoadedMessage` 类动作（扩窗 / 设置 reveal request），不要提前 `scrollIntoView`——paseo 的 `mountedHistoryMessageIds` + `revealLoadedMessage` 就是这个语义。

### 4.3 失败重试与取消

- **重试**：
  - fetch `STALE_HISTORY_CURSOR`：刷新索引 → 重新 seek，最多 1 次。
  - 目标未挂载：`requestAnimationFrame` 重试（paseo 是 effect 驱动，不是固定 150 ms），最多约 10 帧；仍失败则 failed 并上报，不再 nearest。
  - 折叠展开后目标仍未出现：等待 `executionDisclosure` 提交一帧后再查；超时 failed。
- **取消**：
  - 用户输入：`wheel`、`touchstart`、以及 `ArrowUp/Down/End/Home/PageUp/PageDown/Space`（paseo `SCROLL_AFFECTING_KEYS`）。**iOS 上 `touchstart` 必须算用户介入**，因为手指拥有视口（不变量 10）。
  - 会话切换：`selectedSession.id` 变化或 `activeSessionIdRef` 不匹配。
  - 显式取消：用户点别处、再次点击另一条搜索结果（新 `requestId` 覆盖旧）。
  - 取消后必须：清定时器、取消 rAF、移除高亮、释放 `searchScrollActiveRef`、不写 `scrollTop`。
- **取消的验收**：现有 `transcriptScrollOwnership.test.tsx` 的跨会话用例已经断言"零 `scrollIntoView`、零 `.search-highlight-flash`"，新实现必须保持。

---

## 5. 落点 settle

### 5.1 为什么需要

`scrollIntoView({block:'center', behavior:'smooth'})` 只写一次。以下变化都发生在它之后：

- `LazyMessageRow` 先用 `ESTIMATED_ROW_HEIGHT_PX=100` 占位，内容挂载后换成实测高度（`LazyMessageRow.tsx`）；
- markdown 里的图片/嵌入内容迟到加载；
- 代码块、diff、表格的字体与折行在布局后变化；
- 折叠组展开/收起（本方案会在滚动前展开，但展开本身是异步 commit）；
- 流式回答仍可能在跳转期间追加内容。

paseo 用 `prompt-jump-settle.ts` 的逐帧控制器解决：不是"滚一次"，而是"持续校正到稳定"。

### 5.2 控制器设计（CloudCLI 版）

```ts
// src/modules/chat/utils/jumpSettle.ts（建议新增，纯函数/控制器，便于单测）
export const JUMP_TOP_INSET_PX = 8;
const POSITION_TOLERANCE_PX = 1;
const REQUIRED_STABLE_FRAMES = 2;
const FRAME_BUDGET = 24;

export interface JumpSettleViewport {
  findTargetTop(targetKey: string): number | null;
  getContainerTop(): number;
  getScrollMetrics(): { clientHeight: number; scrollHeight: number; scrollTop: number };
  setScrollTop(scrollTop: number): void;
  subscribeToUserIntent(listener: () => void): () => void;
}
```

实现要点（直接对齐 `prompt-jump-settle.ts`）：

1. 每帧计算 `delta = targetTop - containerTop - JUMP_TOP_INSET_PX`。
2. `|delta| <= 1` 计一个稳定帧；连续 2 帧稳定 → done。
3. 否则写 `scrollTop += delta`，写后重新测量；若已到 `maxScrollTop` 且仍有正向 delta（目标在下方但到底了），结束。
4. 帧预算 24 帧（约 400 ms @60fps）。
5. `subscribeToUserIntent` 收到 wheel/touchstart/keydown → `cancel()`。
6. `cancel()` 清理 rAF 与监听，幂等。

CloudCLI 的 viewport 适配：

- `findTargetTop`：`container.querySelector('[data-message-timestamp="..."]')` 的 `getBoundingClientRect().top`；更好是给目标行加一个稳定 key 的 `data-message-key`，避免 timestamp 重复。paseo 用 `[data-message-id]`。
- `getContainerTop`：`.chat-messages-pane` 的 rect top。
- `setScrollTop`：同时写 `programmaticScrollTopRef`（现有所有权检测依赖它，见 `05-scrolling.md`），否则 settle 的写入会被 `handleScroll` 误判为读者上滑。

### 5.3 与图片/代码块/折叠展开的关系

- **展开先于滚动**：进入 `settling` 前必须完成折叠展开（`executionDisclosure` 已提交、目标行已挂载），否则 settle 校正的是一个还不存在或高度会突变的目标。
- **迟到高度变化**：settle 的 24 帧窗口能吸收大多数图片加载。若 settle 结束后仍有高度变化：
  - 对目标行加一个低成本的 `ResizeObserver`，在其高度变化且用户未介入时，最多再校正 2 次；或
  - 接受一次轻微偏移，但绝不静默 `nearest`。
  - 不建议无限 settle：用户开始滚动后必须停止。
- **代码块**：`content-visibility: auto` 的行在滚入视口后才布局，第一次测量可能是估算高度。settle 的连续稳定帧判定正好覆盖这个"布局后变高"的过程。
- **流式追加**：如果跳转发生在流式期间，追加会改变 `scrollHeight`；settle 只校正目标的相对位置，不追随底部（`searchScrollActiveRef` 期间 follow 已 stand down）。跳转完成后仍应保持"用户在上方不跟随"。

### 5.4 iOS / WKWebView

- `touchstart` 即取消；不要在手指未抬起时写 `scrollTop`（不变量 10）。
- 橡皮筋期间（`touchActiveRef.current` 或 `scrollTop < 0`）不要启动 settle，等回弹结束。
- `behavior: 'smooth'` 在 WKWebView 上的时长与插值不可控，**settle 控制器应使用直接写 `scrollTop` 的方式**，不要依赖 `scrollIntoView` 的平滑动画；可以先 `scrollIntoView({block:'center'})`（无 smooth）快速置位，再 settle 精修。
- 隐藏 tab 零尺寸 rect：settle 必须在 `isActive` 时运行；`getBoundingClientRect().height === 0` 时跳过而不是判定"已稳定"。

---

### 5.5 首轮落地（2026-12-02）

完整 settle 控制器尚未实现，本轮先修掉三个已复现的跳转失败原因：

1. **非 chat tab 下点击像无操作**：跳转 effect 只在下方的 chat 面板可见时执行，而快速设置抽屉在终端/文件 tab 同样可打开。`QuickSettingsPanelView.handleJumpToMessage` 现在先 `setActiveTab('chat')`，再投递 `__searchTargetTimestamp`。
2. **手机端面板挡住落点**：移动抽屉宽 320px（视口 390px），落点行在抽屉后面。跳转后移动端 `close()`；桌面 overlay 最宽为视口一半，居中行仍可见，因此保留以便连续浏览大纲。
3. **平滑滚动途中触发上翻破坏落点**：`scrollIntoView({behavior:'smooth'})` 的动画会经过 `scrollTop < 100`，`handleScroll` 误判为读者要上翻而调用 `loadOlderMessages`；前插页的锚点恢复会重写滚动位置，落点被挤到边缘甚至移出视口。现在命中目标后 `searchScrollActiveRef` 不立即清除，而是保持 `SEARCH_SCROLL_SETTLE_MS=900ms`（期间收到新的跳转则重新计时），`handleScroll` 在 ref 为真时直接返回，不触发翻页与「加载全部」提示；会话切换/整体重置会清掉这个计时器。

4. **跳转后回到底部**：跳转窗口只覆盖命中附近，命中之后的记录在 `newerCursor` 后面。旧实现里「回到底部」按钮只把 `scrollTop` 写到当前窗口底部，看起来像跳到了会话中段。现在按钮先取消跳转的重试/结算计时器，窗口仍有 `newerCursor` 时用一次无 seek 的 `pageMode=turns` 请求换成新尾部窗口，再滚到底交给 follow 循环；请求期间切会话或上滑则放弃落底。

真机验证（390×844，会话 c4dd）：连续跳转两个大纲项，`scrollTop` 采样从 0 单调增长到 3258（旧行为是 1656→1337→359→99 的震荡），落点行 top 352 对可视区中心 379；桌面从终端 tab 跳转自动切到聊天并高亮目标。尾部按钮在 c4dd 上验证：跳到 12-01 13:13 段的大纲项、上滑露出按钮后点击，只发一次 `pageMode=turns` 请求，窗口首行从 13:13 段换成 00:42 段、末行是点击时刻的实时行。剩余缺口（逐帧 settle、迟到高度变化、`data-message-key` 稳定键）仍按 §5.2 执行。

---

## 6. 与折叠机制配合

### 6.1 数据结构

`src/modules/chat/utils/executionProcess.ts`：

- `deriveExecutionProcessProjection(messages, getMessageKey, { isProcessing })` 返回 `{ groups: Map<disclosureKey, ExecutionProcessGroup>, memberDisclosureKeys: Map<messageKey, disclosureKey> }`。
- `ExecutionProcessGroup.disclosureKey`（如 `process:turn:<turnKey>`）、`disclosureAliases`、`memberKeys`、`defaultCollapsed: true`。
- `memberDisclosureKeys` 是"某个消息属于哪个 Process Run"的索引，正是跳转需要的。

### 6.2 定位与展开流程

目标消息（按 seq/anchor 找到的 `ChatMessage`）→ `getMessageKey(message)` → `memberDisclosureKeys.get(key)`：

1. 若命中某个 `disclosureKey`：
   - `ChatMessagesPane` 的 `revealedExecutionDisclosureKey` 已经支持"搜索目标所在的组强制展开"（`ChatMessagesPane.tsx:492`，`isExecutionProcessCollapsed` 第 514 行返回 false）；
   - 若目标是组内某个 tool 批里的非首条，还需要 `ToolGroupContainer.revealRequestId !== undefined` 强制 `isExpanded`（`ToolGroupContainer.tsx:139`）；
   - 两者都必须由 `searchRevealRequest` 驱动（目前只在 `searchTarget` 跳转里设置，`searchRevealRequestIdRef`）。
2. `expanding` 阶段写入后，等待一帧让 `executionDisclosure` 与 `ToolGroupContainer` 提交。
3. `mounting` 阶段确认目标行的 `data-message-timestamp`/`data-message-key` 外层 wrapper 存在，并且内容已挂载（`LazyMessageRow` 不是占位）。
4. `settling` 阶段对**组内目标行**做校正，而不是对组 wrapper。

### 6.3 必须修的两个缺口

**缺口 1：按 timestamp 匹配会歧义。** `revealedMessageKey`（`ChatMessagesPane.tsx:459`）在 `visibleMessages` 里按 `String(message.timestamp) === String(searchRevealRequest.timestamp)` 找。同 Turn 内多条消息可能共享 timestamp；若命中不是首条同时间戳行，会展开错误的组或找不到。建议 `TranscriptRevealRequest` 从 `{sessionId, timestamp, requestId}` 扩展为 `{sessionId, messageKey | seq, requestId}`，用稳定 key 而不是 timestamp。

**缺口 2：会话内 `revealMessage` 不走 reveal request。** `useChatSessionState.ts:2546` 只扩 `visibleMessageCount` + 按 timestamp 滚。会话内定位到折叠组内（`BackgroundTasksStrip.onReveal`）不会展开。建议让 `revealMessage` 也走同一个 pendingJump 控制器（只是不 fetch），即"所有定位都经过一条路径"。

### 6.4 折叠状态的存放

- 执行过程折叠：`executionDisclosureReducer` 状态在 `ChatMessagesPane` 内（`executionDisclosureRegistry`），`reset_session` 会在 `sessionId` 变化时清掉该 session 的条目（`ChatMessagesPane.tsx:140-145, 350-356`）。
- 推理折叠：`reasoningDisclosureRegistry.ts` 也是 reducer 状态，`sync` 按 key 维护。
- 结论：**跳转不能假设折叠状态跨 unmount/会话切换保留**。`pendingJump` 自己负责"本次跳转要展开的 key"，展开动作是幂等的 `user_open`；即使用户之前 `user_closed`，搜索/定位也必须展开（不变量 11："搜索时展开目标"）。是否把"被搜索打开"记为临时状态（用户下次手动收起）需要产品确认，但实现上建议：reveal 时写 `user_open`，并在跳转结束后保留，避免下一帧又被 `isExecutionProcessCollapsed` 折叠回去。

---

## 7. 分阶段实现与验收用例

### 7.1 阶段拆分

| 阶段 | 内容 | 依赖 | 可回滚点 |
| --- | --- | --- | --- |
| 4a 坐标与索引 | 服务端 `prompt-index`（复用 `fetchOutline` + `lineage/headVersion/seq/anchor`）；seek 统一走 `pageMode=cursor` 并支持 `seekSeq`；`pageInfo` 加 `lineage/headVersion/startSeq/endSeq/targetSeq` | 阶段 1 的光标化可并行，但 `seq` 需先在后端统一 | 新端点独立，旧 `seekSnippet/Timestamp` 保留作回退 |
| 4b 定向取窗与合并 | `seekBeforeTurns/seekAfterTurns/mergeWindow`；前端 slot `retainedRanges`；`mergeSeekWindow` | 4a | `mergeWindow=false` 时退回覆盖式，行为等同旧实现 |
| 4c pendingJump + settle | 显式状态机替代 `setTimeout` 链；`jumpSettle` 控制器；折叠展开走同一路径 | 4a/4b（也可先对已加载目标生效） | 特性开关切回 `scrollIntoView` 重试链 |
| 4d 折叠与 reveal 统一 | `TranscriptRevealRequest` 改稳定 key；`revealMessage` 接入状态机；fold 展开幂等 | 4c | 保留旧 timestamp 字段兼容 |

> 用户已确认后端协议可改、执行过程折叠保留、iOS/Chrome 同等重要；跨会话深链不纳入。以上不触碰 `src/`/`server/` 代码，仅方案。

### 7.2 验收用例

**A. 定位准确率**

| 用例 | 构造 | 断言 |
| --- | --- | --- |
| A1 每条 prompt 都能命中 | 60 Turn fixture，对 prompt index 每个 seq 依次 jump | 每次 settle 后目标行 top 与容器 top 的差 ∈ `[inset-1, inset+1]` px |
| A2 长距离命中 | 目标在第 3 Turn，窗口默认只含最后 2 Turn | seek 窗口包含目标；目标前后各有 `beforeTurns/afterTurns` 内容 |
| A3 超大 Turn 内命中 | 单 Turn > byteBudget，目标在第 20 个 tool | `createOversizedSeekWindow` 命中，`tool_use/tool_result` 成对 |
| A4 同 timestamp 多行 | 5 条消息共享 timestamp | 按 seq/key 命中，不落到相邻行 |
| A5 跨行 snippet | snippet 在原文中跨换行 | 不再依赖 snippet；seq/anchor 命中（回归 §1.6-C） |
| A6 assistant 命中 | 搜索命中 assistant | anchor 缺失时按 seq 命中（回归 §1.6-B） |
| A7 Codex 命中 | Codex session 搜索 | 无 `messageUuid` 时仍按 seq 命中 |

**B. 窗口与滚动**

| 用例 | 构造 | 断言 |
| --- | --- | --- |
| B1 跳转后上滚 | jump 到中间 Turn，再向上滚 | 旧窗口仍在 `retainedRanges`；无重复行；无跳动（锚点恢复） |
| B2 跳转后下滚 | 目标 Turn 之后未预取 | 接近下边界触发 `fetchNewer`；追加不移动读者 |
| B3 跨会话取消 | jump A 后立刻切到 B | 零 `scrollIntoView`、零高亮（沿用 `transcriptScrollOwnership.test.tsx`） |
| B4 stale 重试 | jump 期间 append 触发 `STALE_HISTORY_CURSOR` | 刷新索引一次并重试；不重复行 |
| B5 取消 | settle 期间 wheel/touchstart | 下一帧停止写 `scrollTop`；不恢复写入 |

**C. 折叠内命中**

| 用例 | 构造 | 断言 |
| --- | --- | --- |
| C1 Process Run 内 | 目标是折叠 run 里的 assistant prose | 组 `disclosureKey` 展开；目标行可见并居中 |
| C2 工具批内非首条 | 5 个 tool 的组，目标是第 3 个 | `ToolGroupContainer` 展开；滚到第 3 个内部行，不是组 wrapper |
| C3 超长折叠组 | 展开后高度 > 视口 | settle 在预算内收敛；不把目标顶出视口 |
| C4 用户已手动收起 | 先 `user_closed` 目标组再搜索命中 | 命中仍展开（不变量 11） |
| C5 会话内 reveal | `BackgroundTasksStrip.onReveal` 定位折叠组内 | 与搜索走同一路径，组展开 |

**D. 端与性能**

| 用例 | 构造 | 断言 |
| --- | --- | --- |
| D1 iOS WKWebView | Playwright WebKit，触摸手势 | 手指未抬起时零 `scrollTop` 写入；回弹结束后 settle |
| D2 移动端跳转 | 3000 条消息 | jump 到首屏外目标，总耗时（fetch + mount + settle）有上限；无长任务 |
| D3 大文件 | 100 MB fixture | 索引拉取与 seek 不触发全量进浏览器内存；`WKWebView` 不崩 |
| D4 隐藏 tab | 在后台 tab 触发 jump | 不发请求；激活后补一次 |

### 7.3 可观测

建议在 jump 生命周期打点（不要求新库）：`jump.requested`、`jump.fetched`、`jump.mounted`、`jump.settled`（含帧数）、`jump.cancelled{reason}`、`jump.failed{phase}`。验收时用这些事件计算"定位准确率 = settled 且 |delta|≤1px / requested"，以及各阶段 P50/P95。现有 `scrollDiagnostics`（`src/shared/debug/scrollDiagnostics.ts`）可作为落点调试的补充。

---

## 8. 需要用户拍板的决策点

1. **prompt 索引的主坐标**：
   - 方案 S（推荐）：服务端快照内 `seq` 为主，`anchorId` 为辅，`timestamp/preview` 只做展示与兜底。优点：覆盖所有 provider、与 turn cursor 同坐标；代价：provider 重写时依赖 `lineage` 失效重取。
   - 方案 A：provider 原生 anchor 为主（Claude uuid / Codex turnId 等）。优点：跨重写更稳；代价：assistant 行、Codex 搜索命中、多个 provider 都覆盖不全，必须回退到 seq。
   - **已确认：方案 S（seq 为主 + stale 重取）。**

2. **定向取窗是否引入 `retainedRanges` 合并**：
   - 方案 M：跳转合并保留已加载窗口，窗口覆盖多段，滚回旧位置无需重新请求。
   - 方案 R（推荐先做）：跳转仍替换窗口（实现简单），只保证目标准确；滚回旧位置需要重新拉取。
   - **已确认：先做 R（P6），多段合并后置；门槛是"跳转往返必须保留原窗口且不重拉"。**

---

## 9. 最大风险

1. **多定位器并存**：只要客户端仍用 snippet/timestamp 二次定位，服务端算得再准也会被覆盖。必须让客户端以服务端返回的 `targetSeq/lineage` 为准，并把 anchor 纳入客户端解析顺序。
2. **合并窗口与 realtime 覆盖层冲突**：`serverMessages` 从"单一连续窗口"变成"多段"，`carrySegmentIdentitiesIntoServerMessages`、`pruneRealtimeSupersededByServer`、`findLatestPageOverlapLength`、`mergeOlderServerPage` 都假设连续性。任何一处假设不成立都可能重新引入重复/丢行——这是阶段 4 最容易回归的地方。
3. **折叠与 settle 的时序**：展开是异步 commit，settle 必须在其后启动；否则校正的是旧高度，表现为"跳转后先到组标题再被顶到目标"。
4. **iOS 平滑滚动不可控**：`scrollIntoView({behavior:'smooth'})` 在 WKWebView 的时长/插值不由我们控制，settle 必须直接写 `scrollTop`，并在触摸时立即让权。
5. **索引冷启动成本**：当前 `fetchOutline` 走 `fetchHistory(limit:null)` 全量解析；100 MB 源文件下若未命中解析缓存，拉索引本身就是一次冷启动。是否持久化索引应与后端阶段 1 的结论合并决定，否则阶段 4 可能"跳得准但打开慢"。
</content>

---

## 审阅批注

### WorkBuddy

> [!IMPORTANT] **§8 推荐的「方案 M（合并保留旧窗口）」与总方案 D3 的拍板结果相反。**
> 本文 §3.3（`:294-333`）把 `retainedRanges` 当成 4b 的必需项，§8 决策 2（`:594`）推荐 M（跳转合并保留已加载窗口）。但总方案 D3（`00-总方案.md:208`）已定为「先单窗口（替换式），多段后置到 P6 之后」，§P6 6b 也写「**先替换窗口（R）**，多段合并（M）后置」。两份文档的推荐值不一致，按本文实现会提前引入多段窗口，正好撞上总方案列为「阶段 4 最大回归源」的风险。建议把 §8 的推荐改为 R，M 标注为 P6 之后的评估项。

> [!IMPORTANT] **seek 挂 `pageMode=turns` 与后端线的 `pageMode=cursor` 冲突。**
> §3.1（`:237-245`）推荐「在现有 turn 分页上增量扩展」：`pageMode=turns + seekSeq/seekBeforeTurns/seekAfterTurns/mergeWindow`。而 01 §3.1（`01-backend-cursor.md:219`）把 `seek*` 收进 `pageMode=cursor`，且只能与 `direction=tail` 组合。两条分线各写一套会产出两套端点与两套服务端测试。建议明确本轮 seek 走 cursor（与主链路同坐标），turns 的 seek 仅作回退，本文 §3.1/§7.1 相应改写。

> [!NOTE] **`epoch = createSnapshotVersion` 在追加时会变，与 02 的整窗 rebase 规则冲突。**
> §2.2（`:191`）说 `epoch` 直接复用 `createSnapshotVersion`，§2.4（`:225`）又正确指出「追加不改变旧行 seq，但 epoch 会变，标记 dirty 即可」。问题在消费端：02 §2.1（`02-frontend-store.md:127`）规定「epoch 变化 → 丢弃全部范围整体 rebase」。两边必须统一为一个「追加不变的谱系 epoch + 追加即变的 headVersion」，否则索引「标记 dirty」和 store「整体 rebase」会同时对同一次追加做出反应。

> [!NOTE] **§3.4 仍在描述 turns 时代的取数路径。** 该节（`:337-338`）写「`fetchMore` 用 `slot.turnPageInfo.nextCursor` 拉更早的整 Turn，`mergeOlderServerPage` 前置」。主链路切到 cursor 后（02 §2.4），这些符号会消失或被降为兼容层。建议同步改为 `fetchPage({direction:'older'})`，并说明「向下接近窗口下边界触发 `newer`」在 cursor 下的判据。

> [!TIP] **`targetSeq → 目标行` 的映射没有落在客户端数据结构上。** §3.2 让服务端返回 `targetSeq`，§4.1 的 `PendingJump.targetSeq` 也依赖它；但客户端 store 若只保存区间（02 的 `ranges`），没有每行 seq，就没有办法从 `targetSeq` 找到具体 message，只能退化为「按窗口内偏移猜」。建议和 02 一起把 `(startSeq, rows[])` 或每行 `seq` 定下来，本文 §3.2 再写映射规则。

> [!NOTE] **文件末尾残留一行 `</content>`（第 606 行），是生成过程漏出的标签。** 不影响内容，但会被 Markdown 渲染或后续 diff 工具当成正文。建议由牵头方在合并时删掉；本节未改动正文，只在此标注。

### Codex

> [!CAUTION] **§7.2 的 A6/A7 要求 assistant/Codex 搜索命中可落点，但 prompt 索引只包含 user prompt，搜索响应也没有 `seq`。**
> `ConversationMatch` 只有 `timestamp/messageUuid`（`src/shared/types.ts:2475`）；Codex 匹配甚至不填 `messageUuid`（`server/modules/providers/services/session-conversations-search.service.ts:1139-1145`），Claude assistant 行也没有 `transcriptAnchorId`。客户端拿不到 `targetSeq`，服务端也无法用 prompt 索引定位 assistant 行，A6/A7 实际不可达。建议二选一：① 搜索响应为每条 match 增加服务端归一化 `seq`；② 索引扩展为可定位的全部消息（不只 user prompt）。并把 `seq` 加入 `ConversationMatch` 契约与阶段 4a 验收。

> [!WARNING] **§2.2 复用 `fetchOutline`，而它当前走 `fetchHistory(limit:null)`；首次冷启动拉索引本身就是一次全量解析/传输。**
> 具体在 `server/modules/providers/services/sessions.service.ts:1110-1112`。§7 又要求“跳转期间不请求全量”，但 §2.4 只描述了内存缓存，没有定义索引缓存的失效、并发合并和与 `sessionHistoryCache` 的共用。建议在 4a 明确：prompt index 由服务端缓存、按 `epoch`/`stat` 失效、与 history 解析共享同一份 normalized 数组；否则“跳转不请求全量”只约束了 seek，不约束索引。

> [!TIP] **§5.2 的 `findTargetTop` 仍按 `[data-message-timestamp]` 查找，但 §6.3 已承认同 timestamp 多行有歧义。**
> 建议 4c 直接要求目标行暴露稳定 `data-message-key`（由 `getIntrinsicMessageKey` 或 per-row seq 派生），settle 只接受 key 查找，不再接受 timestamp 兜底；否则修好了 seek 又会在 DOM 层落错行。
