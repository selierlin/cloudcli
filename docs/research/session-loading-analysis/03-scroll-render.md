# 滚动与渲染分析：现状、目标状态机与虚拟化评估

- 状态：分析稿（v0.1）
- 日期：2026-12-01
- 范围：长会话的打开、向上分页、滚动跟随、跳转、渲染窗口、折叠与虚拟化
- 输入：[对齐纪要与方案输入](../CloudCLI会话加载重构-对齐与方案输入.md)、[04 消息存储与懒加载](../../architecture/04-message-store-and-lazy-loading.md)、[05 滚动](../../architecture/05-scrolling.md)、[06 工具视图](../../architecture/06-tool-view.md)、[ADR-0003](../../adr/0003-merge-turn-process-into-one-run.md)
- 只读分析，未修改 `src/` 与 `server/`。

---

## 0. 结论速览

1. 文档口径的"六个 `scrollTop` writer"已经过时：当前代码里有 **14 个物理写入点会改变转录视口**（10 个直接写 `scrollTop`：`useChatSessionState.ts:883/1244/1694/1745/1784/1792/1806/1883`、`LazyMessageRow.tsx:293`、`useBottomEdgeResizeCompensation.ts:51`；4 个走 `scrollIntoView`：`useChatSessionState.ts:2223/2561`、`UserMessageStickyHeader.tsx:126`、`CollapsibleUserMessage.tsx:99`）。新增的 `anchorSettle`、`restoreCommit`、`LazyMessageRow` 锚点补偿都没有进入 05 文档的 writer 表，却共享同一个 `programmaticScrollTopRef`。
2. 难推理的根因不是"writer 多"，而是 **没有单一的视口所有者**：每个 writer 各自检查 ref 的一个子集，写入又通过异步 `scroll` 事件回灌 `handleScroll`，再由后者改变所有权 latch。这是一个带延迟反馈的分布式互斥，缺少可枚举的状态与唯一的写入口。
3. 建议把滚动重构为 **五状态机**（settling / following / detached / jumping / restoring）+ 两个正交输入事实（`gestureActive`、`outOfRange`）。任一时刻只有一个状态持有写权限；所有写入经过唯一网关并携带 `{source, generation, sessionId, target}`。
4. 分页建议直接采用 paseo 的 `dormant / ready / loading / settling / failed` 状态机与 `progressKey` 去重。CloudCLI 现在的 `topLoadLockRef` 是布尔锁，**无法识别"请求成功但没有推进"**：`fetchMore` 在 `prependedCount === 0` 时静默返回，锁不会置位，下一次滚动事件会再次请求同一个游标；服务端持续返回空页时就会形成请求循环。
5. 渲染建议"数据全量 + 窗口有界"：`loadAll` 不再把 `visibleMessageCount` 设为 `Infinity`，而是解除分页上限、让窗口按需增长。这是解决 load all 卡顿的关键，因为 `ChatMessagesPane` 对 `visibleMessages` 每次渲染都做 `buildTailAnchoredMessageKeys`、`groupConsecutiveTools`、`deriveExecutionProcessProjection`、`deriveReasoningPresentations`、`deriveUserMessageAnchors` 五遍 O(N) 投影。
6. 虚拟化建议 **延后**（不是永久不做）：在窗口有界的前提下它没有收益；前置条件是稳定 key（`getIntrinsicMessageKey` 的窗口内出现次数问题）和索引式 reading anchor。paseo 的 `web-virtualization.ts` 也只是"尾部已挂载 + 上方历史虚拟化"的折中，不是全量虚拟化。

---

## 1. 现状与病灶

### 1.1 writer 全量清单（文档六个 → 实际 14 个物理写入点）

05 文档记录的是 W1–W6。代码现状如下（路径相对仓库根）：

| # | 写入点 | 触发 | 方向 | 现有保护 | 是否登记 `programmaticScrollTopRef` |
| --- | --- | --- | --- | --- | --- |
| W1 | `useChatSessionState.ts:880` `scrollToBottom()` | follow tick、`scrollToLatest`、`scrollToBottomAndReset`、tab 恢复 | 向下（折叠后可能向上） | 调用方自行检查 claim | 是（`:887`） |
| W2 | `useChatSessionState.ts:1745` prepend anchor 分支 | `loadOlderMessages` / `loadAllMessages` / `loadEarlierMessages` 提交 | 向下补偿 | `pendingScrollRestoreRef`、`scrollRestoreEpoch` | 是（`:1749`） |
| W2b | `:1784` tail-anchor 分支 | 锚点未命中时 | 向下补偿 | 同上 | 是（`:1786`） |
| W2c | `:1792` height-delta 分支 | 锚点与 tail 都丢失时 | 向下补偿 | 同上 | 是（`:1794`） |
| W3 | `:1806` tab 重新激活 | `isActive` 由 false→true | 按 `isUserScrolledUp` 恢复 `top` 或到底 | `wasChatActiveRef` | **否** |
| W4 | `:1883` 初始 settle 循环 | 会话打开 / 切换 | 向下，最多 60 帧 | `pendingInitialScrollRef`、`searchScrollActiveRef`、`isUserScrolledUpRef` | **否**（只 `noteScrollWrite`） |
| W5 | `:2223` 搜索跳转 `scrollIntoView` | 侧栏命中 | 双向（smooth） | `searchScrollActiveRef`，21 次重试 | **否** |
| W6 | `useBottomEdgeResizeCompensation.ts:51` | 键盘/输入框/窗口改变 pane 高度 | 双向（`-= delta`） | 无（按设计不能停），靠登记 | 是（`:53`） |
| W7 | `useChatSessionState.ts:1244` `anchorSettle` 帧循环 | prepend 后 pin 住锚点行 | 双向 | `anchorSettleRef`、`readerInputSeqRef` | **否**（只 `noteScrollWrite('anchorSettle')`） |
| W8 | `:1694` `payRestoreCommitDrift` 微任务 | restore 提交后同帧子组件收缩 | 双向 | `anchorSettleRef`、`anchor` 身份 | 是（`:1696`） |
| W9 | `LazyMessageRow.tsx:293` `payAnchorCorrection` | lazy 行 mount/unmount、预热测量 | 双向 | 仅几何与 `LAYOUT_SHIFT_MIN_PX` | 是（`:298`） |
| W10 | `useChatSessionState.ts:2561` `revealMessage` `scrollIntoView` | 后台任务条、侧问题、任意消息定位 | 双向（smooth） | **无 claim ref**，10 帧重试 | **否** |
| W11 | `UserMessageStickyHeader.tsx:126` `scrollIntoView` | 点用户消息跳转头 | 双向（smooth） | **无** | **否** |
| W12 | `CollapsibleUserMessage.tsx:99` `scrollIntoView` | 折叠用户消息展开 | 向下 | **无** | **否** |

> 05 文档"六个 writer"的枚举本身没错，错在它停在了一个更早的版本。W7–W12 是后续修 iOS/lazy 行 bug 时加进来的，`05-scrolling.md` 的 writer 表和 `If you change this` 表都没有同步。这也解释了为什么"按文档推理滚动"会漏掉真正的竞争。

### 1.2 claim ref 与事实上的隐式状态

文档里的五个 claim ref：

