# CloudCLI 会话加载重构 — 验收与风险分析

- 状态：只读分析完成，待团队评审（v0.1）
- 日期：2026-12-01
- 角色：验收与风险分析（只读，不改 `src/` / `server/`）
- 输入：
  - [对齐纪要与方案输入](../CloudCLI会话加载重构-对齐与方案输入.md)（下称“对齐文档”）
  - [消息存储与懒加载](../../architecture/04-message-store-and-lazy-loading.md)（04）
  - [滚动](../../architecture/05-scrolling.md)（05）
  - [工具视图与折叠](../../architecture/06-tool-view.md)（06）
  - [ADR-0002](../../adr/0002-fold-intermediate-prose-into-local-process-stages.md)、[ADR-0003](../../adr/0003-merge-turn-process-into-one-run.md)
  - 现有 vitest/RTL 测试与 `tests/transcript-layout` Playwright 载具
  - paseo 参考实现与 e2e（`/tmp/paseo-src/paseo-main/packages/app/`）

---

## 0. 结论先行

1. **现有测试在“滚动所有权”和“懒行几何”上很深，但覆盖形状是“jsdom 脚本几何 + 少量真实浏览器首屏”**。`transcriptScrollOwnership.test.tsx`（2722 行）已经覆盖了绝大多数所有权边界，`lazyMessageRow.test.tsx` 覆盖了占位/测量/隐藏 tab；但真实浏览器只验证了首屏稳定、顶部 chrome 和思考折叠，**没有一条测试驱动过 `useChatSessionState` 的向上分页或“打开长会话落底”**。
2. **7 类症状目前没有一条能在现有 CI 里端到端自动判定**。jsdom 可以判定“写入序列/补偿量”，不能判定“视觉跳动”；Playwright 载具（`tests/transcript-layout`）具备逐帧几何采样和滚动 API 拦截，但 fixture 没有“上滑”“分页”“挂载真实 hook”三种能力（对齐既有研究 §9.2 H1–H6），且采样锚点用的是“最后一行 + timestamp”，不是稳定行 key。
3. **12 条不变量中，4 条存在缺口或语义冲突**：
   - 不变量 4（唯一滚动容器、组件不读写 `scrollTop`）**没有任何自动化保护**，只能靠代码审查和 grep。
   - 不变量 3（每个 run 恰好一个 `complete`、`error` 不是终态）只有间接测试，没有一条直接断言“error 之后仍等待 complete”。
   - 不变量 11（Process Run 折叠状态在本会话内保留）与现有测试 `chatMessageIdentity.test.tsx` › *“restores the default folded process state after switching away and back”* 的字面行为存在口径差：现有测试断言“切走再回来是默认折叠”，需要把“本会话内”定义为“同一会话内跨分页/卸载保留，跨会话切换仍重置”。
   - 不变量 12（导出拿到完整数组）与现状不一致：当前导出不再自动 `limit: null` 拉全量，而是“已加载即导出 + `isExcerpt` 标注”；`content-visibility` 覆盖写在 `src/modules/chat/export/buildTranscriptHtml.tsx:456`，**没有任何测试断言它**。
4. **最大风险是 iOS WKWebView 与后端游标化**。前者无法被 Playwright WebKit 替代；后者会改动所有 provider 的读取路径。两者都必须双轨 + 灰度 + 真机/对拍。
5. **会与重构冲突的测试集中且可控**：`transcriptScrollOwnership`、`sessionMessagePagination`、`turnSessionStorePagination`、`lazyMessageRow`、`chatMessageIdentity`、`sessions.service`、`provider.routes`。处理原则统一为“保留行为断言，改写绑定实现细节的 fixture/断言名”。
6. **需要用户拍板 2 个决策点**：Load all 的 DOM 语义；导出是否必须自动拉全量。详见 §7。

> 说明：任务提到的 `loadMoreProjectSessions.test.ts` 不存在；`loadMoreProjectSessions` 在 `src/modules/project-workspace/hooks/useProjectsState.ts:1830`，属于**项目会话列表分页**，不是 transcript 分页，本文件不纳入。

---

## 1. 症状 → 可复现用例矩阵

### 1.1 自动化层级定义

| 层级 | 载体 | 能判定什么 | 不能声称什么 |
| --- | --- | --- | --- |
| L1 | vitest 纯函数 / store | 分页合并、去重、游标、状态机 reducer、窗口计算 | 任何视觉位置、DOM 几何、真实时序 |
| L2 | React Testing Library + jsdom | 写入序列、补偿量、重试链、组件挂载/卸载、折叠状态 | 真实 layout、真实 `IntersectionObserver`、CSS `content-visibility`、WebKit 量化 |
| L3 | Playwright Chromium / WebKit | 逐帧 `scrollTop/scrollHeight/clientHeight/anchorTop`、真实 IO/ResizeObserver/CSS、滚动 API 来源 | iOS `UIScrollView` 的橡皮筋、惯性、键盘动画、内存崩溃 |
| L4 | iOS WKWebView 真机 | 上述 iOS 专有行为、峰值内存、崩溃、60/120Hz | 不适合高频 CI；只能作为发布门槛 |

### 1.2 矩阵总表

