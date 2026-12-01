# CloudCLI 会话加载重构 — 对齐纪要与方案输入

- 状态：对齐完成，待团队分析细化（v0.1）
- 日期：2026-12-01
- 范围：长会话的打开、向上分页、滚动位置与跟随、跳转
- 关联文档：
  - [消息存储与懒加载](../architecture/04-message-store-and-lazy-loading.md)
  - [滚动](../architecture/05-scrolling.md)
  - [工具视图与折叠](../architecture/06-tool-view.md)
  - [ADR-0002 过程叙述折叠](../adr/0002-fold-intermediate-prose-into-local-process-stages.md)（已被 0003 取代）
  - [ADR-0003 单 Turn 合并为一个 Process Run](../adr/0003-merge-turn-process-into-one-run.md)

---

## 1. 背景

CloudCLI 的会话加载链路（分页、滚动恢复、贴底跟随、跳转）长期存在体验问题和零散 bug。paseo（getpaseo/paseo）用另一套架构解决了同类问题：游标时间线、双向窗口、本地持久副本、虚拟化、状态机化的分页与滚动。本次重构以 paseo 为参考，但不整包照搬——两者的数据来源不同（paseo 自建 daemon timeline store，CloudCLI 读外部 provider 的 JSONL/SQLite），所以先建坐标系、再改行为。

## 2. 目标与非目标

### 目标

1. 长会话打开稳定：不出现"停在半路""先跳后跳""等了很久才出现"。
2. 向上滑动分页稳定：不跳动、不重复、不丢消息；到底部可继续下滑。
3. 贴底跟随可靠：用户没滚走时始终跟随；用户滚走后不被拽回；回到底部能恢复跟随。
4. 跳转准确：搜索命中、侧栏唤起、会话内定位任意消息都能落到目标。
5. 移动端（iOS App）与桌面 Chrome 同等可用。

### 非目标

- 会话列表分页、侧边栏交互。
- 实时流式渲染协议（stream_delta 合并等），除非分页重构必须触及。
- Provider 适配层（各 provider 的 history reader 重写）。
- 跨会话深链（`/session/:id?message=` 之类）本次不纳入。
- 视觉改版。

## 3. 已确认约束（用户已拍板）

| 项 | 结论 |
| --- | --- |
| 后端协议 | **可以改**。允许修改 `provider.routes.ts`、`sessions.service.ts` 及分页服务。 |
| Load all | **保留**。语义建议见 §7.1。 |
| 移动端 | **同等重要**。iOS App 是 Capacitor 薄壳 + WKWebView，加载同源 Web 前端，滚动行为等同 iOS WebKit。 |
| 执行过程折叠 | **保留**。正文直接展示，thinking / tool call / 进度收缩进"执行中 / 执行过程"（ADR-0003 的 Process Run），包括折叠状态跨 unmount 保留、折叠引起的高度变化补偿、流式期间自动折叠、跳转/搜索时展开目标。 |
| iOS 补丁 | **按行为保留，实现允许重写**。每条行为要翻译成可复现用例。 |
| 跨会话深链 | **不纳入**。 |
| 代码结构 | **允许**拆分 `useChatSessionState.ts`（现 2610 行）、修改 `ChatMessagesPane` 内部 props，对外行为不变。 |
| 测试 | **允许**改写绑定实现细节的测试，保留行为断言。 |
| 规模 | 单会话"上千条消息"，源文件大小用户预估约 100 MB（**待实测**，见 §5.4）。 |
| 端 | Chrome 桌面 + iOS App（WKWebView）。 |

## 4. 验收症状清单（用户确认"都见过"）

重构完成后，以下每一类都要有可复现用例，且能自动化或半自动化验证：

1. 向上翻页时**跳动**（内容在眼前位移）。
2. 向上翻页时**重复**（同一行出现两次）或**丢失**（中间某段不出现）。
3. 打开长会话**停在半路**（不在底部，或底部内容被裁掉）。
4. **贴底跟随失效**：流式回答时不再跟随；或用户已滚走仍被拽回底部。
5. **iOS 回弹后连翻多页**（一次手势触发多页，视口被甩到很远）。
6. **跳转不准**：搜索命中定位偏移、落到相邻消息、或完全没有滚动。
7. **Load all 卡顿**（长会话点击后长时间无响应）。
8. **首屏慢**：打开长会话等待过久（尤其刷新页面后无缓存时）。

> 注：第 6 条中的"搜索命中跳转"在现有实现里已经走 `pageMode=turns` 的 seek 窗口与 `searchTargetLocator`（见 04 文档），不是完全的空白；但缺少服务端 prompt 目录与落点 settle。