| ref | 声明位置 | 语义 |
| --- | --- | --- |
| `pendingInitialScrollRef` | `useChatSessionState.ts:667` | 初始 settle 循环持有视口 |
| `pendingScrollRestoreRef` | `:607` | 有一次待消费的 prepend/扩窗恢复 |
| `searchScrollActiveRef` | `:537` | 搜索跳转持有视口 |
| `topLoadLockRef` | `:606` | 刚插入过一页，禁止再次触发顶部分页 |
| `wasNearTopRef` | `:527` | "load all" 提示的防抖 |

实际参与互斥的还有至少八个：

| 状态 | 声明位置 | 语义 |
| --- | --- | --- |
| `isUserScrolledUp` / `isUserScrolledUpRef` | `:480` / `:544` | 用户是否接管视口（只反映向上） |
| `upwardIntentRef` | `:570` | 粘性手势意图，清空条件更严格 |
| `touchActiveRef` | `:585` | 手指是否在玻璃上（iOS 橡皮筋核心） |
| `programmaticScrollTopRef` | `:561` | 我们最后一次写入的位置（单标量） |
| `lastScrollTopSampleRef` | `:550` | 上一次 scroll 采样的位置 |
| `readerInputSeqRef` / `lastReaderInputAtRef` | `:593` / `:595` | 读者输入序号与时间 |
| `anchorSettleRef` | `:616` | restore 的独立帧循环及其完整内部状态 |
| `followFrameRef` / `followUntilRef` / `followGeometryRef` / `followStableFramesRef` | `:597`–`:603` | follow 的单帧调度与稳定性判定 |

也就是说，实际互斥状态是 **5 个 claim + 8 个事实/调度 ref**，而不是文档暗示的 5 个。

### 1.3 为什么难推理

**（a）writer × claim 的检查矩阵是稀疏的。** 每个 writer 检查不同子集：

- `followTranscriptLayout`（`:900-919`）检查 10 项：`isActive`、session、container、`isLoadingMoreRef`、`pendingScrollRestoreRef`、`searchScrollActiveRef`、`isUserScrolledUpRef`、`touchActiveRef`、`anchorSettleRef`、`upwardIntentRef`。
- 初始 settle（`:1870-1882`）只检查 5 项：`pendingInitialScrollRef`、container、`isActive`、session、`isUserScrolledUpRef`/`upwardIntentRef`。它**不检查** `pendingScrollRestoreRef` 与 `anchorSettleRef`。
- restore 分支（`:1714-1802`）只检查 `pendingScrollRestoreRef`；不检查 `searchScrollActiveRef`、`touchActiveRef`、`anchorSettleRef`（它就是启动后者）。
- `LazyMessageRow.payAnchorCorrection`（`:247-301`）只检查几何是否可支付，**完全不看**任何 claim；它靠"测量的是可见行位移"来保证语义。
- `revealMessage`/`UserMessageStickyHeader`/`CollapsibleUserMessage` 的 `scrollIntoView` 不检查任何 claim。

同一时刻可能有两三个 writer 都认为自己有权写，最后靠执行顺序与几何容差碰巧收敛。

**（b）`programmaticScrollTopRef` 是单标量，天然丢失来源。** 它表达的是"最后一次写入落点"，但一帧内可能有 follow + W9 + W6 三个写入；`handleScroll` 只能判断"落点是不是我们写的"，无法判断"是哪一个写的、属于哪个 generation"。W7/W8/W4 甚至不登记，于是它们产生的 `scroll` 事件会被当成读者位移。

**（c）延迟反馈闭环。** 时序是：React commit → `useLayoutEffect` → `queueMicrotask`（W8/W9）→ `requestAnimationFrame`（W1/W4/W7）→ 浏览器异步派发 `scroll` → `handleScroll` → 改 `isUserScrolledUp`/`upwardIntent` → 影响下一轮 writer。`ResizeObserver`（W6）在 pre-paint、`IntersectionObserver`（W7 之外的懒行）在异步批次、iOS 的原生 spring 又在另一个时钟上。四个调度器没有任何统一的时间基准。

**（d）同一语义有两套实现。** `followTranscriptLayout` 与 follow effect（`:2298-2337`）各写一遍几乎相同的 `cannotFollow` 条件；`:900-918` 与 `:934-944` 又各写一遍 tick 内的条件。任何新增 claim 必须同时改三处，漏一处就是一类只在特定时序出现的 bug。

**（e）会话归属一半用 ref、一半用 state。** `loadOlderMessages`/`loadNewerMessages`/搜索跳转用 `activeSessionIdRef` 校验；`loadAllMessages` 用 `currentSessionId !== requestSessionId`（`:2498`），这是 React state，跨渲染可能滞后。同一类竞态有两种写法。

**（f）失败与"没进展"不可区分。** `sessionStore.fetchMore`（`useSessionStore.ts:960-965`）捕获异常后打印并返回 `{slot, prependedCount: 0}`，hook 的 `loadOlderMessages`（`:1426-1437`）把它和"服务端返回空页"走同一分支：既不置 `topLoadLockRef`，也不记录失败。下一次 `scroll` 事件立刻重试。没有 `failed` 状态、没有退避、没有 `progressKey`。

### 1.4 症状 → 代码映射

对齐文档 §4 的 7 类症状里，滚动相关的 5 类：

| 症状 | 主要代码路径 | 机制 |
| --- | --- | --- |
| 向上翻页跳动 | W2/W2b/W2c（`:1728-1796`）、W7（`:1243-1266`）、W9（`LazyMessageRow.tsx:292-298`）、`captureScrollRestoreState`（`:320-359`） | ① prepend 页以估算高度挂载，restore 先按估算补偿，W7 再把真实高度差补一遍；② 锚点行若不可连接（lazy 行未挂载 / key 变化）退化到 tail 或 `scrollHeight` 差值；③ 多行同批 mount 时 W9 用 `writtenTravelByPane` 做减法，但 W2/W7 的写入不在该 WeakMap 里，仍可能重复支付；④ 文档说锚点查 `.chat-message`，代码已改为 `[data-message-timestamp]`（`:322`），锚点粒度变成 wrapper，行内外层高度变化不再被识别。 |
| 打开会话停在半路 | W4（`:1856-1902`）、`INITIAL_MOUNTED_TAIL_ROWS = 30`（`ChatMessagesPane.tsx:57`）、`pendingInitialScrollRef` | ① 循环在 **3 个连续稳定帧或 60 帧（约 1s）** 后永久退出；图片、代码高亮、折叠动画超过 1s 就再也没人补；② 只保证最新 30 行真实挂载，若单行很高（大表格/长代码）30 行不足一屏；③ 搜索跳转 pending 时 settle 直接放弃（`:1860`），若跳转目标缺失，最终停在任意位置；④ `isLoadingSessionMessages` 为真期间不启动，加载结束后依赖 `chatMessages.length` 变化才重跑，若长度不变则可能不启动。 |
| 贴底跟随失效 / 被拽回 | follow effect（`:2298`）、`followTranscriptLayout`（`:890`）、`handleScroll` 所有权规则（`:1548-1597`）、W6 | ① `upwardIntentRef` 是粘性的，只有"向下移动到 nearBottom"或发送消息才清；② `landedOnOurOwnWrite` 只排除"落在我们最后写入点"的位移，W4/W7/W10/W11 的写入未登记，会被读成读者位移 → follow 关掉整个回答；③ W6 在键盘升起时每帧写 `scrollTop -= delta`，方向同"向上拉"，虽登记但 `handleScroll` 的 `movedDown` 也用同一个排除，边界容差 2px；④ 内容在折叠下长高/缩短时 follow 的写入方向可能向上，依赖同一排除。 |
| iOS 回弹后连翻多页 | `handleScroll` 顶部分页段（`:1604-1658`）、`topLoadLockRef`、`waitForScrollableEdge`（`:374`）、`touchActiveRef` | ① 回弹期间 `scrollTop` 被 clamp，`container.scrollTop < 0` 的守卫（`:1636`）只覆盖"越过顶部"，不覆盖"从负值弹回 0"那一帧；② 锁只在 restore 提交时按 `insertedAbove > 20` 置位（`:1800`），请求在飞行中时锁是空的，靠 `isLoadingMoreRef` 挡并发；③ 锁的释放条件 `scrollTop > 20 && !landingOnRestore`（`:1652`）在平台把 offset 重新写回 0 的瞬间可能被满足，代码注释记录了"4 页 413 行不到 1 秒"的实测；④ `waitForScrollableEdge` 最多等 600ms，超时后仍提交，此时几何可能仍在 spring 中。 |
| Load all 卡顿 | `loadAllMessages`（`:2465-2529`）、`visibleMessageCount = Infinity`（`:2507`）、`visibleMessages`（`:2286-2289`）、`ChatMessagesPane` 的五次 O(N) 投影（`:345-457`、`:391-394`） | ① `Infinity` 使 `visibleMessages === chatMessages`，`ChatMessagesPane` 对全部行构建 key map、tool grouping、execution projection、reasoning presentations、user anchors，流式期间每次 publish 都重算；② 每行仍创建一个 wrapper `div` 并 `observe`，几千行就是几千个 IntersectionObserver 目标与 DOM 节点；③ `captureScrollRestoreState` 的 `querySelectorAll('[data-message-timestamp]')` 在扩窗前对全量行做一次 rect 读取；④ `deriveExecutionProcessProjection` 内部还有按 turn 的多遍扫描。LazyMessageRow 只省内容子树，不省投影与 wrapper。 |