| # | 症状 | 现有代码路径 | 现有测试覆盖（文件 › 断言） | 需要新增的行为用例 | 层级 |
| --- | --- | --- | --- | --- | --- |
| 1a | 向上翻页**跳动** | `useChatSessionState.ts:1389 loadOlderMessages` → `captureScrollRestoreState` → `armScrollRestore` → `useLayoutEffect`（约 1714）锚点/高度差补偿；`LazyMessageRow.tsx` 挂载/卸载再锚定写入 | `transcriptScrollOwnership.test.tsx` › “keeps the pinned row in place when ‘load earlier’ widens the window”；“re-pins the pinned row when lazy rows settle to real heights after the restore”；`lazyMessageRow.test.tsx` › “puts a lazily re-anchored row back where it sat and registers the write” | 连续 3 页 prepend 的逐帧锚点残差；prepend 期间折叠投影翻转；估算高度→实测高度的二次漂移 | L2 写入序列；L3 视觉；L4 阈值校准 |
| 1b | 向上翻页**重复** | `sessionMessagePagination.ts` `mergeOlderServerPage` / `mergeLatestServerPage`；Turn 模式 `turnPageInfo` 游标；`ChatMessagesPane` 的 `messageKeyMap` | `sessionMessagePagination.test.ts` › “older-page reconciliation removes overlap caused by tail growth”；“a disjoint fetched window is never concatenated onto cached history”；`turnSessionStorePagination.test.tsx` › 5 条游标用例 | 渲染层 key 序列唯一且连续；同一 cursor 重复请求幂等；分页页与 realtime 行重叠 | L1 合并；L2 DOM；L3 滚动穿越 |
| 1c | 向上翻页**丢失** | `visibleMessageCount` 尾部切片（`useChatSessionState.ts:2286`）；`loadOlderMessages` 的 `setVisibleMessageCount(prev + max(prependedCount, 20))`（1456）；store 有但窗口外的行 | `sessionMessagePagination.test.ts` › “pagination preserves partial and fully-loaded oldest-page boundaries”；`useChatMessages.test.ts` › “preserves existing UI objects when an older message is prepended” | 每页 prepend 后“store 行数 / 渲染行数 / 可见窗口顶”三者一致；宽窗口不吞掉中间页 | L2；L3 |
| 2 | 打开长会话**停在半路** | 初始 settle rAF 循环（`useChatSessionState.ts:1858`，3 稳定帧/60 帧）；`INITIAL_MOUNTED_TAIL_ROWS = 30`（`ChatMessagesPane.tsx:57`）；`complete` 后 `requestLatestMessages` | `transcriptScrollOwnership.test.tsx` › “lets the user cancel the initial settle loop”；“waits for cross-frame geometry stability after the main thread misses the deadline”；`sessionTranscriptCompleteness.test.tsx` 两条只断言方向标志 | 首屏 20 行 + 懒行逐步测量后最终贴底；80 回合会话打开 N 秒内 `distanceFromBottom ≤ 72`；冷启动/热启动分别计时 | L2；L3；L4 |
| 3 | **贴底跟随失效**（不跟随/被拽回） | `followTranscriptLayout`（890）、`useLayoutEffect`（2298）、`handleScroll` 所有权（1515–1597）、wheel/touch 意图（2374–2449）、`useBottomEdgeResizeCompensation.ts` | `transcriptScrollOwnership.test.tsx` › “still sticks to the bottom when the user has not scrolled away”；“keeps following when the answer grows after the follow write”；“stands down while the reader pulls…”；`bottomEdgeResizeCompensation.test.ts` 10 条；`scrollToBottomAffordance.test.tsx` 8 条 | 同一流式行 30 次重写 + 用户未滚走 = 每帧至多一次写；流式中 wheel 上滑后零程序写；回底恢复跟随；键盘弹出/收起 | L2；L3；L4 |
| 4 | **iOS 回弹后连翻多页** | 顶部触发区 `< 100`、`topLoadLockRef` 解锁 `> 20` 且排除 `landingOnRestore`（1637–1655）；`waitForScrollableEdge`；`LazyMessageRow` 越界保护；`touchActiveRef` | `transcriptScrollOwnership.test.tsx` › “holds a page that lands mid-spring until the edge comes back”；“pays a repeated page-sized drift once and then stands down”；iOS 橡皮筋块 7 条；`lazyMessageRow.test.tsx` › “leaves the offset to the browser while the pane is still past its end” | 同一手势内连续 scroll 事件只发一次 `fetchMore`；连续 4 次顶部手势每次一页；真实 WKWebView 的弹簧/量化 | L2；L3(WebKit 近似)；L4 必须 |
| 5 | **跳转不准** | 侧栏 seek → `findSearchTargetIndex` + `resolveSearchWindowSize` + `findRenderedMessageElement`（20 次重试 ×150ms）；`revealMessage`（2546，10 帧）；服务端 `turn-history-pagination.service.ts` `findSeekIndex`/`createOversizedSeekWindow` | `searchTargetLocator.test.ts` 15 条（“snippet that matches nothing reports a miss”“timestamp is only a fallback…”）；`revealMessageRetries.test.tsx` 2 条；`transcriptScrollOwnership.test.tsx` › “requests a bounded Turn seek…”“does not follow the user into the next session”；`provider.routes.test.ts` 3 条 seek/oversized | 落点在视口中心 ±1 行高；重复 timestamp/同前缀片段；图片/懒行 settle 后不漂移；无 prompt 索引时的降级 | L1；L2；L3；L4 |
| 6 | **Load all 卡顿** | `loadAllMessages`（2465）`limit: null` + `visibleMessageCount = Infinity`；`LazyMessageRow` 仍只挂载视口带；服务端 `session-history-cache.service.ts` 全量解析缓存；`sessions.service.fetchHistory` 切片 | `transcriptScrollOwnership.test.tsx` › “restores within the ‘load all’ commit and never moves the viewport afterwards”；`session-history-cache.service.test.ts` 6 条；**无性能/内存/DOM 数断言** | 5000 行点击→完成耗时、长任务、挂载内容行数；100 MB 冷解析；iOS 峰值内存与崩溃 | L3 基准；L4 |
| 7 | **首屏慢** | `fetchFromServer(pageMode:'turns')` 默认 `byteBudget = 256 KB`（`provider.routes.ts:1601`）；服务端 `stat + 全量解析`；前端无 transcript 持久缓存 | `turnSessionStorePagination.test.tsx` › “the session store continues Turn history with the server cursor” 只断言请求参数；无耗时断言 | 冷启动首屏 TTI、热启动二次打开、各 provider 矩阵、100 MB 源文件 | L3 基准；L4 |

### 1.3 关键缺口展开

#### 1.3.1 现有测试能证明“补偿算得对”，不能证明“用户没看见跳”

`transcriptScrollOwnership.test.tsx` 的 `createContainer()` 用 `Object.defineProperty` 伪造 `scrollHeight/clientHeight/scrollTop`，`createGeometryAwareRow()` 用脚本化的 `getBoundingClientRect()` 响应 `scrollTop`。它能断言“写入了 50 / 2020 / 4700 / 5200”这类精确值，但：

- 不能发现“写入发生在 paint 之后”造成的一帧抖动。现有测试用受控 rAF 队列，写入顺序正确不等于绘制顺序正确。
- 不能覆盖真实 `IntersectionObserver` 的批量回调和 `content-visibility` 的布局跳过。
- 不能覆盖 WebKit 对 `scrollTop` 的量化（现有测试用 `quantizeScrollTop` 只模拟了一处）。

因此症状 1a/2/4 的“通过”必须同时有 L2 的“写入序列”证据和 L3 的“逐帧锚点残差”证据，二者不能互相替代。

#### 1.3.2 向上分页的“重复/丢失”没有渲染层断言

`sessionMessagePagination.test.ts` 的 17 条用例全部在纯数组层；`turnSessionStorePagination.test.tsx` 断言的是 `getMessages()` 的 id 顺序，不是 DOM。也就是说：

