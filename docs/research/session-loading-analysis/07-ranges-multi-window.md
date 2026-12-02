# 07 · `ranges[]` 多段窗口改动评估

- 日期：2026-12-02
- 范围：前端会话 store 的「单连续窗口」改为「多段窗口」，以及与之绑定的 6b 多段合并（M）
- 结论：**暂不做**。真要做也是先做「窗口快照缓存」，不建议直接改 `ranges[]`。理由见 §4。

## 1. 现状：单窗口是被大量函数共同假设的前提

槽位只持有一个连续数组加一组双向游标（`useSessionStore.ts` 的 `SessionSlot`）：

- `serverMessages`：服务端持久化行，永远连续；
- `merged = server + realtime`：渲染唯一来源（`getMessages()` 返回它）；
- `turnPageInfo`：这一个窗口的 `nextCursor` / `newerCursor` / `startSeq` / `endSeq`；
- `readLoadedRange(slot)`：把上述字段读成一个 `{hasOlder, hasNewer, startSeq, endSeq}`。

也就是说，协议层已经能表达「一段范围」（cursor 页带 `startSeq/endSeq`），**store 层没有**：槽位里没有任何「第二段」的位置，所有合并操作都默认「新页和旧窗口首尾相接或重叠」。

依赖连续性的位置（`src/modules/chat/utils/sessionMessagePagination.ts`、`useSessionStore.ts`）：

| 函数 | 它假设的事 | 多段下会怎样 |
|------|-----------|--------------|
| `findLatestPageOverlapLength` | 尾部页与缓存后缀按行身份重叠 | 只好与「最后一段」比较，但中间段的洞看不见 |
| `mergeLatestServerPage` | 重叠后拼成**一个**数组 | 需要按段替换，而不是整体切片 |
| `mergeOlderServerPage` | 更老的页拼在**当前数组**前面 | 只能拼到「第一段」前；若第一段之前已有洞，仍要保留 |
| `mergeCaughtUpTail` | `tailStartSeq ≤ windowEndSeq` 才拼接，否则**拒绝**拼洞 | 这条「不许拼洞」的守卫正是多段要取消的前提 |
| `planLatestPageBridge` / `isOlderPageShifted` / `olderPagePrecedesCachedHistory` | 用「缓存尾/缓存头」的单一边界判断 | 每个边界都要变成「段边界」 |
| `pruneRealtimeSupersededByServer` | 在整份 server 数组里找同 id | 需要逐段判定，且 realtime 行要落到正确段 |
| `computeMerged` | 两个数组归并成一个 | 需要按住 `rowSeq` 把 realtime 行插进对应段 |
| `truncateAt` | `slice(0, cutIndex)` 砍掉一份数组的尾部 | 只能算「当前读者所在段」；洞之后的段全部失效，策略要重新定义 |

渲染侧同样没有「洞」的概念：

- `projectTranscriptTurns`（`utils/transcriptProjection.ts`）顺序扫描数组，遇到非 user 行会生成一个 `partial` turn。两段直接拼接时，第二段开头的 assistant 行会被当成**第一段最后一个 turn 的延续**，两段被投影成同一个 turn。
- `groupConsecutiveTools` 同理：前一段结尾的工具批和后一段开头的工具批会被并成一个折叠组。
- `hasNewerMessages` 目前只参与 `ChatInterface` 的 `wholeTranscriptLoaded`（导出/分享完整性），**没有任何「下方还有内容」的可视提示**。多段窗口至少需要新增「段间洞」的行级或条级表示，否则读者看到的是一段内容直接跳到另一段，没有任何「这里断了」的信号。
- 滚动锚点、懒挂载估高（`LazyMessageRow`、`transcriptWindow`、`anchorSettle`）都以「数组前缀变化 = 上方插入」为前提。段内插入、段间插入、段被替换是三种不同的几何事件，现有 restore 逻辑只有一种。

## 2. 多段窗口要改的点

1. **数据模型**：槽位从 `serverMessages + turnPageInfo` 变成 `ranges[] + 全局 total/lineage/headVersion`，每段自带双向游标。`merged` 要么是「段 + 洞标记」的联合数组，要么保留二维结构、在投影前摊平并标记边界。
2. **分页入口**：`fetchMore` / `fetchNewer` / `refreshLatestSlotFromServer` / `refreshCursorSlotFromServer` 全部要回答「这条新页属于哪一段、与哪段相邻、是否与某段重叠」。
3. **seek**：现在 seek 是**替换**整窗（`useChatSessionState` 的搜索 effect 直接 `fetchFromServer({pageMode:'turns', seek})`）。多段之后要改成「合并或新增一段」，这正是 6b 的 M 项；M 只能在 ranges 存在后才有意义。
4. **realtime / truncate**：realtime 行要按 `rowSeq`/时间落到具体段；`truncateAt` 要决定「只砍当前段」还是「砍当前段并丢弃其后所有段」。
5. **渲染身份**：turn 投影、process run、工具分组都必须把「段边界」当成隐式的 turn 边界，否则两段会被折叠身份合并。
6. **可达性**：段间洞要能点开（加载中间那段），否则读者遇到洞只能靠「回到底部」或搜索绕过。