补充症状（不在 7 类但同源）：

- **跳转不准 / 跳完又被拽回**：`revealMessage`（`:2546-2569`）没有任何 claim，`scrollIntoView` 期间 follow 仍可能在下一帧写到底部；搜索跳转成功时清 `searchScrollActiveRef`，但 `scrollIntoView` 的 smooth 滚动本身会触发 `handleScroll`，若目标靠近底部（gap < 50）`isUserScrolledUp` 保持 false，follow effect 会把视口拉回底部。
- **切换会话后折叠状态丢失**：`ChatMessagesPane.tsx:350-356` 在 `sessionDisclosureKey` 变化时 `reset_session` 会删掉**新会话 key** 的历史条目；切回原会话时它的条目已经被删，ADR-0003 要求的"本会话内保留"在跨会话往返时不成立。

---

## 2. 目标滚动状态机

### 2.1 状态与唯一 writer

把"谁有权写 `scrollTop`"显式建模成状态，而不是让每个 writer 自己检查 ref。

| 状态 | 含义 | 唯一 writer | 进入条件 | 退出条件 |
| --- | --- | --- | --- | --- |
| `settling` | 会话打开/激活/布局未稳，正在把尾部落到稳定位置 | settle 循环（W1 的一个受限实例） | 会话切换、首次激活、从 `restoring` 完成但几何未稳 | 几何连续 N 帧稳定 / 超时 / 用户手势 / 搜索跳转请求 |
| `following` | 读者在尾部，内容增长时保持贴底 | follow 循环（W1） | settle 完成且 `nearBottom`；用户回到底部；发送消息；跳转目标就是底部 | 用户手势（start 或向上位移）；disclosure 折叠；会话切换 |
| `detached` | 读者在阅读历史，任何自动 writer 都不得移动视口 | 无（只有 W6 几何补偿，且必须登记） | 用户手势结束且 `!nearBottom`；向上位移超过阈值；跳转落到非底部位置 | 用户回到底部；发送消息；显式 jump-to-bottom；会话切换 |
| `jumping` | 搜索/任意消息定位持有视口 | 定向滚动（`scrollIntoView` 或按行索引计算 offset），带 settle | `JUMP_REQUEST` 且目标已解析 | 目标行稳定居中 / 重试耗尽 / 会话切换 |
| `restoring` | prepend/扩窗提交后，用锚点恢复读者位置 | anchor restore + anchor settle | `PREPEND_COMMIT` / `WINDOW_EXPAND_COMMIT` | 锚点行重新挂载且几何稳定 N 帧 / 超时 / 用户手势（转 `detached` 或 `following`） |

两个正交事实，不建模为状态，但参与 writer 门禁：

| 事实 | 含义 | 影响 |
| --- | --- | --- |
| `gestureActive` | 手指在玻璃上 | 所有自动 writer 拒绝写入（包括 follow、settle、restore、jumping 的下一帧）；不改变状态本身 |
| `outOfRange` | `scrollTop < 0` 或 `> maxScrollTop` | 禁止任何写入；禁止触发分页；禁止把该帧的几何当作证据 |

### 2.2 事件与转移

```mermaid title=滚动状态机
stateDiagram-v2
  [*] --> settling: SESSION_SWITCH / 首次激活
  settling --> following: SETTLE_STABLE 且 nearBottom
  settling --> detached: USER_GESTURE_END 且 !nearBottom
  settling --> jumping: JUMP_REQUEST（目标已解析）
  settling --> restoring: PREPEND_COMMIT
  following --> detached: USER_GESTURE_START 或 UPWARD_SAMPLE
  following --> restoring: PREPEND_COMMIT / WINDOW_EXPAND_COMMIT
  following --> jumping: JUMP_REQUEST
  detached --> following: GESTURE_END 且 nearBottom；SEND；JUMP_TO_BOTTOM
  detached --> restoring: PREPEND_COMMIT / WINDOW_EXPAND_COMMIT
  detached --> jumping: JUMP_REQUEST
  jumping --> detached: JUMP_SETTLED 且 !nearBottom
  jumping --> following: JUMP_SETTLED 且 nearBottom
  jumping --> detached: JUMP_TIMEOUT
  restoring --> following: RESTORE_SETTLED 且 nearBottom
  restoring --> detached: RESTORE_SETTLED 且 !nearBottom
  restoring --> detached: USER_GESTURE（立即让出）
  following --> settling: SESSION_SWITCH
  detached --> settling: SESSION_SWITCH
  jumping --> settling: SESSION_SWITCH（取消重试）
  restoring --> settling: SESSION_SWITCH（取消锚点循环）
```

事件清单与处理职责：