- 当前**没有任何测试**断言“prepend 之后，`ChatMessagesPane` 渲染出的 `[data-message-timestamp]` 序列严格递增且无重复”。
- 当前**没有任何测试**断言“窗口扩张后，`visibleMessages` 的顶部与上一页尾部连续”。

这直接对应症状 1b/1c，是必须新增的 L2 用例。

#### 1.3.3 “打开长会话停在半路”缺少端到端用例

现有两条测试只验证 settle 循环会取消/会等几何稳定，没有一条断言：

- 加载完成后 `scrollHeight - scrollTop - clientHeight ≤ 2`；
- 懒行从估算高度变成实测高度后仍贴底；
- 刷新页面（无客户端缓存）后再次打开仍贴底。

`sessionTranscriptCompleteness.test.tsx` 的两条只验证 `hasNewerMessages/hasMoreMessages` 方向，不能替代。

#### 1.3.4 iOS 连翻多页：jsdom 覆盖很细，但没有真机门槛

`transcriptScrollOwnership.test.tsx` 已用 `pinScrollTop/releaseScrollTop/coastTo` 模拟弹簧，覆盖了“页面在弹簧中落地不提交”“弹簧结束后补 50px”。这是很好的行为契约，但：

- Playwright WebKit 的滚动由桌面 WebKit 承担，不是 `UIScrollView`，不能替代真机。
- `container.writes` 断言的是“调用了写”，不能证明 iOS 平台是否接受了写入。

症状 4 的最终通过必须是 L4。

#### 1.3.5 Load all / 首屏：没有预算，只有正确性

现有测试只证明“load all 后视口不动”和“缓存命中后不重复解析”，没有：

- 时间预算（点击→最后一个 store 行可读、点击→可交互）；
- 内存预算（JS heap、WKWebView footprint）；
- DOM 预算（渲染行数、挂载内容行数）；
- 首屏预算（打开→底部可见）。

这三类指标必须进入验收，否则“卡顿/慢”无法判定是否修好。

---

## 2. 不变量回归矩阵（对齐文档 §6，12 条）

判定分三类：

- **A 必须原样保留**：行为断言不可改，只能换实现。
- **B 可随实现重写**：允许改测试的驱动方式/断言名，但必须保留等价行为断言。
- **C 当前无测试保护**：风险点，必须在重构前补测。

| # | 不变量 | 现有测试保护 | 判定 | 风险说明 |
| --- | --- | --- | --- | --- |
| 1 | `serverMessages` 与 `realtimeMessages` 两条路径分离，合并才渲染，不可 eager merge | `sessionMessageReconciliation.test.ts`（10 条，如 “a shifted window still retires the replacement echo”）；`streamedReplyEcho.test.tsx`（4 条）；`sessionStoreTruncate.test.tsx`（8 条）；`useChatMessages.test.ts`（12 条） | **A**（合并/去重/裁剪语义）；实现可换 | 现有测试都通过公开 API 断言合并结果，**没有一条直接断言两个数组仍独立**。若重构合并为单数组，测试可能仍绿但破坏 §6.1。需补一条结构性断言或代码审查门槛。 |
| 2 | 持久 transcript 是事实源；实时行只是覆盖层，run 结束后与 REST 对齐并裁剪 | `streamedReplyEcho.test.tsx` “keeps one reply when the full assistant message follows the finalized stream”；`sessionStoreTruncate.test.tsx`；`sessions.service.test.ts` › “history pages are sliced from the cached full transcript and see appended rows” | **A** | 覆盖较好；注意服务端缓存“无显式失效、靠 stat”是设计，重构不得引入需要手动失效的缓存。 |
| 3 | 每个 run 恰好一个 `complete`；`error` 不是终态 | 间接：`backgroundWorkAfterComplete.test.tsx`（12 条）；`backgroundTasksStrip.test.tsx`；`activityIndicatorBackground.test.tsx`。**无直接断言** | **A + 补测** | `useChatRealtimeHandlers.ts:538` 的 `case 'complete'` 与 `:601` 的 “error 是信息行不是终态”注释是唯一事实来源。需新增：连续两个 `complete` 只 teardown 一次；`error` 后不结束 processing、仍等 `complete`。 |
| 4 | 唯一滚动容器；组件层不读写 `scrollTop` | **无完整测试**。`transcriptScrollOwnership.test.tsx` 驱动的是 hook，不是组件；`tests/transcript-layout` 只采样，不断言唯一性 | **C** | 最高风险的“结构性不变量”。需补：静态 grep/ESLint 限制 `transcript/` 下出现 `scrollTop =`/`scrollIntoView`；Playwright 断言 `.chat-messages-pane` 是唯一可滚容器，`MessageComponent` 子树不产生 `scroll` 事件冒泡。 |
| 5 | 用户意图优先：滚走后任何自动跟随/恢复都不能动视口；回底恢复跟随 | `transcriptScrollOwnership.test.tsx` › “does not yank the view back down when the user scrolls up inside the delay”；“stands down while the reader pulls…”;“does not hand the viewport back to a coast…；`scrollToBottomAffordance.test.tsx` | **A/B** | 行为断言必须保留；测试可迁到新滚动状态机的等价用例。注意现有测试依赖 `isUserScrolledUpRef` 的同步写语义，重构若改成异步 reducer 必须保留“延迟写入前重新读取意图”。 |
| 6 | prepend 不移动读者：用锚点行恢复，不用纯 `scrollHeight` 差兜底（兜底仅锚点丢失时降级） | `transcriptScrollOwnership.test.tsx` › “keeps the pinned row in place when ‘load earlier’ widens the window”；“re-pins the pinned row when lazy rows settle…”；“holds a page that lands mid-spring until the edge comes back”；`lazyMessageRow.test.tsx` 再锚定用例 | **A/B** | 现有断言使用精确写入值（`[4700]`、`[20, 2020]`），属于实现形状。可改写为“锚点残差 ≤ 8px / 插入高度被完整补偿”，但**不得删除**锚点优先、高度差仅兜底这两条。 |
| 7 | 行 unmount 不改几何：先测量再卸载；占位高度 = 实测高度；隐藏 tab 零尺寸 rect 不触发卸载 | `lazyMessageRow.test.tsx` › “unmounts to a placeholder of the measured height and remounts when near again”；“ignores the zero-rect non-intersections a hidden tab reports”；“reuses the measured height…；`lazyRowWarmPass.test.tsx` 4 条 | **A** | 覆盖扎实。虚拟化若引入，必须把这些断言迁移到新行容器；`content-visibility` 的真实行为仍需 L3。 |
| 8 | 搜索跳转不跟随到另一个会话；跨会话必须取消重试 | `transcriptScrollOwnership.test.tsx` › “does not follow the user into the next session”（断言 `scrollIntoView` 调用数为 0、`.search-highlight-flash` 数量为 0）；`revealMessageRetries.test.tsx` | **A** | 必须保留“零滚动 + 零高亮”这两个可观测断言；实现可从定时器改成 AbortController/请求序号。 |
| 9 | 隐藏 tab 不发请求；激活时最多补一次 | `messageHistoryRefreshCoordinator.test.ts` 7 条（“hidden refresh signals make no requests and flush once on activation”等）；`transcriptScrollOwnership.test.tsx` › “cancels a queued follow frame when the Chat tab becomes inactive” | **A** | 若重构替换 coordinator，必须保留 API 或逐条移植断言；这是最容易“重构后悄悄多发一次请求”的地方。 |
| 10 | iOS 橡皮筋期间手指拥有视口，自动跟随不得写入 | `transcriptScrollOwnership.test.tsx` › “touching the transcript during the iOS rubber band” 块 7 条；`lazyMessageRow.test.tsx` › “leaves the offset to the browser while the pane is still past its end”；“leaves the offset to a pane that moved under the row”；`bottomEdgeResizeCompensation.test.ts` | **A**（行为）/ **B**（实现） | 现有测试绑定 `programmaticScrollTopRef` / `touchActiveRef` 等内部 ref。允许重写实现，但必须保留“手指按下期间零程序写”“抬起后恢复跟随”两条行为。 |
| 11 | Process Run 折叠：正文直显、普通过程折叠为一个 run、关注态可见、搜索/导出展开、折叠状态本会话保留 | `chatMessageIdentity.test.tsx`（含 “retains an opened tool batch after its outer process run closes and reopens”；“keeps the process folded across streaming completion…”；“restores the default folded process state after switching away and back”）；`executionProcess.test.ts` 13 条；`executionProcessSummary.test.tsx` 12 条；`reasoningDisclosure.test.tsx` 11 条；`transcriptExport.test.tsx` | **A/B** | **口径冲突**：现有测试明确断言“切走再回来恢复默认折叠”，与“本会话内保留”的字面读法不一致。建议把不变量解释为“同一会话内跨分页/懒卸载/流式重写保留；跨会话切换重置”，并新增“prepend 后已展开的 run 仍展开”用例。若产品要求跨会话保留，必须改写该测试并接受状态上移到 store。 |
| 12 | 导出拿到完整数组，不依赖 DOM；`content-visibility` 在导出中覆盖为可见 | `transcriptExport.test.tsx`（如 “carries every message unmodified”；“opens the collapsible bodies…”；“says when the file holds only the picked rows”）；`buildTranscriptHtml.tsx:456` 有覆盖声明 | **A + 补测 / 语义待定** | 三个问题：(a) **没有测试断言 `content-visibility: visible !important`**；(b) 当前导出并不自动拉全量：`ChatInterface.tsx:976` 用 `wholeTranscriptLoaded = !hasMoreMessages && !hasNewerMessages` 决定是否提供 `totalMessages`，未加载时导出的是“已加载 + excerpt”；(c) 04 文档中“导出 → `loadFullTranscript`”的描述在当前 `src/modules/chat/utils/chatExport.ts` 已不存在，属文档漂移。需用户确认导出语义。 |