## 5. 现状基线

### 5.1 数据与分页：两套模型并存

- **rows（tail-offset）**：`offset: 0` 是最新页，`offset: N` 表示"距末尾 N 行之前"；`sliceTailPage` 是唯一定义。
- **turns（字节预算 + 快照游标）**：`pageMode=turns`，`byteBudget` 控制每个 Turn 页大小，`cursor` 是 base64 快照（`snapshotTotal + snapshotVersion + direction + boundary`），续页时重新哈希前缀，重写/截断返回 `STALE_HISTORY_CURSOR`。
- 打开会话与向上翻页已使用 turns；尾部刷新、load all、导出仍走 rows/limit。
- 前端为 rows 模式写了完整的补偿：`findLatestPageOverlapLength`、`planLatestPageBridge`、`mergeOlderServerPage`、`isOlderPageShifted`、`STALE_HISTORY_CURSOR` 重试。

**问题**：两套语义并存意味着两套边界条件、两套测试、两套失败模式；每次新增 provider 或修一个 bug 都要同时考虑两侧。

### 5.2 三个窗口叠加

| 窗口 | 位置 | 当前机制 |
| --- | --- | --- |
| 服务端页 | `sessions.service.ts` | 全量解析缓存（256 MB / 8 条）后切片 |
| 客户端 store | `useSessionStore.ts` | `serverMessages`（已取页）+ `realtimeMessages`，合并为 `merged` |
| 渲染窗口 | `useChatSessionState.ts` | `visibleMessageCount`（初始 100）的尾部切片 |
| DOM 挂载 | `ChatMessagesPane.tsx` + `useLazyRowObserver.ts` | 每行 ±1200px 内挂载内容，其余为占位 |

**问题**：一次"向上翻页"要同时推进四个窗口，任一窗口的时序错位都表现为跳动或重复。

### 5.3 滚动：六个 writer，没有状态机

`scrollTop` 有六个写入者（`scrollToBottom`、prepend restore、tab 激活恢复、初始 settle 循环、搜索跳转、底部边缘补偿），靠 `isUserScrolledUp` + 五个 claim ref 协调（`pendingInitialScrollRef`、`pendingScrollRestoreRef`、`searchScrollActiveRef`、`topLoadLockRef`、`wasNearTopRef`）。

**问题**：这是长期 bug 修复（iOS 橡皮筋、流式跟随、prepend 跳动）累积出来的结果，行为正确但难以推理、难以验证、难以增量修改。`05-scrolling.md` 已明确写过"没有 scroll controller 和状态机"。

### 5.4 渲染与内存

- 不虚拟化：`visibleMessages` 尾部切片 + `LazyMessageRow` 懒挂载 + `content-visibility: auto`。
- 现有实测（04 文档）：942 条渲染消息 / 13 MB JSONL 时，load all 约 1.3 s；29k 行 fixture 下 tab 约 112 MB（只挂载几十行）。
- 用户预估单会话上千条消息、源文件约 100 MB，**需要用真实 transcript 实测**（消息条数、源文件字节、`merged` 内存、iOS WKWebView 峰值）。

**问题**：100 MB 级源文件下，服务端全量解析虽被缓存，冷启动仍要整体解析；客户端若执行 load all 后全量进内存，WKWebView 有崩溃风险。

### 5.5 跳转

- 侧栏搜索命中：`fetchFromServer(pageMode=turns, seek)` 打开命中所在 Turn 窗口，`searchTargetLocator` 在已加载数据中按 snippet → 时间戳定位，`scrollIntoView` + 20 次重试。
- 会话内 reveal：扩大 `visibleMessageCount`，时间戳最近匹配，10 帧重试。
- 缺失：服务端 prompt 目录（哪些 user prompt、各自位置）、按位置定向取窗并保留已加载窗口、落点逐帧 settle。

### 5.6 客户端缓存

没有 transcript 持久缓存（localStorage 仅存 composer 草稿等）。刷新页面后打开长会话必须重新网络请求。

## 6. 必须保留的不变量

以下来自 04/05/06 三篇架构文档，是现有行为契约。重构可以换实现，但不能破坏这些性质：