| 事件 | 数据 | 状态机动作 |
| --- | --- | --- |
| `USER_GESTURE_START` | 类型（wheel/touch/pointer）、方向 | `gestureActive = true`；取消当前自动帧（settle/follow/jump 下一帧/anchor settle）；`following`→`detached`；`settling` 不立即改变状态，只暂停 |
| `USER_GESTURE_MOVE` | 累计位移、方向 | 只记录方向与是否越过阈值；不写视口 |
| `USER_GESTURE_END` | 是否 `nearBottom`、最后方向 | `gestureActive = false`；`nearBottom` → `following`（触发一次 settle）；否则 `detached`；**不在此事件里触发分页** |
| `SCROLL_SAMPLE` | `scrollTop/scrollHeight/clientHeight`，是否 `outOfRange`，上一采样 | 仅在 `!gestureActive && !outOfRange` 时作为证据；比较 `scrollTop` 是否落在本 generation 的 `target`（不是单标量）判定归属 |
| `CONTENT_GROWTH` | 新的 `scrollHeight` | `following` → 调度 follow 帧；`detached` → 什么都不做（可更新 `nearBottom` 供按钮） |
| `PREPEND_COMMIT` | 锚点 id、旧 offset、读者在飞行期间的位移 | `restoring`；记录锚点 id（不是像素 offset） |
| `RESTORE_SETTLED` | 锚点是否仍在视口、稳定帧数 | 回到 `following`/`detached` |
| `DISCLOSURE_TOGGLE` | 被切换的 disclosureKey、触发器所在行的边（top/bottom） | 冻结 follow；pin 住触发器边缘；应用后按是否在底部恢复 `following` |
| `VIEWPORT_RESIZE` | 旧/新 `clientHeight` | 允许 W6 做几何补偿；`following` 继续；`detached` 不改变位置（除非补偿） |
| `JUMP_REQUEST` | 目标行 id、目标是否在已加载数据 | 取消 follow/settle；`jumping` |
| `JUMP_SETTLED` | 目标行最终位置 | 依 `nearBottom` 进入 `following`/`detached` |
| `SESSION_SWITCH` | 新 session key | 取消所有帧、timer、retry；清空 `jumping`/`restoring`；进入 `settling`（若搜索目标已武装则直接 `jumping`） |

### 2.3 唯一写入口

所有 writer 收敛为一个函数（示意，不是最终实现）：

```ts title=转录滚动写入口
type ScrollWrite = {
  source:
    | 'settle' | 'follow' | 'restore-anchor' | 'restore-commit'
    | 'anchor-settle' | 'lazy-row' | 'bottom-edge'
    | 'jump' | 'reveal' | 'tab-reactivate';
  sessionId: string;
  generation: number;       // 状态机每次转移 +1
  target: number;           // 期望落点（读回 clamp 后的实际值）
  reason: 'user' | 'geometry' | 'program' | 'restore' | 'jump';
};

function writeTranscriptScroll(container: HTMLElement, write: ScrollWrite): boolean {
  // 1. 会话与 generation 必须匹配
  // 2. gestureActive / outOfRange 时：
  //    - reason === 'geometry'（W6）仍允许，因为它的职责是保持底边
  //    - 其余一律拒绝
  // 3. 只有当前状态声明的 owner 允许写
  // 4. 写入前记录到 provenance ring（source/generation/target/session）
  // 5. 写入后读回 container.scrollTop 作为实际落点
}
```

`provenance ring` 取代单标量 `programmaticScrollTopRef`：保留最近 N 次（N≈8）写入的 `{source, generation, target, sessionId}`。`SCROLL_SAMPLE` 的归属判定变成"采样值是否落在**当前 generation 的某个**我们写入的目标上"，而不是"是否等于最后一次写入"。这同时解决了 W2/W4/W7/W9 不登记或互相覆盖的问题。

### 2.4 把 iOS 行为翻译成不变式

| iOS 行为（按行为保留） | 状态机不变式 |
| --- | --- |
| 手指在玻璃上时视口属于手指 | `gestureActive === true` ⇒ 除 W6 几何补偿外，任何 `writeTranscriptScroll` 返回 false；`follow`/`settle`/`jump` 的下一帧都取消 |
| 橡皮筋期间不写 | `outOfRange === true`（`scrollTop < 0` 或 `> max`）⇒ 所有 writer 拒绝；不把该帧的 `scrollTop` 作为归属证据 |
| 橡皮筋是原生的、要保留 | `gestureActive` 期间不改变 `detached/following` 状态；`touchend` 后再根据 clamp 后几何一次性决策 |
| 回弹后不连发 | 分页只在 `SCROLL_SAMPLE && !gestureActive && !outOfRange` 时评估；每个手势（start→end）最多触发 1 页；`progressKey` 未推进则进入 `failed/dormant`，不再自动重试 |
| 惯性滚动（手指已抬起） | `gestureActive` 结束但 `scroll` 仍在继续：把"最近一次读者输入时间"作为证据；状态机可进入 `detached`，但不在惯性期间写任何自动帧 |
| 键盘顶起（250ms 行程） | W6 每帧补偿并登记；状态机把它标记为 `reason: 'geometry'`，不参与所有权转移 |
| 点击尾部按钮 | 显式 `JUMP_TO_BOTTOM` 事件：清 `detached`，进入 `following` + settle；不受 `upwardIntent` 粘性影响 |

关键差别：当前实现用"`isUserScrolledUp` + `upwardIntent` + `touchActive` + 落点排除"四套启发式去推断 iOS 意图；新模型把 **手势生命周期** 作为一等事实，推断变为状态转移，不再需要从 `scrollTop` 反推。

---

## 3. 分页加载状态机

### 3.1 现状缺口

- 触发条件：`scrollTop < 100` 进入；锁在 `scrollTop > 20` 释放（`useChatSessionState.ts:1604-1655`）。
- 防并发：`isLoadingMoreRef`（`:1396`）在 await 前置位，能挡住并发，但**挡不住"完成后又在同一个游标重试"**。
- 无失败态：`fetchMore` 吞异常（`useSessionStore.ts:960-965`），hook 走 `prependedCount === 0` 分支（`:1426`），不置锁、不记录。
- 无进展键：没有 `progressKey`，无法区分"加载了一页"与"加载成功但什么都没插入"。
- 无 underfilled 补齐：短会话/一页 rows 全部折叠进 `hidden` 成员时，内容高度不变（`TOP_LOAD_LOCK_MIN_PROGRESS_PX` 注释 `:60-67` 描述了这个场景），视口停在顶部，后续滚动手势被守卫吞掉。
- 无超时：store 有 30s `AbortSignal.timeout`，hook 没有自己的 deadline；30s 内 UI 一直显示 loading，且请求结束后仍可能立刻重试。

### 3.2 目标状态机（采用 paseo `history-start-pagination.ts`）

状态：`dormant | ready | loading | settling | failed`。

| 状态 | 含义 | 行为 |
| --- | --- | --- |
| `dormant` | 没有更早历史，或当前视图还不值得预取 | 不请求；`reveal()` 只负责显示顶部 chrome |
| `ready` | 满足预取条件但尚未触发 | 等待 `SCROLL_SAMPLE`；`distanceFromStart <= 96` 且 `hasOlderHistory` 时进入 `loading` |
| `loading` | 一次请求在飞行中 | 记录 `requestedKey = progressKey`；15s 超时 → `failed`；结果 `applied=false` → `failed` |
| `settling` | 请求成功且 `progressKey` 变化，等布局稳定 | `scheduleSettle()`（N 帧）；settle 后重新读几何，仍 underfilled 则回到 `loading`，否则 `ready/dormant` |
| `failed` | 超时或失败或零进展 | 不自动重试；只由新的用户手势 `rearm()` 或显式重试按钮恢复 |

输入（映射到 CloudCLI）：