### 2.1 无测试保护的风险点（优先级从高到低）

1. **不变量 4（唯一滚动容器）**：没有任何自动化。建议加 ESLint 自定义规则或 CI grep，并在 Playwright 中断言单一滚动容器。
2. **不变量 3（error 非终态）**：无直接断言，重构实时事件分发时容易回归。
3. **不变量 11 的“本会话内保留”**：现有测试只覆盖“组件内 state 在流式重写中保持”，未覆盖“prepend/虚拟化卸载后保持”。
4. **不变量 12 的 `content-visibility` 覆盖与“完整数组”**：语义与实现都已和文档不完全一致。
5. **不变量 1 的结构分离**：合并结果测试充分，但“两个数组仍独立”无断言。

---

## 3. 测试策略

### 3.1 jsdom 下布局缺失的应对（L2）

现有测试已经形成一套可复用的“脚本几何”范式，重构应继续沿用并集中化，避免每个新用例重造：

| 能力 | 现有实现 | 适用场景 |
| --- | --- | --- |
| 伪造滚动容器 | `transcriptScrollOwnership.test.tsx` 的 `createContainer(scrollHeight, clientHeight)`：`Object.defineProperty` 定义 `scrollHeight/clientHeight/scrollTop`，记录每次写入 | 跟随、恢复、顶部锁、弹簧 |
| 脚本化锚点行 | `createGeometryAwareRow(container, baselineOffset, pageInsertion)`：`getBoundingClientRect()` 随 `scrollTop` 与插入高度变化 | prepend restore、settle loop |
| 平台化 offset | `pinScrollTop/releaseScrollTop/coastTo` + `quantizeScrollTop` | iOS 弹簧、量化、惯性 |
| 受控 rAF | `vi.stubGlobal('requestAnimationFrame')` + `runAnimationFrame()` + `drainSettleLoop()` | follow frame、settle loop、reveal 重试 |
| 命中测试 | `stubElementFromPoint()` | 原生尾巴按钮落点 |
| IntersectionObserver | `lazyMessageRow.test.tsx` 的 `StubIntersectionObserver` + `fireIntersection()` | 懒行挂载/卸载、隐藏 tab 零尺寸 |
| 实测高度 | `stubMeasuredHeight(element, height)` | 占位高度、挂载补偿 |

使用规则：

1. **先测纯函数，再测 hook**。新的分页/滚动状态机应把“是否该请求下一页、是否该写、写到哪”做成纯 reducer（L1），jsdom 只验证接线与顺序。这样即使尺寸模型变化，大部分用例不用改。
2. **L2 只断言“写入序列”与“由脚本几何推导出的残差”，不声称视觉通过**。现有 `[4700]`、`[20, 2020]` 这类断言应逐步改为“锚点残差 0 ± 1px”“插入高度被完整补偿”，减少与实现绑定。
3. **不要用伪造 `scrollHeight` 写入次数代替视觉验收**（与《动态对话流布局稳定性场景与验证方案》§12.2 一致）。
4. **凡是要覆盖懒行真实卸载的用例，必须显式 stub `IntersectionObserver`**；否则 `useLazyRowObserver` 返回 `null`，`LazyMessageRow` 永久挂载，测试会结构性漏掉缺陷。
5. **新增一个测试夹具模块**（仅测试目录）：统一提供 `createScrollHarness()`、`runFrames(n)`、`stubLazyObserver()`、`measureAnchor()`，降低新用例与内部 ref 的耦合。