1. **两条数据路径分离**：`serverMessages`（REST）与 `realtimeMessages`（WebSocket）保持独立数组，合并才是渲染列表；不可提前 eager merge。
2. **持久 transcript 是事实源**：实时行只是覆盖层，run 结束后与 REST 对齐并裁剪。
3. **每个 run 恰好一个 `complete`**；`error` 不是终态。
4. **唯一滚动容器**；组件层不读写 `scrollTop`。
5. **用户意图优先**：用户滚走后，任何自动跟随/滚动恢复都不能动视口；用户回到底部后恢复跟随。
6. **prepend 不移动读者**：用锚点行恢复，不用纯 `scrollHeight` 差值兜底（兜底只能作为锚点丢失时的降级）。
7. **行 unmount 不改几何**：lazy 行先测量再卸载，占位高度等于实测高度；隐藏 tab 的零尺寸 rect 不能触发卸载。
8. **搜索跳转不跟随到另一个会话**；跨会话必须取消重试。
9. **隐藏 tab 不发请求**；激活时最多补一次。
10. **iOS 橡皮筋期间手指拥有视口**，自动跟随不得写入。
11. **Process Run 折叠**：正文直接展示；普通过程折叠为一个 run；关注态内容保持可见；搜索/导出展开全部叙述；折叠状态在本会话内保留（ADR-0003）。
12. **导出拿到完整数组**，不依赖 DOM；`content-visibility` 在导出中覆盖为可见。

## 7. 关键设计决策（草案）

### 7.1 Load all 的语义

**建议：数据全量 + 渲染窗口化，DOM 不做全量挂载。**

理由：

- 100 MB 级 transcript 全量渲染到 DOM 在 Chrome 会长时间主线程阻塞，在 WKWebView 更可能触发内存崩溃。
- Load all 的真实需求是"拿到全部数据"，用途是导出、全文搜索、跨消息复制；DOM 全量只覆盖"Ctrl+A 全选正文"这一种场景。
- 现有架构已经证明"数据全量 + 只挂载视口附近"可行（112 MB vs 1 GB 的实测）。

落地建议：

- `loadAllMessages` 改为"拉完全部分页，解除分页上限"，`visibleMessageCount` 不再设为 `Infinity`（或保留 Infinity 但渲染层做窗口化）。
- 增加显式的"导出完整会话"入口（已有 `loadFullTranscript`），覆盖需要完整文件的场景。
- 对超大会话（阈值待实测，初定源文件 > 50 MB 或 > 5000 行）在 Load all 前提示耗时，并在 iOS 上走同一路径但限制并发解析。
- **需要用户最终确认**：是否接受"Load all 后 DOM 上不是全部行"（Ctrl+A 选不到全部）。如果不接受，只能保留"全量挂载"并接受内存代价，或提供"进入全量模式"的显式开关。

### 7.2 游标模型

**建议：在服务端建立一个统一、稳定的投影游标，取代 rows 的 offset 作为唯一分页坐标。**

- 保留现有 `snapshotVersion` 与 Turn 边界语义，扩展为 `{ epoch, seqRange }` 或等价的可比较位置。
- 所有分页方向（tail / older / newer / seek）都基于游标，不再依赖"距末尾 N 行"。
- 服务端返回 `hasOlder / hasNewer / startCursor / endCursor`，客户端不再猜。
- 文件被外部追加时游标仍有效；重写/截断时返回明确的 stale 信号，由客户端重新取快照。
- rows 模式保留为兼容层（load all / 导出），但前端主链路只走游标。

**待分析**：provider 的 history reader 目前是"整份解析后切片"，要建立 seq 需要在解析结果上打稳定序号（而不是依赖 provider 的 id）。是否需要在服务端持久化索引文件以支撑 100 MB 冷启动，由后端分析给出结论。

### 7.3 渲染与虚拟化

**建议：先做"窗口自动扩张 + 状态机"，虚拟化作为独立阶段评估，不阻塞前两个阶段。**

- 把 `visibleMessageCount` 的扩张从"手动 load earlier / 搜索跳转"扩展到"向上滚动自动扩窗"。
- 虚拟化需要重新审视 04 文档 §"Why the transcript is not virtualized" 的六条理由：DOM 依赖（anchor、搜索、复制）、Ctrl+F、key 稳定性、实测负载、依赖引入。
- 如果做虚拟化，参考 paseo 的 `web-virtualization.ts` + `reading-anchor.ts` + TanStack Virtual，但必须先补齐稳定 key（`getIntrinsicMessageKey` 目前依赖窗口内出现次数）。
- 折叠机制（Process Run）与虚拟化耦合：折叠状态按 Turn 保存，虚拟化卸载/重挂载不能丢状态。

### 7.4 客户端缓存

**建议：可选阶段。** 只缓存"最近 N 页 + 游标"，用 IndexedDB，按会话 LRU，设字节上限；会话文件变了就用游标/版本校验失效。iOS WKWebView 的 IndexedDB 可用但配额有限，需要实测。