```ts title=分页状态机输入
type HistoryStartInput = {
  distanceFromStart: number;      // container.scrollTop
  isUnderfilled: boolean;         // scrollHeight <= clientHeight（无滚动空间）
  hasOlderHistory: boolean;       // hasMoreMessages
  isLoadingOlderHistory: boolean; // store slot.status === 'loading' 或 isLoadingMoreRef
  isReady: boolean;               // !isLoadingSessionMessages && !restoring && !jumping && isActive
  progressKey: string | null;     // 见下
};
```

`progressKey` 是本轮重构的关键。当前可用的最小版本：

```
`${sessionId}:${slot.turnPageInfo?.nextCursor ?? slot.offset}:${slot.serverMessages.length}:${slot.hasMore}`
```

后端统一游标后应升级为 `${epoch}:${startCursor}:${serverMessages.length}`，语义是"已加载区间的起点"。它承担三件事：

1. **去重**：请求发起时记住 `requestedKey`；只有当 `progressKey !== requestedKey` 时才算"推进了"，否则即使 `prependedCount > 0` 也视为未推进（例如只合并了重复行）。
2. **零进展检测**：请求完成但 `progressKey` 不变 → `failed`（或 `dormant` + 显式重试），直接消灭"同一游标反复请求"的循环。
3. **settle 驱动**：`settling` 期间 `progressKey` 再次变化意味着页面还在长，重新调度 settle，而不是硬等固定帧数。

**underfilled 自动补齐**：`settling` 完成时若 `isUnderfilled && hasOlderHistory`，直接再进入 `loading`。这覆盖了短会话、以及一页行全部折叠为 `hidden` 的场景。为避免一次手势跑到底，加两个上限：每个手势周期最多 N 页（建议 3），以及 `progressKey` 必须持续变化。

**settle 后重新决策**：`settle()` 中依次判断：`fill && !isUnderfilled` → `dormant`；`distanceFromStart > threshold` → `ready`；`!hasOlderHistory` → `dormant`；否则 `ready` 并立即 `update()`（继续补）。

### 3.3 与滚动状态机的边界

- 分页**只消费**状态机发布的事实，不直接读 `isUserScrolledUp`。
- `restoring`/`jumping`/`settling` 期间 `isReady=false`，分页冻结；这就是现在 `pendingScrollRestoreRef`/`searchScrollActiveRef` 在 `handleScroll` 里被检查的替代。
- 顶部 chrome（"显示 N / M"、"加载更早"、load all pill）由 `dormant/ready/loading/failed` 驱动，不再由 `wasNearTopRef` 的 2500ms 定时器驱动。可以保留淡出动画，但可见性来源应是状态。

---

## 4. 渲染窗口

### 4.1 现状

- `visibleMessages = chatMessages.slice(-visibleMessageCount)`（`useChatSessionState.ts:2286-2289`）。
- 初始 100；`loadOlderMessages` 每次 `prev + max(prependedCount, 20)`（`:1456`）；`loadNewerMessages` 每次 `+ appendedCount`（`:1502`）；`loadEarlierMessages` 每次 `+100`（`:2539`）；`loadAllMessages` 设为 `Infinity`（`:2507`）。
- 与 store 的关系：store 可能已经持有比窗口更多的行（Turn 页按字节预算，可能一次 prepend 几十上百行，窗口只涨 `prependedCount`，通常够；但搜索 seek 打开的 Turn 窗口与 store 的已加载区间可能不连续，窗口只按 `resolveSearchWindowSize` 扩到目标）。
- 三个窗口叠加（对齐文档 §5.2）：服务端页、客户端 store、渲染窗口、DOM 挂载。重构要把"渲染窗口"从隐式的 `visibleMessageCount` 变成显式结构。

### 4.2 目标：显式窗口 + 本地优先

```ts title=渲染窗口模型
type RenderWindow = {
  startIndex: number;   // chatMessages 中的起始下标（含）
  endIndex: number;     // 结束下标（不含），通常 === chatMessages.length
  pinnedToTail: boolean;
  // 窗口起点对齐到 turn 边界，避免把一条 Process Run 切成两半
};
```

分层：

| 层 | 归属 | 不变量 |
| --- | --- | --- |
| 数据层 | `useSessionStore`（`serverMessages` + `realtimeMessages` → `merged`） | 已是完整/连续的可渲染后缀；不含视图决策 |
| 窗口层 | 新 hook（从 `useChatSessionState` 拆出的 `useTranscriptWindow`） | `startIndex/endIndex` 单调；读历史时窗口不缩小；起点对齐 turn |
| DOM 挂载层 | `ChatMessagesPane` + `LazyMessageRow` + `useLazyRowObserver` | 只有窗口内行有 wrapper；内容按 ±1200px 挂载 |

**自动扩窗规则（本地优先于网络）**：

1. 当 `visibleStart` 距视口顶部小于 `AUTO_EXPAND_MARGIN_PX`（建议 1.5 屏）且 `startIndex > 0`：`startIndex -= WINDOW_EXPAND_STEP`（建议 50 或一个 turn），**不发请求**。
2. 当 `startIndex === 0` 且 `hasMoreMessages`：交给分页状态机。
3. 扩窗必须走 `restoring`（锚点恢复），与 prepend 同一条路径；不能只改 `visibleMessageCount` 让浏览器 scroll anchoring 兜底（`index.css:1109` 显式关了 `overflow-anchor`）。
4. 窗口不因流式增长而缩小；只在 `JUMP_TO_BOTTOM`、会话切换、load all 完成时重置。
5. 起点对齐 turn：若 `startIndex` 落在某 turn 中间，向前回退到该 turn 的第一个成员（paseo 的 `continuesTurn` 语义，`history-window.ts:47-53`）。否则 `deriveExecutionProcessProjection` 会得到 `turnKey` 缺失的截断 run（`executionProcess.ts:13`）。

### 4.3 Load all 的落地方案

**数据全量 + 窗口有界**：

```ts title=load all 语义
// 数据层
await sessionStore.fetchFromServer(id, { limit: null, offset: 0 });
allMessagesLoadedRef.current = true;

// 窗口层：不设 Infinity
window.pinnedToTail = true;
window.startIndex = Math.max(0, chatMessages.length - LOAD_ALL_INITIAL_WINDOW); // 例如 300
// 之后按 4.2 规则继续扩窗；导出/复制走 store 数组，不依赖 DOM
```

对四项能力的影响：

| 能力 | 影响 | 补救 |
| --- | --- | --- |
| 折叠 | 窗口起点必须对齐 turn；`ExecutionProcessSummary` 的 `isWindowTruncated` 已经能表达"窗口截断"，但要确保截断 run 的折叠身份稳定（见 §6） | 窗口对齐 + turn 级 disclosureKey |
| 搜索 | 侧栏搜索已走 `pageMode=turns` + `seek`，不依赖全量 DOM；窗口扩到目标即可 | 保持 `resolveSearchWindowSize` + turn 对齐 |
| 复制 | 跨消息复制只能选到窗口内 DOM | 提供"复制完整会话"/导出走 store；显式说明 Ctrl+A 的边界 |
| Ctrl+F | 浏览器 find-in-page 只能命中窗口内（含 `content-visibility` 子树，但 lazy 未挂载的内容不可达） | 见 §5 的决策：接受，或提供"进入全量渲染模式" |

**关键收益**：即使数据层拿到 100 MB，`visibleMessages` 也只有几百行，五次 O(N) 投影与 wrapper 数量都被窗口约束，这是 load all 卡顿的直接解法。