### 3.2 Playwright 场景（L3）

现有载具与缺口：

- 已有：`tests/transcript-layout/transcript-layout.spec.ts` 拦截 `scrollTop/scrollLeft` setter 与 `scrollTo/scrollBy/scrollIntoView`，逐帧采样 `scrollTop/scrollHeight/clientHeight/bottomGap/anchorTop`；Chromium + WebKit 双 project；`test:transcript`、`test:transcript:ci`（×5）、`test:transcript:release`（×20）。
- 缺口（沿用《长会话上滑阅读锚点漂移修复方案》§9.2 H1–H6）：
  - fixture 没有 `scroll-up`；
  - fixture 不挂 `useChatSessionState`，`loadOlderMessages`/`pendingScrollRestoreRef`/`captureScrollRestoreState` 完全未被浏览器覆盖；
  - `seed-stable` 只有 48 条，未超过首屏 100 条窗口，构造不出未测量占位；
  - 采样锚点是“最后一行 + timestamp”，不是稳定行 key；
  - 未覆盖 iOS 真机。

建议扩展（按优先级）：

1. **fixture 增加动作**：`seed(count)`、`scroll-up(px | rowKey)`、`prepend-page(n)`、`load-all(n)`、`stream-delta(text, count)`、`toggle-process-run`、`set-keyboard-inset(px)`。
2. **行身份**：在 wrapper 上增加 `data-transcript-row-key`（与 `ChatMessagesPane` 的 `messageKeyMap` 同源；工具组取组首行 key）。采样开始时按 key 定位一次，随后持有元素引用 + 语义指纹逐帧校验，**不得每帧按 timestamp 重新查询**。
3. **写入采样升级**：每次程序写记录 `{ element, source, before, after, frame }`，来源覆盖 follow / restore / settle / compensation / search / load-all；用户手势标为 `USER_INPUT`。这样才能把“用户滚动”和“补偿”分开。
4. **新增 spec**（每条都跑 chromium + webkit）：
   - `prepend-stability.spec.ts`：连续 3 页 prepend，逐帧锚点残差 ≤ 8px；同帧 `scrollTop` 写入 ≤ 1；`topLoadLock` 节奏正确。
   - `open-at-bottom.spec.ts`：80 回合会话打开后 `distanceFromBottom ≤ 72`，10 帧后仍成立；刷新后冷启动重复一次。
   - `follow-detached.spec.ts`：流式增长期间用户 wheel 上滑后零程序写；回底后恢复跟随；隐藏/恢复 tab 后位置正确。
   - `pagination-one-page.spec.ts`：一次顶部手势只发一页；连续 4 次手势各一页；空高度页不会锁死 pager。
   - `jump-landing.spec.ts`：侧栏/大纲跳转后目标行在视口中心 ±1 行高；懒行 settle 后不漂移；跨会话取消。
   - `load-all-budget.spec.ts`：5000 行点击→完成耗时、长任务、挂载内容行数。
5. **对照**：每个 project 至少跑一次 `overflow-anchor: none`，证明正确性不依赖浏览器原生锚定。

### 3.3 iOS WKWebView 真机验证清单（L4）

> 可照着执行的逐步版本见 [08-ios-device-verification.md](./08-ios-device-verification.md)（含操作步骤、判据、记录表与失败上报方式）。本节保留门槛与依据。

发布门槛，每条都要在 App 壳（Capacitor + WKWebView）里执行，并记录：

**环境记录**

- iPhone 型号、iOS 版本、App 版本、是否独立 Safari。
- 当前前端 JS/CSS hash（排除旧 WebView 缓存）。
- 60Hz / 120Hz、低电量模式、减少动态效果、动态字体。
- 是否精确贴底、是否有惯性、键盘是否显示、是否刚切后台回来。

**场景清单（与 7 类症状一一对应）**

1. 80 回合以上会话，向上连续滑动跨 3 页：逐帧锚点漂移 ≤ 8px，无重复/丢行。
2. 冷启动打开同一长会话：落在底部，`distanceFromBottom ≤ 72`，无“先上后下”。
3. 流式回答中：不滚走时持续跟随；滚走后不被拽回；回底恢复跟随。
4. 顶部下拉回弹后松开：一次手势最多一页，不连翻。
5. 侧栏搜索命中 / 会话内定位：目标落在视口中心附近，高亮正确，跨会话不串。
6. Load all（含 100 MB 级真实 transcript）：无崩溃、无长时间白屏、峰值内存可接受。
7. 冷启动首屏：记录“点击会话→底部可见”的耗时；与热启动对比。

**采集与判据**

- 开启 Settings → Diagnostics，导出 `ScrollDiagnosticsReport`（`version: 9`），重点字段：
  `jumpWhileTouching`、`writtenWhileTouching`、`loadMoreWhileTouching`、`nativeScrollJumps`、`visualJumps`、`largestVisualJumpPx`、`writeFrameJumps`、`longTasks`、`maxLongTaskMs`、`rowMounts/rowUnmounts`、`prependPages`。
- 60fps 屏幕录制；必要时逐帧检查。
- 阈值先在真机基线校准后回写：跟随场景 `positiveBottomGapSpike ≤ 24px`；detached 阅读 `anchorDrift ≤ 8px`；同一交互内同容器同帧 `scrollTop` 写入 ≤ 1。
- **Playwright WebKit 不作为 iOS 证据**，只能作为“非 Chromium 引擎”对照。

---

## 4. 分阶段验收（阶段号对应总方案 P0–P7）