改动量集中在 2–5，都是现有滚动问题的重灾区（见 `20260920-01-翻页滚动锚定漂移`、`20261113-03-翻历史闪跳三处根因` 两次复盘的结论：锚点时机与高度估算才是漂移来源）。多段窗口会同时改变「插入位置」的判定，属于同一类风险。

## 3. 收益核算

- 省的是**往返重拉**：搜索/大纲来回跳、对比会话两处、从命中返回尾部。当前每次 seek 替换窗口，回去一次就重发一次请求。
- **不省服务端 IO**：01 文档实测两个客户端（dsh/cloudcli）都是服务端全量读后内存切片，分页只省网络与客户端解析。
- 单次 seek 的成本 = 一个 256KB 页（默认 `byteBudget`）+ 客户端重新归并。多段窗口要把「省下这一次」换来「每个合并/prune/锚点函数都变复杂」，收益与风险不成比例。
- 频率没有数据支撑：没有埋点统计「同一会话内短时间多次 seek」。在拿到这个数之前，不值得为它改核心不变式。

## 4. 替代方案（推荐）

### A. 单窗口 + 窗口快照缓存（推荐的下一步，如果要做）

保留「槽位永远只有一个连续窗口」这个不变式，只在**替换窗口之前**把旧窗口快照进一个小 LRU：

- key：seek 目标的稳定标识（`seq` 优先，其次 `transcriptAnchorId`/`timestamp`/`snippet`），否则用「无 seek 的尾窗」；
- 值：`{serverMessages, turnPageInfo, total, hasMore, offset, turnPageByteBudget, lineage, headVersion, fetchedAt}`；
- 命中：直接装回槽位并走现有落点循环，无需网络；
- 校验：`lineage` 不同直接丢弃；`headVersion` 变了先装回、再后台走一次现有的 `refreshLatestFromServer` / `refreshCursorSlotFromServer`（两者都只做有界的尾部对账，不会整窗重拉）；
- 上限：每会话 2–3 个窗口、每个 ≤ 一个 `byteBudget` 页，内存可控；会话删除/清空时一并丢弃。

它给到多段窗口 80% 的体验收益（「回到刚才那里」是秒开的），而 0 行改动碰到 §1 的合并函数与渲染身份。风险只剩「快照过期」，而且现有对账函数已经会拒绝「拼洞」。

### B. 什么都不做，等真实诉求

如果「来回跳」不是高频操作，把这一项继续留在 backlog，比引入多段窗口更划算。

## 5. 如果坚持做 ranges：分阶段与验收

每阶段独立可回滚，前一阶段不通过不进下一阶段。

1. **S1 数据模型 + 纯投影**：`ranges[]` + `mergeRanges`/`findRangeFor` 纯函数；不接 UI。验收：任意序列（加载更早、加载更新、seek、refresh、truncate）之后，段按 `rowSeq` 排序、段内无洞、段间不重叠；用现有 `sessionMessagePagination` 的用例逐条改写成段级断言。
2. **S2 渲染边界**：turn 投影、process run、工具分组把段边界当 turn 边界；新增段间洞的可视标记。验收：构造两段拼在同一个 tool run 两侧的会话，折叠组不得合并；截图确认洞可见、可点击加载。
3. **S3 seek 合并（6b M）**：新页与既有段重叠或相邻时合并，否则新增段。验收：`seekSeq` 命中、`seekBeforeTurns/AfterTurns` 参数下，段数与 `partial.older/newer` 一致。
4. **S4 realtime / prune / 锚点 / truncate**：realtime 行按 `rowSeq` 落段；`truncateAt` 定义清楚「砍段及之后」；锚点按消息 key 而不是下标。验收：重跑 `transcriptScrollOwnership`、翻页锚定、闪跳三处复盘的回归脚本，逐项对数字。

S4 的工作量与风险最大，也是唯一会动到滚动所有权的地方。

## 6. 需要拍板的问题

1. 「在同一会话里来回跳」是不是真实高频场景？有没有可以随手拿到的使用证据（搜索日志、用户反馈）？
2. 如果不做 ranges，是否接受窗口快照缓存（§4A）作为折中？它不改协议、不改 store 不变式。
3. 6b 的 M 项是否随 ranges 一起无限期后置？（M 依赖 ranges，单独做没有意义。）