**需要用户拍板**：能否接受"Load all 后 DOM 上不是全部行"（对齐文档 §7.1 已列为待确认）。

---

## 5. 虚拟化：重新评估 04 文档的六条理由

| # | 04 文档理由 | 现状复核 | 在当前重构下是否仍成立 | 结论 |
| --- | --- | --- | --- | --- |
| 1 | 列表已被三重限制（100 行窗口 + `content-visibility` + LazyMessageRow） | 仍成立；但 `loadAll` 的 `Infinity` 会暂时打破第一重 | 若采纳 §4.3 的有界窗口，则重新成立 | **不需要虚拟化** |
| 2 | 滚动机制依赖 DOM：锚点 `querySelectorAll` + `getBoundingClientRect`，虚拟化会卸载锚点节点、把 `scrollHeight` 变成 spacer | 仍成立。代码已从 `.chat-message` 改为 `[data-message-timestamp]`（`useChatSessionState.ts:322`），wrapper 常驻，所以 LazyMessageRow 这一层安全；但真正的 virtualizer 会把 wrapper 也卸载 | 成立 | 虚拟化前必须改成**索引式 reading anchor**（paseo `reading-anchor.ts`） |
| 3 | Ctrl+F 与跨消息选择范围收窄到视口 | 现状：窗口 100 行内 `content-visibility` 可被 find 命中，lazy 未挂载的不可达；虚拟化后再收窄到视口附近 | 成立，且是产品取舍 | 需用户决定 |
| 4 | key 不稳定：`getIntrinsicMessageKey` 回退到 `type-timestamp-toolName-content`，冲突消歧按**当前渲染窗口**计数 | 成立。`buildTailAnchoredMessageKeys`（`messageKeys.ts:82-96`）从尾部编号；窗口起点移动时，无 id 且 intrinsic key 冲突的行的 `__n` 后缀会变 | 成立，且有明确触发条件 | 虚拟化前必须补稳定 seq（后端阶段 1） |
| 5 | 唯一无界路径实测 942 行 / 13 MB ≈ 1.3s，未 justify | 13 MB 不代表 100 MB；1000+ 消息、100 MB 源文件下，解析、投影、wrapper 数量都放大；但虚拟化只解决 DOM，不解决解析 | 部分成立 | **先实测 100 MB**；若窗口有界后仍超预算，再评估 |
| 6 | 未安装任何虚拟化库，候选能力未验证 | 仍成立。paseo 用 `@tanstack/react-virtual`（`strategy-web.tsx:17`），引入是新依赖 + 高度估算质量 | 成立 | 成本真实，延后 |

补充第六条之外的第七个理由（文档未写）：

7. **投影成本与 wrapper 数量是线性于窗口的。** `buildTailAnchoredMessageKeys`、`groupConsecutiveTools`、`deriveExecutionProcessProjection`、`deriveReasoningPresentations`、`deriveUserMessageAnchors` 全部在 `ChatMessagesPane` 每次渲染时对 `visibleMessages` 跑一遍（`:345-457`）。虚拟化不减少这些计算；**有界窗口才减少**。因此"先窗口、后虚拟化"的顺序不能用虚拟化代替窗口化。

### 5.1 `getIntrinsicMessageKey` 的窗口内出现次数问题

具体风险面：

- 稳定 key 的候选链完整（`id` / `messageId` / `toolId` / `toolCallId` / `blobId` / `rowid` / `sequence`，`messageKeys.ts:12-28`）。只要 provider 提供任一 id，key 就与窗口无关。
- 只有 **全部缺失** 时才回退到 `timestamp + toolName + contentPreview`；此时若同一 timestamp、同类型、同内容前缀有多行，`buildTailAnchoredMessageKeys` 用"距尾部第几次出现"编号。
- 窗口起点移动时，**同一批重复行的编号基准不变**（始终从尾部数），所以单纯"窗口上移"不会改 key；真正会改的是：① 追加了同 intrinsic key 的新行（从尾部编号整体前移），② 行内容在流式增长（contentPreview 变化）。这与 04 文档 §4 的描述一致。
- 虚拟化的 `getItemKey` 需要"行身份跨任意窗口稳定"，因此上述两种情况都必须消除。最干净的来源是服务端/投影层为每行分配 **稳定序号**（对齐文档 §7.2 的 `{epoch, seqRange}`），而不是在客户端补哈希。

### 5.2 建议与前置条件

**建议：本阶段不做虚拟化；把它列为阶段 6 的可选评估项。**

采用虚拟化的前置条件（全部满足才进入实现）：

1. 后端/投影层提供稳定行序号，`getIntrinsicMessageKey` 的所有回退都不再依赖窗口计数。
2. 锚点恢复改为 **按行 id/序号** 记录与投影（paseo `reading-anchor.ts` 的 `pin/reconcile`），不再依赖 `querySelectorAll` + rect。
3. 搜索/定位按索引计算 offset，不再 `querySelector('[data-message-timestamp]')`。
4. 折叠状态与投影 key 完全脱离 DOM（见 §6）。
5. 高度估算有缓存且可校准（现有 `useLazyRowObserver` 的 measured-height 缓存可复用）。
6. 有开关，能一键回到"窗口 + LazyMessageRow"路径；Chrome 与 WKWebView 都有 e2e。

如果最终仍要做，优先考虑 paseo 的**部分虚拟化**（`web-virtualization.ts:87-100`：只虚拟化历史部分，保留最近 20–60 行真实挂载），而不是全量虚拟化。它保留尾部（流式、贴底、折叠活跃区）的现有语义，风险面小得多。

---

## 6. 折叠机制在窗口化/虚拟化/预置恢复下的保留

### 6.1 现状

- 投影：`deriveExecutionProcessProjection(visibleMessages, getMessageKey, { isProcessing })`（`ChatMessagesPane.tsx:408-414`），每个 assistant Turn 一个 `ExecutionProcessGroup`，`defaultCollapsed = true`（`executionProcess.ts:174`）。
- 状态：`executionDisclosureRegistry` 在 `ChatMessagesPane` 的 reducer 里（`:340-343`），key 为 `sessionKey + disclosureKey`；`reasoningDisclosureRegistry` 同理。
- 折叠渲染：`LazyMessageRow` 收到 `isProcessCollapsed` 时加 `hidden` 并**不渲染 children**（`LazyMessageRow.tsx:362-375`）；wrapper 保留 `data-message-timestamp`，所以搜索仍能定位到折叠成员。
- 高度补偿：自动折叠时 `onReasoningAutoCollapseStart` 让 follow 延长 350ms（`ChatInterface.tsx:238-239`）；手动/自动折叠本身不触发 `LazyMessageRow` 的 observer 锚点修正。

### 6.2 风险点与对策