| 阶段 | 内容 | 通过标准 | 回滚判据 |
| --- | --- | --- | --- |
| **0 基线与可观测** | 真实长会话记录症状/耗时/内存；7 类症状写成用例 | 7 类症状均有可复现 fixture；基线数据齐：源文件字节、消息行数、首屏耗时、打开落底耗时、load all 耗时、峰值内存、DOM 行数、每次交互 `scrollTop` 写入次数；L2 新用例与 L3 spec 骨架就位 | 无法复现或无法量化 → 停止后续阶段，先补取证；不得以“目测正常”进入阶段 1 |
| **1 后端统一游标 + 窗口读取 + 大文件冷启动** | `lineage/prefixHash/seq`/可比较位置、`hasOlder/hasNewer/startCursor/endCursor`、stale 信号、持久索引评估 | 新旧接口对同一会话返回一致内容（逐行对拍）；追加只影响尾部；重写/截断返回明确 stale；100 MB 冷解析在预算内；各 provider 均有 turn-page 对拍；`session-history-cache.service.test.ts` 与 `opencode-history-pages.test.ts` 全绿 | 任一 provider 对拍不一致，或 `STALE_HISTORY_CURSOR` 率异常 → 关闭新接口开关，保留 rows 路径；按 provider 灰度 |
| **2 前端 store 游标化** | 主链路切游标；rows 的 overlap/bridge 降为兼容层 | 分页结果与旧实现一致；重复/丢失用例通过；`sessionMessagePagination.test.ts` 17 条行为被等价保留（可改名）；load all/导出兼容路径仍可用 | 出现重复/丢行或 `getMessages()` 顺序异常 → store 特性开关回旧实现；保留双写对拍日志 |
| **3 加载状态机 + 自动扩窗 + underfilled + 顶部分页** | 顶部触发状态机、96px/underfilled、自动扩窗 | 向上翻页逐帧锚点残差 ≤ 8px；正常分页一次手势一页（underfilled 补齐最多 3 页）；prepend 后已展开折叠状态保留；隐藏 tab 零请求；iOS 真机不连翻 | CI 中 prepend 残差 > 8px（×5 重复仍失败）或真机出现连翻 → 关新滚动控制器，回 **10 个直写点 + 4 个 smooth 调用点**；保留诊断开关 |
| **4 跳转** | prompt 索引 + 定向取窗 + 落点 settle | 搜索/侧栏/会话内定位全部准确；目标在视口中心 ±1 行高；跨会话取消；不请求全量；重复 timestamp/折叠工具组可落点 | 落点准确率低于基线，或跨会话串跳 → 关 seek 开关；降级为“全量加载 + 定位”（带会话行数上限与提示） |
| **5 虚拟化（可选）** | 窗口化挂载、稳定 key、折叠状态外置 | DOM 挂载行数受控；Ctrl+F/跨消息复制/锚点/导出不回退；折叠状态跨卸载保留；搜索仍可定位 | 任一 DOM 依赖回归 → 独立开关默认关；不得阻塞阶段 3/4 发布 |
| **6 客户端缓存（可选）** | IndexedDB 最近 N 页 + 游标，LRU/字节上限 | 刷新后打开长会话显著变快；会话文件变化时正确失效；iOS 配额内不异常 | 缓存陈旧或配额异常 → 关闭缓存，回退纯网络；不得影响正确性 |

---

## 5. 风险清单（按影响 × 概率排序）

| 排序 | 风险 | 影响 | 概率 | 缓解 | 监控指标 |
| --- | --- | --- | --- | --- | --- |
| 1 | iOS WKWebView 真实行为无法被 CI 覆盖 | 高（核心用户端） | 高 | 真机发布门槛；Playwright 只作对照；诊断上报；滚动控制器可回滚 | `jumpWhileTouching`、`writtenWhileTouching`、`nativeScrollJumps`、`largestVisualJumpPx`、`loadMoreWhileTouching` |
| 2 | 后端游标化改动所有 provider 读取路径 | 高（所有会话打开/翻页） | 高 | 双轨接口 + 新旧对拍 + 按 provider 灰度 + 明确的 stale 语义 | 打开失败率、`STALE_HISTORY_CURSOR` 率、分页请求 p95、对拍差异数 |
| 3 | 测试改写成“实现通过但行为丢失” | 高（回归无保护） | 高 | 逐条把 §6 不变量映射到断言；改动测试必须评审“行为断言是否保留”；先补 §2 的 C 类缺口 | 行为断言清单完成度、被删除测试数、覆盖不变量数 |
| 4 | 虚拟化破坏 DOM 依赖（搜索/复制/锚点/导出/折叠） | 高 | 中 | 阶段 5 独立开关、默认关；先完成阶段 3 无虚拟化版本 | Ctrl+F 可达行数、复制选区、锚点恢复成功率、导出完整性、折叠状态保持率 |
| 5 | 折叠状态在窗口化/虚拟化下丢失 | 高（用户选择被重置） | 中 | 状态按 Turn/消息 key 存会话级 store，不进 DOM；新增跨 prepend/卸载用例 | 折叠状态恢复率、prepend 后展开态丢失数 |
| 6 | 100 MB 文件冷启动仍慢 | 高（首屏） | 中高 | 持久索引/增量解析；服务端缓存上限与淘汰；首屏先返回尾部页 | 首屏 p50/p95、冷解析耗时、`stat` 命中率 |
| 7 | Load all 在 iOS 触发内存崩溃 | 高 | 中 | “数据全量 + 渲染窗口化”；iOS 单独上限与提示；导出走独立入口 | JS heap、WKWebView footprint、DOM 行数、崩溃率 |
| 8 | 两套分页模型长期并存 | 中（维护成本/边界 bug） | 高 | 阶段 2 完成主链路切换；rows 只保留 load all/导出并标注弃用 | rows 模式调用量、桥接/overlap 补偿触发次数 |
| 9 | 跳转准确率回归 | 中 | 中 | prompt 索引 + 定向取窗 + settle；重复 timestamp 用例；跨会话取消 | 跳转落点偏移 px、未命中率、跨会话串跳数 |
| 10 | 隐藏 tab 多发请求 | 中 | 低 | 保留 coordinator 行为断言；重构时逐条移植 | 隐藏态请求数（目标 0）、激活补请求数（目标 ≤1） |
| 11 | 导出语义与文档不一致导致误判 | 中 | 中 | 用户拍板导出语义；补 `content-visibility` 断言与 excerpt 用例 | 导出是否含全量、excerpt 标记正确率 |

### 5.1 建议纳入验收仪表的关键指标

| 指标 | 定义 | 目标/告警 |
| --- | --- | --- |
| 首次打开耗时 | 选中会话 → 最后一页可交互 / `distanceFromBottom ≤ 72` | p95 不超过基线 ×1.2；冷启动单独统计 |
| 翻页触发次数 | 一次用户手势/一次到顶访问触发的 `fetchMore` 次数 | 目标 1；>1 告警 |
| `scrollTop` 写入次数 | 每次交互、每帧、每容器 | 同帧同容器 ≤1；异常来源单独记 |
| 锚点残差 | `ΔanchorTop + U`（U 为实际生效用户增量，带符号） | ≤8px |
| 跟随底部空隙尖峰 | `max(0, bottomGap - baseline)` | ≤24px |
| 峰值内存 | JS heap + WKWebView footprint（load all 后） | 真机基线 ×1.5 告警 |
| DOM 行数 | 渲染 wrapper 数 / 实际挂载内容行数 | 挂载受控；不得随总数线性增长 |
| 长任务 | `longTasks` / `maxLongTaskMs` | 首屏与 load all 均设上限 |
| stale 游标率 | `STALE_HISTORY_CURSOR` / 分页请求 | 异常升高即回滚阶段 1 |
| 隐藏 tab 请求数 | 不可见期间发起的 history 请求 | 必须为 0 |