### 7.5 迁移策略

**建议：双轨 + 特性开关。**

1. 后端先同时支持旧 rows 与新游标接口，前端主链路切换到新接口，旧接口只留给 load all/导出/兼容。
2. 新滚动与分页逻辑放在独立 hook/模块，用开关切到旧实现，便于逐步验收与回滚。
3. 每阶段结束更新 04/05 文档，避免文档与代码再次脱节。

## 8. paseo → CloudCLI 映射

| paseo | CloudCLI 对应物 | 可借鉴程度 |
| --- | --- | --- |
| `epoch + seq` 游标、`wholeTurns` | 现有 turn cursor + snapshotVersion 的扩展 | 高，需后端先建 |
| `mergeWindow` + `retainedRanges` | 现有 `mergeOlderServerPage` 的窗口化改造 | 高 |
| `history-start-pagination` 状态机（96px、settling、超时、underfilled） | `handleScroll` 顶部分页 + `topLoadLock` | 高 |
| `reading-anchor` | `captureScrollRestoreState` + anchor/prepend restore | 高（抽象更清晰） |
| `bottom-anchor-controller`（sticky/detached、验证重试） | `isUserScrolledUp` + 六个 writer | 中，需保留 iOS 行为 |
| `web-virtualization` + 高度估算 | `LazyMessageRow` + `useLazyRowObserver` | 中，成本高 |
| `replica-cache`（IndexedDB/SQLite） | 无 | 中，可选 |
| `list_prompts` + `prompt jump` + settle | 侧栏搜索 seek + `revealMessage` | 高 |
| 跨会话深链 | 本次不纳入 | — |

## 9. 分阶段路线（草案，待团队细化）

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| 0 | 基线与可观测：用真实长会话记录症状、耗时、内存；把 7 类症状写成用例 | 症状全部可复现，有基线数据 |
| 1 | 后端统一游标 + 窗口读取 + 大文件冷启动方案 | 新旧接口对同一会话返回一致内容；游标在追加/重写下行为正确 |
| 2 | 前端 store 游标化，移除 rows 主链路的 overlap/bridge 补偿 | 分页结果与旧实现一致；重复/丢消息用例通过 |
| 3 | 加载状态机 + 自动扩窗 + underfilled 补齐 + 顶部分页 | 向上翻页不跳、不重复；insufficient 内容自动补齐 |
| 4 | 跳转：prompt 索引 + 定向取窗 + 落点 settle | 搜索/侧栏/会话内定位全部准确 |
| 5 | 虚拟化评估与实现（可选） | 长会话 DOM 数量受控；Ctrl+F/复制/锚点不回退 |
| 6 | 客户端缓存（可选，可与 1 并行） | 刷新后打开长会话秒开；缓存失效正确 |

## 10. 风险与回滚

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 服务端游标化改动 provider 读取路径 | 所有会话的打开/翻页都可能回归 | 双轨接口 + 新旧对拍测试；按 provider 灰度 |
| 100 MB 文件冷启动解析 | 首次打开仍然慢 | 持久索引文件 / 增量解析；缓存上限与淘汰策略 |
| 虚拟化破坏 DOM 依赖 | 搜索跳转、复制、锚点、导出 | 先做无虚拟化的阶段 3，虚拟化单独开关与回滚 |
| iOS WKWebView 内存 | load all / 大历史崩溃 | 数据全量 + 窗口渲染；iOS 单独上限与提示 |
| 折叠状态在窗口化/虚拟化下丢失 | 用户选择被重置 | 折叠状态按 Turn/消息 key 存于会话级 store，不进 DOM |
| 重构周期长、文档再脱节 | 维护成本 | 每阶段更新 04/05/06；开关默认旧实现，验收后切换 |

## 11. 待团队分析的问题

1. **后端**：如何在不重写各 provider reader 的前提下建立稳定 seq？是否需要持久索引？100 MB 冷启动的可行方案与成本？
2. **前端数据层**：游标化后 `useSessionStore` 的槽位状态、realtime 合并、run 结束对齐如何改造？rows 兼容层保留哪些调用方？
3. **滚动/渲染**：状态机如何与现有六个 writer、iOS 行为、Process Run 折叠共存？自动扩窗与 underfilled 补齐的触发条件？
4. **跳转**：prompt 索引放服务端还是客户端？定向取窗如何与现有 turn 窗口合并？settle 如何与折叠/图片加载共存？
5. **验收**：7 类症状如何转成可自动化用例？现有测试哪些必须保留行为、哪些可随实现重写？