| 风险 | 具体机制 | 对策 |
| --- | --- | --- |
| 窗口移动改变 `disclosureKey` | `ExecutionProcessGroup.turnKey` 在"窗口从 turn 中间开始"时可缺失（`executionProcess.ts:13`、`:118`）；`disclosureKey` 可能由窗口内首个成员推导 | ① 窗口起点对齐 turn（§4.2）；② `disclosureKey` 改为 turn 的用户消息 id/稳定序号；③ 保留 `disclosureAliases`（已有）吸收历史别名 |
| 折叠状态跨会话往返丢失 | `ChatMessagesPane.tsx:350-356` 在 `sessionDisclosureKey` 变化时 `reset_session` 删除**新会话**条目；切回原会话时原条目已被删 | 把 registry 提升到会话级 store（`Map<sessionId, registry>`），只在显式"重置会话"时清；或 `reset_session` 只在首次进入该会话时执行 |
| 窗口化后折叠行不在窗口内 | 折叠行的 wrapper 不渲染 → 下次扩窗回来时状态必须还在 | 状态已按 disclosureKey 存在 pane 级 reducer，不在行内；扩窗回来仍能读到。需补测试：折叠 → 滚出窗口 → 滚回 → 仍折叠 |
| 虚拟化卸载/重挂载 | 组件局部 state（如 `ExecutionProcessSummary` 的 `isSticky`）会丢；折叠主体状态在 registry，不受影响 | 虚拟化前确认所有重要状态都在行外；`isSticky` 是纯视觉，可接受 |
| 折叠引起高度变化移动读者 | 当前只对自动 reasoning collapse 做 follow 延长；Process Run 的**展开/收起**没有 `holdRow` 等价物。detached 读者手动收起上方 run 时，下方内容会整体上移 | 在状态机新增 `DISCLOSURE_TOGGLE`：pin 住触发器所在行的边（top/bottom），冻结 follow，应用后按 `nearBottom` 恢复 `following`（paseo `bottom-anchor-controller.ts` 的 `holdForDisclosure/releaseDisclosure`，`:544-557`） |
| 流式期间自动折叠把活跃 run 收走 | 当前 `previousProcessNarrationsRef` 检测 narration 吸收（`:473-490`），`isProcessing && !isUserScrolledUp` 时请求 follow | 保留；但在新状态机里改为 `CONTENT_SHRINK` 事件，由 `following` 处理，不再靠 350ms 的 wall clock |

### 6.3 预置恢复（preset restore）

- 预置/恢复时如果折叠状态还没准备好，不要先渲染展开再折叠（会先撑高再塌陷，造成两帧跳动）。当前 reducer 是同步的，投影也在 render 内计算，所以首帧就是最终折叠态；风险主要在**状态存储被 reset**（见上表）。
- 虚拟化场景下，恢复顺序应为：先确定窗口与 disclosure registry → 再挂载行 → 再应用 `restoring` 锚点。否则折叠行的 placeholder 高度与最终高度不一致。

---

## 7. 分阶段实现顺序与验收

| 阶段 | 内容 | 关键验证 |
| --- | --- | --- |
| 0 | 基线与可观测 | 用真实 100 MB/1000+ 消息会话，开启 `ScrollDiagnosticsPanel`，记录 `writtenWhileTouching`、`loadMoreWhileTouching`、`visualJumps`、`nativeScrollJumps`、`longTasks`、tab 内存；把 7 类症状写成可复现脚本 |
| 1 | 滚动写入口 + provenance ring（行为不变） | 现有 `transcriptScrollOwnership.test.tsx`、`lazyMessageRow.test.tsx` 全绿；同一会话的写入次数与阶段 0 一致；W2/W4/W7/W9 全部登记 |
| 2 | 分页状态机替换 `topLoadLockRef`/`wasNearTopRef` | 新增单测（仿 `history-start-pagination.test.ts`）：阈值、loading/settling/failed、15s 超时、`progressKey` 去重、underfilled 补齐、零进展终止；iOS 回弹用例：一次手势最多 1 页 |
| 3 | 显式渲染窗口 + 自动扩窗（本地优先） | store 有更早行但窗口短时，向上滚动不发请求；窗口起点对齐 turn；连续扩窗锚点漂移 ≤ 2px；不重复/不丢行（比对 store 与渲染 id 集合） |
| 4 | 滚动状态机替换 follow/settle/tab 恢复/补偿 | 五个状态与转移的单测；iOS 手势模拟：`touchstart..touchend` 期间 app 写入为 0；`touchend` 后不连发；detached 时增长/折叠不移动视口；following 时 gap 始终 < 50px |
| 5 | 跳转（reading anchor + settle） | 搜索命中居中（±半屏）、不落到相邻行；跳转后不被 follow 拽回；跨会话取消；`revealMessage` 纳入 `jumping` 状态 |
| 6 | 虚拟化决策（可选，默认不做） | 仅在用户要求全量 DOM 或阶段 0/3 实测仍超预算时启动；前置条件见 §5.2；开关回滚可用 |

每阶段的验收用例都应覆盖 **Chrome 桌面 + iOS App** 两端；iOS 的行为断言以诊断字段为主，不能只靠截图。

---

## 8. 最大风险与待拍板

### 8.1 最大风险

1. **双实现并存的过渡期**：状态机与旧 claim ref 若长期共存，会形成两套所有权，问题更难定位。建议按阶段整体替换，而不是逐 writer 改造。
2. **Load all 语义**：如果坚持"DOM 全量"，§4.3 的收益全部消失，100 MB 会话在 WKWebView 有崩溃风险；如果接受"数据全量 + DOM 有界"，Ctrl+F 与 Ctrl+A 的范围会收窄，需要产品确认。
3. **稳定 key 依赖后端序号**：虚拟化与折叠身份都依赖它；后端阶段 1 未落地前，任何"按窗口计数"的 key 都不能作为虚拟化基础。
4. **iOS 不可在 jsdom 复现**：现有测试用受控 rAF 和桩容器，能覆盖逻辑但不能覆盖 WebKit 的 spring/惯性；必须有真机诊断数据作为验收证据。
5. **`loadAllMessages` 的会话校验用 state**（`useChatSessionState.ts:2498` `currentSessionId`），与其它路径用 `activeSessionIdRef` 不一致；切换会话时可能把结果写进旧会话视图。重构时应统一为 ref 校验。

### 8.2 需要用户拍板的决策

1. **Load all 是否接受"数据全量 + DOM 有界"？** 若接受，Ctrl+F/Ctrl+A 只能覆盖渲染窗口（及其 `content-visibility` 子树），完整内容通过"导出/复制完整会话"获得；若不接受，需要保留全量挂载并接受内存代价，或提供显式"全量渲染模式"开关。
2. **是否把虚拟化排除在本轮范围之外？** 建议本轮只做"状态机 + 有界窗口 + 自动扩窗"，虚拟化留到阶段 6，并以 §5.2 的全部前置条件为门槛。

---

## 附：本文引用的关键符号索引