---

## 6. 会与重构冲突的现有测试及处理建议

| 测试文件 | 绑定了什么 | 冲突点 | 建议 |
| --- | --- | --- | --- |
| `src/modules/chat/tests/transcriptScrollOwnership.test.tsx`（2722 行） | `pendingInitialScrollRef`/`topLoadLockRef`/`wasNearTopRef`/`programmaticScrollTopRef`、`followTranscriptLayout`、`handleScroll` 的返回形状；精确写入序列 `[4700]`、`[20, 2020]` | 新滚动状态机会替换 ref 组合与写入时机 | **保留全部行为断言**（用户意图优先、prepend 不移动、弹簧、跨会话）；按块拆分文件；把精确写入值改为“锚点残差/插入高度补偿”等价断言。不得整体删除。 |
| `src/modules/chat/tests/sessionMessagePagination.test.ts`（17 条） | rows 模式 overlap/bridge/shift 纯函数 | 阶段 2 主链路切游标后，这些 helper 可能删除或降为兼容层 | 保留到阶段 2 结束；删除 helper 前必须补等价的“无重复/无丢失/不拼接不相交页”游标用例；URL 断言随参数更新。 |
| `src/modules/chat/tests/turnSessionStorePagination.test.tsx`（5 条） | `fetchMore/fetchNewer` 的 cursor 参数、`turnPageInfo.nextCursor/newerCursor/partial` 形状 | 新游标契约（`lineage/seqRange` 或 `startCursor/endCursor`）会改形状 | 改写 fixture 与断言名，保留语义：older/newer 独立、stale 重启、中间窗口双向续页。 |
| `src/modules/chat/tests/sessionTranscriptCompleteness.test.tsx`（2 条） | `hasNewerMessages` 由 `turnPageInfo.newerCursor` 推导 | 游标字段改名/改形状 | 改写字段读取，保留“两个方向分别报告”“最新页两向皆无”的行为。 |
| `src/modules/chat/tests/sessionMessagePagination.test.ts` 前三条 URL 用例 | `pageMode/byteBudget/cursor/seek*` 查询串 | 新接口参数可能变化 | 随协议更新；同时保留“分页 URL 必须显式有界、不得隐式请求全量”的断言。 |
| `src/modules/chat/tests/lazyMessageRow.test.tsx`（14 条） | `programmaticScrollTopRef` prop、`lazyRows` 返回值、占位 `style.height`、写入序列 | 虚拟化会替换行容器/高度模型 | 保留六条核心行为（占位可寻址、测量后卸载、复用高度、估算、零 rect、无 IO 全挂载）与四条补偿行为（再锚定、越界保护、挂载前补偿、批处理一次）；实现可换。 |
| `src/modules/chat/tests/lazyRowWarmPass.test.tsx`（4 条） | `useLazyRowObserver` 的空闲测量 | 观察器重构会改 API | 保留“上方未测量行逐个测量”“手指按下不测”“关闭测量不测”的行为。 |
| `src/modules/chat/tests/bottomEdgeResizeCompensation.test.ts`（10 条） | 独立 hook 的 `scrollTop` 写入 | 若补偿并入新滚动控制器 | 保留行为后迁移到新控制器测试；重点保留“向上写也要登记来源”的断言。 |
| `src/modules/chat/tests/chatMessageIdentity.test.tsx` | 折叠状态在组件内、session 切换后重置 | 不变量 11 的口径：本会话内保留 vs 跨会话重置 | 保留“切走再回来默认折叠”（跨会话重置）；新增“同一会话 prepend/懒卸载后展开态保留”；若产品要求跨会话保留，改写该测试并把状态上移到 store。 |
| `src/modules/chat/tests/transcriptExport.test.tsx` | 导出输入即消息数组、`totalMessages/isExcerpt` 语义 | 若阶段 2/3 改变“完整数组”来源 | 保留“每条消息原样携带”“标注 excerpt”“展开折叠体”；补 `content-visibility` 覆盖断言；不要删除。 |
| `tests/transcript-layout/transcript-layout.spec.ts` | 采样“最后一行 + timestamp”、fixture 无 `useChatSessionState` | 现有研究已指出会产生假通过/假失败 | 迁移到 `data-transcript-row-key` 稳定锚点；fixture 增加上滑/分页/真实 hook；保留现有首屏、顶部 chrome、折叠场景。 |
| `server/modules/providers/tests/sessions.service.test.ts` › “history pages are sliced from the cached full transcript and see appended rows” | rows/tail-offset 契约 | 阶段 1 新增游标模式 | 保留作为 rows 兼容层测试；新增新旧接口对拍与游标追加/重写测试。 |
| `server/modules/providers/tests/provider.routes.test.ts` › 6 条 turn pagination 用例 | 不透明 cursor、`partial`、seek、stale | 游标内部结构变化 | cursor 对客户端不透明，服务端测试可改写编码细节；保留“追加不移位”“seek 双向续页”“超大 turn 两侧 partial”“stale 拒绝”的行为。 |
| `server/modules/providers/tests/opencode-history-pages.test.ts`（4 条） | 行页切片与“只读本页内容” | 新游标若改变读取粒度 | 保留“分页结果等于全量切片”“只解析本页”的断言；新增 turn 模式 parity。 |
| `src/modules/chat/tests/messageHistoryRefreshCoordinator.test.ts`（7 条） | coordinator API 与“隐藏零请求/激活一次” | 重构可能替换 coordinator | 尽量保留 API；若替换，逐条移植断言，不得只保留“能刷新”。 |

---

## 7. 需要用户拍板的决策点

> **已确认（2026-12-01）：D1 选 A（数据全量 + DOM 有界），D2 选 A（导出前自动拉全量，超限降级并提示）。**
> 以下选项保留作决策记录。

### D1. Load all 之后，DOM 是否必须包含全部行？

- 选项 A（对齐文档 §7.1 推荐）：**数据全量 + 渲染窗口化**。Load all 解除分页上限，但 DOM 仍只挂载视口附近，Ctrl+A 选不到全部正文。
- 选项 B：**保持全量 DOM 挂载**，接受主线程阻塞与 iOS 内存风险。
- 选项 C：数据全量 + 提供显式“进入全量模式”开关，默认窗口化。

影响：阶段 3 的窗口策略、阶段 5 是否虚拟化、验收中的 DOM 行数与内存预算。若不拍板，阶段 3 无法定义“Load all 完成”的通过标准。

### D2. 导出是否必须自动拉取完整 transcript？

- 选项 A：**导出前自动 `limit: null` 拉全量**，失败或超阈值再提示/降级。保证“导出的文件就是完整会话”。
- 选项 B：**保持现状**：导出当前已加载的行并标注 `excerpt`，由用户先 Load all 获取全量。

影响：不变量 12 的表述、阶段 1 是否需要为导出保留全量路径、`transcriptExport.test.tsx` 的语义。当前代码实际是 B，但 04 文档与不变量写成 A，属于必须消除的歧义。

> 次级待确认（不阻塞阶段 0–2）：不变量 11 的“本会话内保留”是否允许“跨会话切换重置”。现有测试 `chatMessageIdentity.test.tsx` › “restores the default folded process state after switching away and back” 断言重置；建议维持现行为并把口径写清楚。

---

## 8. 引用与核对说明

- 现有滚动/懒行断言以 `transcriptScrollOwnership.test.tsx`、`lazyMessageRow.test.tsx`、`lazyRowWarmPass.test.tsx`、`searchTargetLocator.test.ts`、`revealMessageRetries.test.tsx`、`bottomEdgeResizeCompensation.test.ts` 为准。
- 分页断言以 `sessionMessagePagination.test.ts`、`turnSessionStorePagination.test.tsx`、`sessionTranscriptCompleteness.test.tsx`、`sessionStoreTruncate.test.tsx` 以及服务端 `provider.routes.test.ts`、`sessions.service.test.ts`、`opencode-history-pages.test.ts` 为准。
- paseo 可借鉴用例：`agent-scroll-return.spec.ts`（5 条）、`agent-timeline-pagination.spec.ts`（11 条）、`agent-timeline-resume.spec.ts`（5 条）、`agent-timeline-scroll-smoothness.spec.ts`（6 条）、`chat-outline.spec.ts`（15 条）；单测 `history-start-pagination.test.ts`、`reading-anchor.test.ts`、`bottom-anchor-controller.test.ts`、`web-virtualization.test.ts`。
- 本文件只做只读分析与验收设计，未修改任何 `src/`、`server/` 代码，也未运行测试。

---

## 审阅批注

### WorkBuddy

> [!WARNING] **§4 阶段 3 的回滚判据「回旧六个 writer」与滚动线的实际数量矛盾。**
> 03 统计的是 W1–W12（含 W2b/W2c 共 14 个物理写入点），我实测工作区为 10 处直接写 `scrollTop` + 4 处 `scrollIntoView`。按「六个」回滚会遗漏后来新增的 W7–W12，回滚后仍是「新旧混合」，不满足「一键回退」。建议改为「按 03 的 W1–W12 清单整体回退」，并把该清单作为回滚检查表的附件。

> [!NOTE] **§2 不变量 4 的措辞与 03 的目标设计冲突。**
> 本条写作「唯一滚动容器；组件层不读写 `scrollTop`」并评为 C（无测试保护）。但 03 的目标设计明确保留组件级写入：`LazyMessageRow`（W9）、`UserMessageStickyHeader`（W11）、`CollapsibleUserMessage`（W12）仍然写视口，只是必须经 `writeTranscriptScroll` 网关。若按本条原文字面加 ESLint/grep（`:137` 的建议），会把合法的网关调用方也误报。建议改写为：**除 `writeTranscriptScroll` 外，任何模块不得直接写 `scrollTop`/`scrollIntoView`**，并把「网关内部是唯一写点」作为断言。

> [!TIP] **阶段编号与总方案/滚动线不一致，回滚判据会对错阶段。**
> 本文 §4 的「阶段 3/4/5/6」与 00 的 P3–P7、03 §7 的阶段 1–6 都不是同一含义（例如本文阶段 5=虚拟化，03 阶段 5=跳转）。建议在每个阶段标题后标注「对应 00 的 P#」，否则执行时很容易按错表。

> [!TIP] **L3 载具的能力缺口应升级为 P0 的退出条件。** 本文 §3.2（`:174-180`）已列出 fixture 无 `scroll-up`、不挂真实 hook、`seed-stable` 只有 48 条等缺口，但 §4 阶段 0 的通过标准只写「7 类症状可复现」。没有这些能力，P0 的「可复现」只能靠 jsdom 脚本几何，而 05 自己又论证 jsdom 不能证明视觉跳动。建议把「fixture 支持 seed/scroll-up/prepend-page/load-all + 稳定行 key」列入 P0 退出条件。

> [!NOTE] **不变量 12 的现状描述已被 00 的 D2 覆盖，建议标注「待拍板」。** §2（`:133`）指出当前导出是「已加载 + excerpt」，与 04 文档的「完整数组」不一致；总方案 D2（`00-总方案.md:207`）已推荐「导出前自动 `limit:null`」。建议在本条注明「最终语义以 D2 拍板为准」，避免读者把「当前即 B」当成已定结论。

### Codex

> [!WARNING] **§1.2 的 append-only 用例只写了追加 1 行/追加一整 Turn，没有覆盖 `prepareTranscriptMessages` 的折叠型追加。**
> TaskCreate/checklist 的新快照会让更早的快照行从归一化数组消失（`server/shared/message-unification.ts:425-447`），这是实际流式会话最常见的中段变更；若不测，P1 会绿着上线然后在真实会话里频繁 reset/错位。建议在阶段 1 对拍里加“追加 TaskCreate 快照后旧 older 游标的行为”，并明确期望是 reset 还是保持。

> [!IMPORTANT] **§4 阶段 3 的通过标准同时写“一次手势一页”和“underfilled 自动补齐”，但 03 §3.2 允许每个手势最多 3 页。**
> 建议把测试拆成“正常翻页 1 页/手势”与“underfilled 补齐到可滚动，受独立上限约束”两个用例，否则执行者无法判断哪个断言才是发布门槛。

> [!NOTE] **load all 的验收只有 DOM 行数/长任务，没有请求体字节与 JS heap。**
> “数据全量 + DOM 有界”仍会把 100 MB JSON 和完整数组放进 WKWebView；iOS 可能先因 JS heap 而非 DOM 崩溃。建议在 L4 清单和 §4 阶段 3 增加“load all 峰值 JS heap/请求体字节”，并定义 iOS 的字节上限与降级路径。

> [!TIP] **症状 5 的“无 prompt 索引时的降级”没有覆盖 assistant/Codex 命中。**
> 结合 04 的索引缺口，建议新增一条 L3/L4 用例：Codex assistant 搜索结果（无 `messageUuid`）也能拿到 `seq` 并落到正确行。否则 A6/A7 只在文档里成立。