| 符号 | 位置 |
| --- | --- |
| `scrollToBottom` / `followTranscriptLayout` | `src/modules/chat/hooks/useChatSessionState.ts:880` / `:890` |
| `isNearBottom` / `handleScroll` | `:1364` / `:1515` |
| `loadOlderMessages` / `loadNewerMessages` / `loadAllMessages` | `:1389` / `:1475` / `:2465` |
| `captureScrollRestoreState` / `startAnchorSettle` / `armScrollRestore` | `:320` / `:1003` / `:1383` |
| 初始 settle 循环 / 会话切换清理 | `:1856` / `:1813` |
| 搜索跳转 / `revealMessage` | `:2140` / `:2546` |
| `visibleMessages` 切片 | `:2286` |
| `ChatMessagesPane` 投影与渲染 | `src/modules/chat/transcript/ChatMessagesPane.tsx:345-457`、`:647-848` |
| `LazyMessageRow` 锚点补偿 | `src/modules/chat/transcript/LazyMessageRow.tsx:247-361` |
| `useLazyRowObserver` 预热与测量 | `src/modules/chat/hooks/useLazyRowObserver.ts:108-203` |
| `useBottomEdgeResizeCompensation` | `src/modules/chat/hooks/useBottomEdgeResizeCompensation.ts:24-60` |
| `getIntrinsicMessageKey` / `buildTailAnchoredMessageKeys` | `src/modules/chat/utils/messageKeys.ts:12-96` |
| `deriveExecutionProcessProjection` | `src/modules/chat/utils/executionProcess.ts:74-180` |
| `fetchMore` 吞异常 | `src/modules/chat/hooks/useSessionStore.ts:960-965` |
| paseo 分页状态机 | `/tmp/paseo-src/paseo-main/packages/app/src/agent-stream/history-start-pagination.ts` |
| paseo reading anchor | `.../reading-anchor.ts` |
| paseo settle scheduler | `.../history-start-settle-scheduler.ts` |
| paseo bottom anchor controller | `.../bottom-anchor-controller.ts` |
| paseo 部分虚拟化 | `.../web-virtualization.ts` |
| paseo 历史窗口 | `.../use-stream-history-window.ts`、`history-window.ts` |

---

## 审阅批注

### WorkBuddy

> [!WARNING] **状态机缺「手势取消 / 前台切换」的复位路径，`gestureActive` 可能永久为真。**
> §2.2 的事件表（`:163-178`）只有 `USER_GESTURE_START/MOVE/END`，没有 `touchcancel`、`pointercancel`、`window.blur`、`visibilitychange`、会话切换之外的组件卸载。真机上 `touchcancel` 很常见（系统手势、来电、控制中心），一旦发生，`gestureActive` 不会被清，按 §2.1 的门禁**所有自动 writer 会被永久拒绝**，表现为「会话打开后再也不贴底」。建议补 `GESTURE_CANCEL` 事件（清 `gestureActive`，按当前 `nearBottom` 落到 `following/detached`，不触发分页），并把它列入 §7 阶段 4 的单测。

> [!IMPORTANT] **「12 个 writer」的计数口径需要先钉死，否则验收无法比对。**
> 开头（`:13`）写「12 个……9 个直接写 `scrollTop`，3 个走 `scrollIntoView`」，但 §1.1 的表实际有 14 行（W1–W12 + W2b/W2c）。我在工作区实测是 **10 处直接写 + 4 处 `scrollIntoView`**：直接写见 `useChatSessionState.ts:883/1244/1694/1745/1784/1792/1806/1883`、`LazyMessageRow.tsx:293`、`useBottomEdgeResizeCompensation.ts:51`；`scrollIntoView` 见 `:2223`、`:2561`、`UserMessageStickyHeader.tsx:126`、`CollapsibleUserMessage.tsx:99`。建议明确「writer」是逻辑标签（W1–W12，W2b/c 算 W2）还是物理写入点（14）；§7 阶段 1 的「写入次数与 P0 一致」依赖这个口径。

> [!WARNING] **05 的回滚判据与本文矛盾。** 05 §4 阶段 3 写「回旧六个 writer」，本文是 12/14 个。若照「六个」回滚，W7–W12（`anchorSettle`、`restoreCommit`、`LazyMessageRow`、`revealMessage` 等）会留在新路径上，形成新旧混合。建议统一使用本文 W 编号，并把回滚定义为「按 W 清单整体回退」。

> [!NOTE] **W2b/W2c 是否独立计数会影响「行为不变」的验收。** §7 阶段 1 要求「同一会话的写入次数与阶段 0 一致」。若阶段 0 基线按物理写入点统计，而重构后 W2 的三个分支合并成一次 `writeTranscriptScroll` 调用，次数会「变少」，看起来像行为改变。建议基线同时记录**调用次数**与**最终落点/锚点残差**，以落点为准。

> [!TIP] **§4.2 自动扩窗的「起点对齐 Turn」需要窗口层能拿到 Turn 边界。** 现在 `startIndex` 是 `chatMessages` 的下标，Turn 边界由 `deriveExecutionProcessProjection` 在 `ChatMessagesPane` 渲染时才算出。若窗口 hook 在渲染前就要对齐，需由数据层（ranges + turn 分界）或投影层先提供边界表，否则只能「扩窗后再被投影纠正」，容易出现一帧截断 run。建议在阶段 3 的窗口模型里显式带 `turnBoundaries`。

### Codex

> [!IMPORTANT] **§3.2 的 underfilled 补齐允许“每个手势周期最多 N 页（建议 3）”，与 §2.4、00 §1.3/§P3、05 §4 的“每个手势最多 1 页”冲突。**
> 建议定义两个不同的预算：正常翻页 1 页/手势；首次打开或连续 underfilled 时用“补齐到可滚动”的独立预算，并在验收里分别断言，否则测试无法同时通过。

> [!WARNING] **`gestureActive` 的生命周期只覆盖了触摸，wheel 与惯性没有闭合。**
> `gestureActive` 被定义为“手指在玻璃上”，但 §2.2 的 `USER_GESTURE_START` 又包含 wheel；wheel 没有天然的 end 事件，桌面端无法知道手势何时结束。更严重的是 `touchend` 只结束触摸，不结束惯性；§2.4 要求“惯性期间不写自动帧”，但状态机没有 `coasting` 事实，`touchend` 后 follow 仍可能在惯性 scroll 中写。建议补 `WHEEL_IDLE`（debounce）与 `COASTING/READER_SCROLL_ACTIVE`（基于最后 scroll 采样 + 时间窗）两个事实，或用统一的 `lastReaderInputAt` 门禁，并加“快速上滑后松手，惯性期间零程序写”用例。

> [!WARNING] **§2.3 的唯一入口只有 `target:number`，但 W5/W10/W11/W12 目前是 smooth 的 `scrollIntoView`。**
> 具体见 `useChatSessionState.ts:2223/2561`、`UserMessageStickyHeader.tsx:126`、`CollapsibleUserMessage.tsx:99`。阶段 1“行为不变”无法用这个签名实现：改成直接写 `scrollTop` 会失去平滑，保留 smooth 又会绕过网关和 provenance ring，动画中间帧还会被当成用户输入。建议网关增加 `mode` 并把整个 smooth 动画视为一次 generation 持有，或明确阶段 1 只收编直写 writer，W5/W10-W12 延到阶段 5 的 settle 控制器。

> [!WARNING] **`generation` 在每次状态转移 +1，但 W9 `LazyMessageRow.payAnchorCorrection` 是异步微任务/观察器回调。**
> 它常在一次状态转移之后才执行。若严格校验 generation，合法的 lazy 行补偿会被拒绝，表现为扩窗后锚点漂移；若不校验，又会出现旧补偿写新状态。建议给 W9 单独绑定“行/窗口 token”而不是全局 generation，或规定状态转移时取消并重发待支付的补偿。

> [!NOTE] **§4.2 的“窗口起点对齐 Turn”在超大 Turn 下没有 fallback。**
> 阶段 5 的 seek 窗口在超大 Turn 下可能返回 `partial.older=true`，Turn 起点本身不在已加载数组里，`startIndex` 无法回退到该 Turn 的第一个成员。建议明确：保留 partial 标记，窗口起点停在当前已加载首行，并禁止把它当作完整 Turn 参与折叠/导出；补一条“超大 Turn seek 窗口 + 自动扩窗”用例。
