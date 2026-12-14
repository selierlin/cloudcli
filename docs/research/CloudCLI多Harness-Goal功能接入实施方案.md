# CloudCLI 多 Harness Goal 功能接入实施方案（评审稿）

- 状态：待评审
- 日期：2026-12-14
- 范围：`server/`（后端）、`src/`（前端）
- 目标读者：参与批阅的 AI / 工程师
- 决策背景：用户希望把 Goal（会话级持续目标）能力做成 harness 无关的统一功能，先接 Claude，再按同一套模型接 Codex、TRAE；DSH 暂不支持。

---

## 0. 先澄清两个容易混淆的功能

在讨论 Goal 之前，先把「侧边提问」相关的两个东西分开，避免方案评审时把需求对错位。

| | 快捷侧问（side question） | 侧聊抽屉（btw drawer） |
| --- | --- | --- |
| 入口 | `/btw`、Alt/Option+Enter、发送菜单「侧问」 | 消息菜单「从此处侧边提问」 |
| 协议 | `chat.side_question` 帧 | 基于 `btw.service` + `provider.fork` 的隐藏 fork 会话 |
| 权限 | **只读**，单问单答，不触碰主会话 | **继承主会话全部权限/工具/模型**，可连续对话、可提升为主会话 |
| 能力位 | `supportsSideQuestions` | `supportsSessionForking` |
| DSH 现状 | 未开（`supportsSideQuestions: false`） | 已可用（走 DSH fork） |

结论：

- 用户口语里的「侧边提问」通常指**快捷侧问**。
- 真正「继承主会话全部权限」的是 **btw 抽屉**。
- 这两个功能都已有实现，本方案不修改它们；本方案只新增 Goal。

---

## 1. 背景与目标

### 1.1 背景

Goal 是主流 harness 正在收敛的一种能力：用户给会话设定一个**可判定的完成条件**，agent 在每轮结束后自检，未完成就继续下一轮，直到完成、暂停或清除。Claude、Codex、TRAE 都已经在各自协议里提供了原生实现，但三家协议形状不同：

- Claude 走 SDK 的 `active_goal` 消息与 `/goal` 命令；
- Codex 走 app-server 的 `thread/goal/*` 方法；
- TRAE 走 ACP 扩展 `_session/goal`，状态通过 `session_info_update._meta.goal` 推送；
- DSH 的 ACP 桥没有暴露 goal 方法。

CloudCLI 目前没有 Goal 的统一入口、状态模型和 UI。每个 harness 的协议细节如果直接散落在前端或 websocket 层，会重复实现并很快分叉。

### 1.2 目标

1. 定义一套 harness 无关的 Goal 领域模型、能力位和 WebSocket 协议。
2. 先接入 Claude，保证可用、可观测、可恢复。
3. 用同一套模型接入 Codex 与 TRAE，不要求三家能力完全对齐（暂停/预算允许按能力位裁剪）。
4. 前端只依赖能力位渲染，不出现 `provider === 'claude'` 之类的分支。
5. 方案可被其他 AI 逐条批阅：事实与假设分开，待验证项显式列出。

### 1.3 非目标

- 不做跨会话/跨项目的全局目标池。
- 不做自定义调度器（不是 scheduled tasks 的替代品）。
- 不强行给 DSH 造 Goal；DSH 保持 `supportsGoal: false`。
- 不在本期做 Goal 的历史版本、审计日志、多人协作。
- 不修改快捷侧问与 btw 抽屉的权限模型。

---

## 2. 术语与统一模型

### 2.1 什么是 Goal

Goal 指一个**会话级、单实例、可暂停**的持续目标：

- 用户输入一句完成条件（objective），例如「修到 `npm test` 全绿」。
- Harness 在每轮结束时判断条件是否满足；未满足则继续。
- 同一会话同一时间最多一个 goal；再次设置会替换旧 goal（与 Claude/Codex 行为一致）。
- Goal 不是普通消息：它不进入对话上下文作为用户消息（具体是否留痕取决于 harness，见 §3 待验证项）。

### 2.2 统一状态模型 `GoalSnapshot`

纯类型建议放在根目录 `shared/contracts/goal.ts`（前后端通过 `@shared/*` 共用）；若不想新增目录，则按现有 `SideQuestion` 的先例在 `server/shared/types.ts` 与 `src/shared/types.ts` **各写一份**，不要假设前端能 import 后端类型。

```ts
// 'cleared' 不是快照状态：清除只以事件形式出现（见 GoalEvent.phase）。
export type GoalStatus = 'active' | 'paused' | 'completed';

export type GoalSnapshot = {
  /** 应用会话 id。 */
  sessionId: string;
  /** 由服务层按会话行补全，runtime 不负责填。 */
  provider: LLMProvider;
  /** 用户设定的完成条件。 */
  objective: string;
  status: GoalStatus;
  /** 仅支持预算的 harness 有值；单位由 provider 定义，UI 只做展示。 */
  tokenBudget: number | null;
  tokensUsed: number | null;
  timeUsedSeconds: number | null;
  /** Claude 的轮次计数；其余 provider 为 null。 */
  iterations: number | null;
  /** 最近一次判定原因，Claude 有 `last_reason`；其余为 null。 */
  lastReason: string | null;
  /** ISO 时间；provider 未提供时为 null。 */
  createdAt: string | null;
  updatedAt: string | null;
  /**
   * 镜像是否可能过期。Claude 没有独立的 get 接口，服务重启或离线期间
   * 达成/清除后，只能把旧镜像标成 stale 供 UI 提示，不能当成实时状态。
   */
  stale?: boolean;
};
```

说明：

- 清除用事件表达：`GoalEvent.phase: 'cleared'` + `goal: null`；快照永远不会是 `cleared`。
- **Claude 无法区分「达成」与「清除」**：SDK 注释明确写的是 “reports met (clears) … value is null when the goal is cleared”。因此 Claude 侧不能声称上报 `completed`；前端对 Claude 的 `value: null` 显示「目标已结束」，不要写死“已完成”。
- Claude 没有实时用量：`tokensUsed` / `timeUsedSeconds` 恒为 null，只有 `iterations` 与 `lastReason` 可读；字段注释需如实说明。
- 时间戳必须先归一成毫秒再转 ISO：TRAE 给毫秒，Codex 的 `createdAt` 可能是未填充的 `0`（视为 null），Claude 的 `set_at` 单位待验证。

### 2.3 与相邻概念的区别

| 概念 | 生命周期 | 是否自动续跑 | 与 Goal 的关系 |
| --- | --- | --- | --- |
| 普通消息 | 单轮 | 否 | Goal 的每一轮由 harness 内部触发 |
| 定时任务 | 按计划触发新回合 | 是（按 cron） | 独立功能，不复用 |
| 自动继续（若存在） | 单会话 | 是 | Goal 的一种特例，不单独建模 |
| 后台任务 | 单轮内的异步工具 | 否 | Goal 可能等待后台任务 |

---

## 3. 各 Harness 协议事实（探针结论）

以下「已实测」表示本机对该版本真实二进制/库做过请求验证；「待验证」表示协议表面存在，但 CloudCLI 的接入路径尚未跑通。

### 3.1 Claude Agent SDK 0.3.311

**已实测/已确认：**

- `sdk.d.ts:3658` 定义 `SDKActiveGoalMessage`：

```ts
{
  type: 'active_goal';
  value: {
    condition: string;
    iterations: number;
    set_at: number;
    tokens_at_start: number;
    last_reason?: string;
  } | null;
  uuid: string;
  session_id: string;
}
```

- 用户通过 `/goal <condition>` 设置，`/goal clear` 清除。
- 同一时间只有一个 stop-check goal；新 goal 替换旧 goal。
- Claude 自身不能清除 goal（`/goal clear` 之外没有工具能清）。
- 内置工具含 `ProposeGoal`，agent 可以「提议」目标，但提议不等于设置。
- 没有 pause/resume。
- **`value: null` 同时表示「目标达成（自动清除）」和「用户主动清除」**。SDK 注释原文：`reports met (clears) … value is null when the goal is cleared`。所以 Claude 侧无法上报 `completed`。
- `active_goal` **已经在** `KNOWN_CLAUDE_SDK_MESSAGE_TYPES` 里（`claude-runtime.provider.ts:84`），不会落入 `reportUnknownProviderEvent`；现状是它被静默吞掉，缺的是消息循环里的拦截与映射，不是“加入已知类型”。

**待验证（Claude 接入的关键 spike）：**

1. 通过现有 SDK `query()` 的 prompt 流发送字符串 `/goal ...`，CLI 是否把它当斜杠命令执行，而不是当普通用户消息。
2. 执行后是否立即产生 `active_goal` 消息，且是否同时自动开始一个 turn（探针需要在真实 CLI 上抓流）。
3. 活动 turn 中通过 `steerIntoTurn`（priority `next` 的普通用户消息）发送 `/goal ...`，CLI 是否仍按斜杠命令解析——这是与 Q1 不同的路径，必须单独验证。
4. 设置的 `/goal` 是否会进入会话 transcript；如果会，前端是否需要隐藏这条用户消息。
5. `set_at` 的时间单位（秒还是毫秒），以及 `iterations` 是否每次 stop-check 都重发。

**对设计的直接影响：**

- Claude 的 `set` 很可能需要**启动一次 query**，因此与「空闲会话直接控制」不同，需要考虑 run 生命周期（见 §5.7）。
- Claude 没有 pause/resume/预算，能力位需要如实置 false。

### 3.2 Codex app-server 0.173.0

**已实测：**

| 方法 | 参数 | 结果 |
| --- | --- | --- |
| `thread/goal/set` | `{ threadId, objective }` | `{ goal: { threadId, objective, status: 'active', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt, updatedAt } }` |
| `thread/goal/set` | `{ threadId, status: 'paused' }` | goal 变为 `paused` |
| `thread/goal/set` | `{ threadId, status: 'active' }` | goal 变为 `active` |
| `thread/goal/get` | `{ threadId }` | `{ goal: Goal \| null }` |
| `thread/goal/clear` | `{ threadId }` | `{ cleared: true }`，并推送 `thread/goal/cleared` |

通知：

- `thread/goal/updated`
- `thread/goal/cleared`

边界行为：

- 缺 `threadId` 报 `missing field threadId`。
- 对没有 goal 的线程只传 `threadId` 会报 `no goal exists`（说明 pause/resume 依赖已有 goal）。
- `set` 立即返回，不启动 turn、不阻塞。
- `goal` 对象里已有 `tokenBudget` 字段；**是否允许在 `set` 时传入预算待验证**。

**对设计的直接影响：**

- Codex 的控制面是同步的：set/pause/resume/clear/get 全同步返回，不需要 run 生命周期。
- 但本仓库的 app-server 是 per-turn 进程，turn 结束进程即退出，所以“权威状态在进程内”不等于“随时可读”。空闲控制必须先拉起连接并 `thread/resume`；goal 是否随 thread 持久化待 M0 验证。
- CloudCLI 的 `goal_json` 镜像因此是首屏与离线期的必要来源，不能只当缓存。

### 3.3 TRAE CLI 0.221.0 ACP

**已实测：**

- 方法：`_session/goal`
- 参数：`{ sessionId, action: 'set' | 'pause' | 'resume' | 'clear', objective? }`
- `set` 必须带 `objective`；`pause`/`resume`/`clear` 不需要。
- `pause` / `resume` / `clear` 立即返回 `{}`。
- `set` 是**长请求**：它会启动一个 agent turn，只有 goal 被 pause/clear 或结束时，`set` 请求才返回 `{}`。
- 状态通过 `session/update` 的 `session_info_update._meta.goal` 推送：

```json
{
  "objective": "probe goal",
  "status": "active",
  "tokenBudget": null,
  "tokensUsed": 0,
  "timeUsedSeconds": 0,
  "createdAt": 1797230985000,
  "updatedAt": 1797230985000,
  "controlMethod": "_session/goal"
}
```

- clear 后推送 `goal: null`。
- `set` 期间还会产生普通的 `agent_message_chunk` / `agent_thought_chunk`，即目标模式会立即开始工作。

**对设计的直接影响：**

- 不能把 `set` 当成同步控制请求放在事件循环里 await，否则 WebSocket 处理器会挂住。
- `set` 期间的流式输出需要有 writer 承接，否则 `agent_message_chunk` 无处可去（见 §5.7）。
- 现有 `AcpClient` 没有暴露 `session_info_update`，需要新增回调与 `_session/goal` 方法。
- `tokenBudget` 字段存在；`set` 是否接受预算待验证。

### 3.4 DSH

- 默认 profile 含 `dsh-goal`、`dsh-goal-round-driver`、`dsh-command-goal`、`dsh-tool-goal` 插件。
- 但 `dsh-acp` 没有 goal 方法，ACP 未暴露。
- 结论：**本期不支持**，`supportsGoal: false`。若后续要接，需要在 DSH 侧暴露 ACP 方法，或 CloudCLI 侧绕过 ACP 驱动插件，成本明显高于另外三家。

### 3.5 其他 Harness

Cursor、OpenCode、WorkBuddy、Pi、OMP、ZCode、OpenClaw：均未发现可用的 Goal 协议入口，统一 `supportsGoal: false`。

### 3.6 事实与假设边界

| 结论 | 状态 | 影响 |
| --- | --- | --- |
| Claude 有 `active_goal` 消息与 `/goal` 命令 | 已确认（SDK 类型 + CLI 行为） | 决定 Claude 适配路径 |
| `/goal` 能否经 SDK prompt 流发送 | 待验证 | 若不能，Claude 本期只能降级 |
| 运行中经 `steerIntoTurn` 发送 `/goal` 是否仍按命令解析 | 待验证 | 决定运行中 set 是否可用 |
| Claude goal 结束的消息形状 | 已确认（`value: null`，达成与清除同形） | 不做 `completed` 判定 |
| Codex 五个 goal 方法可用 | 已实测 | 可完整接入 |
| Codex goal 是否随 thread 跨进程持久化 | 待验证 | 决定镜像能否只当缓存 |
| Codex `set` 是否接受 tokenBudget | 待验证 | 决定预算能力位 |
| TRAE `_session/goal` 四个动作 | 已实测 | 可完整接入 |
| TRAE `set` 超过 10 秒的行为 | 待验证 | 决定 no-timeout 改造细节 |
| TRAE `set` 是否接受 tokenBudget | 待验证 | 决定预算能力位 |
| DSH 无 ACP goal 方法 | 已确认 | 本期排除 |

---

## 4. 能力矩阵

在 `server/modules/providers/services/provider-capabilities.service.ts` 的 `ProviderCapabilities` 上新增五个字段：

```ts
/** 是否能设置/查询/清除会话级目标。 */
supportsGoal: boolean;
/** 是否能暂停/恢复一个已存在的目标（否则只有设置与清除）。 */
supportsGoalPause: boolean;
/** 设置目标时是否接受 token 预算。 */
supportsGoalBudget: boolean;
/** 目标状态里是否带轮次计数。 */
supportsGoalIterations: boolean;
/** 设置目标后是否立刻开始执行（Codex 为 false：登记后等下一轮）。 */
supportsGoalStartsImmediately: boolean;
```

初始矩阵：

| provider | supportsGoal | supportsGoalPause | supportsGoalBudget | supportsGoalIterations | supportsGoalStartsImmediately |
| --- | --- | --- | --- | --- | --- |
| claude | true（spike 通过后） | false | false | true | true（set 会起 query） |
| codex | true | true | 待验证 → 先 false | false | false（set 只登记） |
| traecli | true | true | 待验证 → 先 false | false | true（set 即长 turn） |
| 其余 8 家 | false | false | false | false | false |

**落地范围（容易漏）**：

- 后端 `ProviderCapabilities` 是必填全量的 `Record<LLMProvider, ProviderCapabilities>`（`provider-capabilities.service.ts`），新增字段意味着 claude / cursor / codex / opencode / workbuddy / dsh / pi / zcode / omp / openclaw / traecli **11 个条目全部要补**，漏一个就是编译错误。
- 前端 `useChatProviderState.ts` 里的 `ProviderCapabilities` 是**另一份手写类型**且字段全 optional，`providerCapabilities?.[provider]?.supportsGoal` 在漏配时会静默变 `false`。两份类型 + 11 个条目都要写进实现清单。

注意：

- 这些能力位是**静态声明**；运行期如果某版本 CLI 不认识方法（JSON-RPC `-32601` / ACP `Method not found`），仍要返回 `GOAL_UNAVAILABLE` 并降级，不能只信静态位。
- 建议把「预算是否接受」「是否立即执行」做成显式能力位，而不是前端猜字段。

---

## 5. 后端设计

### 5.1 分层与职责

```
前端 src/modules/chat
  │  ws: chat.goal.get/set/pause/resume/clear
  ▼
websocket 层  chat-websocket.service.ts
  │  校验会话存在性、provider 可用性、objective 长度；区分「控制面」与「执行面」
  ▼
providers 服务层  provider-goals.service.ts + provider-runtime.service.ts
  │  统一状态、持久化镜像、广播
  ▼
各 harness runtime  IProviderRuntime.goal
  ├─ claude-runtime.provider.ts
  ├─ codex-runtime.provider.ts（经 CodexAppServerConnection）
  └─ traecli-runtime.provider.ts（经 AcpClient）
```

原则：

- Runtime 不导入 websocket / service，避免反向依赖；状态上报通过 goal 方法上**显式传入的 sink**，不挂 `ProviderRuntimeContext`（原因见 §5.3）。
- 只有服务层知道「持久化镜像」「广播」「版本号」「从会话行合成运行参数」。
- 前端只认 `GoalSnapshot` 与能力位。

### 5.2 共享类型

**落点**：纯类型放根目录 `shared/contracts/goal.ts`，前后端统一 `import from '@shared/contracts/goal.js'`。`server/shared/types.ts` 与 `src/shared/types.ts` 是两套独立文件（`@/*` 在前后端分别指向 `server/` 与 `src/`），不能指望前端 import 后端类型；`SideQuestion` 两侧各写一份是历史做法，Goal 不重复这个坑。`shared/contracts/` 已被前后端共用，是现成的纯类型落点。

```ts
// shared/contracts/goal.ts
import type { LLMProvider } from './messages.js';

// 'cleared' 不是快照状态：清除只以事件形式出现（见 GoalEvent.phase）。
export type GoalStatus = 'active' | 'paused' | 'completed';

export type GoalSnapshot = {
  sessionId: string;
  /** 由服务层按会话行补全，runtime 不负责填。 */
  provider: LLMProvider;
  objective: string;
  status: GoalStatus;
  tokenBudget: number | null;
  tokensUsed: number | null;
  timeUsedSeconds: number | null;
  iterations: number | null;
  lastReason: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  /** 镜像是否可能过期（Claude 无实时 get，重启后只能标 stale）。 */
  stale?: boolean;
  /**
   * 单调版本号。服务层每产生一次快照 +1 并随 goal_json 持久化，
   * 前端丢弃 revision 小于已见值的事件，解决多标签乱序覆盖。
   */
  revision: number;
};

export type GoalSetRequest = {
  sessionId: string;
  objective: string;
  tokenBudget?: number | null;
  /** 可选；回显在对应事件里，供发起方关联，不参与业务。 */
  requestId?: string;
};

export type GoalErrorCode =
  | 'GOAL_UNAVAILABLE'
  | 'GOAL_NOT_FOUND'
  | 'GOAL_INVALID'
  | 'GOAL_CONFLICT'
  | 'GOAL_INTERNAL';

/** 服务端 → 前端的 goal 事件（kind 为 'goal'）。 */
export type GoalEvent = {
  kind: 'goal';
  sessionId: string;
  /** 当前快照；cleared / error 时为 null。 */
  goal: GoalSnapshot | null;
  phase: 'snapshot' | 'cleared' | 'error';
  error?: { code: GoalErrorCode; message: string };
  requestId?: string;
  timestamp: string;
};
```

**事件契约登记（必改点）**：

- `kind: 'goal'` 必须加入根目录 `shared/contracts/server-events.ts` 的 `GATEWAY_EVENT_KINDS`，否则 `encodeServerEvent` 首次发送会打 “not in the wire contract” 告警。
- 新增 ack 帧 `chat_goal_accepted` 同样要登记进 `GATEWAY_EVENT_KINDS`。
- 前端 `src/shared/serverEventDecoder.ts` 复用同一白名单，无需另加，但要在测试里确认 `goal` / `chat_goal_accepted` 可被解码。
- `GoalSnapshot` 里的 `provider` 由服务层补全（runtime 只拿到 `sessionId`，自己填容易写死）。

### 5.3 Runtime 契约

在 `server/shared/interfaces.ts` 的 `IProviderRuntime` 增加可选 `goal`：

```ts
/**
 * 状态上报通道。作为参数显式传入每一个 goal 方法，而不是挂在
 * ProviderRuntimeContext 上：context 只在 run() 时由
 * provider-runtime.service.ts 的模块私有 createRuntimeContext 构造，
 * 而 pause/resume/clear 这类空闲控制路径根本不经过 run()，拿不到 context。
 */
export type GoalReportSink = {
  /** snapshot=null 表示清除。 */
  update(snapshot: GoalSnapshot | null): void;
  /** 控制失败（非抛异常）时的统一上报；服务层转成 phase:'error' 事件。 */
  error?(code: GoalErrorCode, message: string): void;
};

/**
 * 一次 goal 相关的运行参数。由服务层从 sessions 行合成，
 * runtime 不得自行猜测 cwd / 权限 / 模型。
 */
export type GoalRunOptions = {
  objective: string;
  tokenBudget?: number | null;
  providerSessionId: string | null;
  projectPath: string | null;
  model: string | null;
  effort: string | null;
  permissionMode: string | null;
  toolsSettings?: unknown;
};

export interface IProviderRuntimeGoal {
  /** 查询当前目标；无法实时查询时返回 null，由服务层回退镜像。 */
  get(sessionId: string): Promise<GoalSnapshot | null>;
  /**
   * 设置/替换目标。允许长耗时：实现可以等到目标结束才 resolve。
   * `sink` 承接 harness 的持续状态推送；`writer` 承接目标模式自动产生的
   * 流式消息（TRAE/Claude 需要）。
   */
  set(
    sessionId: string,
    input: GoalRunOptions,
    sink: GoalReportSink,
    writer?: ProviderRuntimeWriter,
  ): Promise<void>;
  /** 暂停；不支持时 undefined。 */
  pause?(sessionId: string, sink: GoalReportSink): Promise<void>;
  /** 恢复；不支持时 undefined。 */
  resume?(sessionId: string, sink: GoalReportSink): Promise<void>;
  /** 清除；幂等。 */
  clear(sessionId: string, sink: GoalReportSink): Promise<void>;
}

export interface IProviderRuntime {
  // ...
  goal?: IProviderRuntimeGoal;
}
```

**`provider-runtime.service.ts` 必须新增透传**：该 service 目前只暴露 `run/abort/steer/askSideQuestion/disposeSession` 等，没有 goal 通道。需增加 `getGoal / setGoal / pauseGoal / resumeGoal / clearGoal`，在内部用 `createRuntimeContext(provider)` 构造 context（若实现需要），并把服务层传入的 `GoalReportSink` 原样交给 runtime。否则 websocket 层只能绕过该 service 直接摸 registry，破坏现有分层。

**run 结束 API 以真实签名为准**：`chatRunRegistry.completeRun(appSessionId, { exitCode })`（可选 `aborted`），条件结束用 `completeRunIfCurrent(run, opts)`。方案中所有“complete”均指这两个 API。

这样 runtime 不需要知道 WebSocket 的存在，服务层负责写镜像、加 revision、扇出。

### 5.4 服务层 `provider-goals.service.ts`

新建 `server/modules/providers/services/provider-goals.service.ts`，职责：

1. **解析 provider 与会话**：按 `sessionId` 查 `sessionsDb`，拿到 `provider`、`provider_session_id`、`project_path`、`model`、`effort`、`permission_mode`。
2. **合成运行参数**：把上面的会话行字段组装成 `GoalRunOptions` 交给 runtime。**runtime 不自行决定 cwd / 权限 / 模型**；否则 Claude 空闲 set 新起的 query 会用 `mapCliOptionsToSDK` 的默认值，跑错目录或以 `default` 权限卡在无人审批的 headless turn。
3. **优先实时、其次镜像**：
   - `getGoal(sessionId)`：runtime 有 `goal.get` 则调用；失败、未实现或返回 `null` 时返回持久化镜像，并按 provider 打 `stale`（见 §5.5）。
4. **控制面转发**：`setGoal` / `pauseGoal` / `resumeGoal` / `clearGoal` 校验能力位后调用 runtime，并把 `GoalReportSink` 传进去。
5. **版本与镜像**：sink 收到快照后：
   - `provider` 由服务层补全，`revision` 从持久化值 +1；
   - 写 `sessions.goal_json`（见 §5.5）；
   - 通过注入的 `notify` 广播 `GoalEvent`。
6. **串行化**：按 `sessionId` 维护 Promise 链，后到的 `set` 替换前一个，避免并发写乱序。
7. **错误归一**：把 provider 原始错误映射成统一错误码（见 §5.9），通过 `phase:'error'` 事件返回，不走 `sendProtocolError`。

服务通过工厂函数创建，注入 `notify` 与 `sessionsDb`，与 `side-questions.service.ts` 的依赖注入方式保持一致；websocket 模块在初始化时传入 `broadcastToConnectedClients`。

```ts
export function createProviderGoalsService(deps: {
  notify: (event: GoalEvent) => void;
  readSession: (sessionId: string) => SessionRow | null;
  readPersistedGoal: (sessionId: string) => GoalSnapshot | null;
  writePersistedGoal: (sessionId: string, goal: GoalSnapshot | null) => void;
  resolveRuntime: (provider: LLMProvider) => IProviderRuntime;
}): ProviderGoalsService;
```

### 5.5 持久化

**结论：需要持久化镜像，但不是权威源。**

理由：

- CloudCLI 需要在新标签页打开时立刻显示，而不是等一次运行时调用。
- Claude 在空闲时查询 goal 需要启动 query，代价高。
- Codex 在本仓库是**一条连接驱动一个 turn、turn 结束进程即退出**的 per-turn app-server（`codex-app-server.client.ts` 的 `startCodexAppServerConnection` / `withAppServer`），因此「上一轮结束后进程还在、状态可自恢复」不成立。镜像不仅是为了首屏，也是 Codex 空闲期的唯一状态来源。M0 必须验证 goal 是否随 thread 持久化（见 §9）。
- 镜像能支持「服务重启后 UI 仍显示上次目标」，再与 provider 对账。

实现：

1. `server/modules/database/schema.ts` 的 `sessions` 表增加：

```sql
goal_json TEXT
```

2. `server/modules/database/migrations.ts` 增加 `addColumnToTableIfNotExists(db, 'sessions', names, 'goal_json', 'TEXT')`。
3. `server/modules/database/repositories/sessions.db.ts`：
   - 增加 `updateGoalJson(sessionId, goalJson)` / `readGoalJson(sessionId)`；
   - **同时把 `goal_json` 加进 `SESSION_ROW_COLUMNS` 与 `SessionRow`**，否则 `getSessionById` 等 `SELECT ${SESSION_ROW_COLUMNS}` 的查询永远看不到该列；
   - `normalizeSessionRow` 对 `goal_json` 做一次 JSON.parse 容错，坏数据按 `null` 处理。
4. 写入时机：
   - sink 收到 harness 推送；
   - `set/pause/resume/clear` 成功后；
   - 清除时写 `NULL`。
5. 读取时机：
   - 会话详情/列表若需要高亮目标，可带 `goal` 摘要；
   - `chat.goal.get` 在 runtime 无实时状态时回退镜像。
6. **对账**：只有真正有实时 `goal.get` 的 provider（Codex/TRAE）才异步对账；Claude 没有可用接口，不要假装对账。
7. **陈旧策略**：
   - CloudCLI 重启后，所有 Claude 镜像一律 `stale: true`；
   - Codex/TRAE 若 runtime 未连接或 `get` 失败，也标 `stale: true`；
   - UI 对 `stale` 显示「上次已知状态，可能已过期」，不提供暂停/恢复按钮（避免对已不存在的目标操作）。
8. **删除路径**：`deleteSessionsByProjectPath` 是一条 SQL 批量删整个项目的会话，**不要**在这里逐会话调用 provider clear（删一个项目会拉起 N 次 CLI 进程）。删除只清镜像；单会话删除且 runtime 已连接时才尝试 clear，且不阻塞删除。

不建议把 goal 拆成多列（objective/status/tokens…）：字段会随 harness 增加而膨胀，JSON 镜像足够，且不需要按字段查询。

### 5.6 WebSocket 协议

在 `server/modules/websocket/services/chat-websocket.service.ts` 的 `switch` 增加：

| 方向 | 帧 | 参数 | 说明 |
| --- | --- | --- | --- |
| C→S | `chat.goal.get` | `{ sessionId }` | 返回当前快照 |
| C→S | `chat.goal.set` | `{ sessionId, objective, tokenBudget? }` | 设置/替换目标 |
| C→S | `chat.goal.pause` | `{ sessionId }` | 暂停 |
| C→S | `chat.goal.resume` | `{ sessionId }` | 恢复 |
| C→S | `chat.goal.clear` | `{ sessionId }` | 清除 |

服务端广播：

```json
{
  "kind": "goal",
  "sessionId": "...",
  "goal": { "...": "GoalSnapshot" },
  "phase": "snapshot",
  "requestId": "可选，回显发起方",
  "timestamp": "..."
}
```

- 清除：`goal: null, phase: "cleared"`。
- 失败：`goal: null, phase: "error", error: { code, message }`，**不走 `sendProtocolError`**（原因见 §5.9）。
- 每个 `GoalSnapshot` 带单调 `revision`，前端丢弃小于已见值的事件。

**set 的接受确认帧**：

现有 chat 协议是单向 fire-and-forget，没有 requestId，`chat.goal.get` 无法“返回”给调用方；TRAE 的 `set` 又必须先接受、再异步推进。因此新增独立确认帧：

```json
// 服务端 → 发起方的 socket
{
  "kind": "chat_goal_accepted",
  "sessionId": "...",
  "action": "set",
  "requestId": "客户端可选回显",
  "timestamp": "..."
}
```

- 只发给发起方，不广播；随后状态仍以广播的 `goal` 快照为准。
- `chat_goal_accepted` 必须登记进 `GATEWAY_EVENT_KINDS`。
- 多标签顺序：即使 A 的旧 `get` 结果晚于 B 的 `set`，A 也会因 `revision` 更小丢弃；ack 不携带状态，不参与覆盖。

设计要点：

- `chat.goal.set` 对 TRAE 可能是**长请求**，处理器不能 `await` 到目标结束才返回；应启动执行面（见 §5.7），并立即回 `chat_goal_accepted`。
- 所有帧复用 `resolveSendTarget` 做校验，但它**只校验 `sessionId` 存在与 provider 有 runtime，不做用户归属校验**（本应用的会话本来就是全局的）。文档不要承诺当前架构里不存在的授权能力。
- `objective` 长度上限建议 20_000 字符（与侧问的 100_000 分开，目标通常更短）；空字符串拒绝。
- 同一会话并发 `set`：服务层串行化（按 sessionId 的 Promise 链），后到的 `set` 替换前一个。
- `chat.goal.get` 使用客户端可选的 `requestId` 回显，解决“只能广播、无法响应”的相关性问题。

### 5.7 执行面与 run 生命周期（关键设计点）

三家的控制语义不同，必须分开处理：

#### Codex：纯控制面

- `set/pause/resume/clear` 都是同步 RPC，立即返回。
- 不需要创建 run，不影响 `chat.send` 的忙碌状态。
- `thread/goal/updated` / `cleared` 通知转成 `sink.update`（cleared 传 `null`）。

#### Claude：set 需要一次 query

- 若会话空闲：`set` 启动一次 query，把 `/goal <objective>` 送进 prompt 流；监听 `active_goal`。
- 若会话正在运行：把 `/goal` 作为 steer 消息注入当前 turn（`steerIntoTurn`，priority `next`）。**这是普通用户消息，CLI 是否仍按斜杠命令解析是待验证项**；不通过时退回「等当前轮结束再设置目标」（`GOAL_CONFLICT`）。
- 需要把这次 query 注册进 `chatRunRegistry`（复用 `dispatchRun` 的 writer/complete 语义），否则目标模式产生的 assistant 流会丢失。
- 运行参数（cwd、model、effort、permissionMode、tools）由服务层从 sessions 行合成（`GoalRunOptions`），runtime 不读客户端帧。
- `clear` 在没有活动 query 时如何执行是**待验证项**：Claude 没有独立控制通道。降级方案：无法即时清除时，删除镜像并标 `stale`，在下次运行时补发 `/goal clear`；UI 不承诺“已清除”。

#### TRAE：set 就是一次长 turn

- `set` 通过 `AcpClient` 的 `_session/goal` 发出，**fire-and-forget**（记录 promise，不阻塞请求路径）。
- 必须为该会话注册 goal run，且**两处都要登记**：
  1. `chatRunRegistry` 标记 running（决定 `isProcessing` 与 `chat.send` 的 `RUN_IN_PROGRESS`）；
  2. `traecli-runtime.provider.ts` 自己的 `activeRuns`。流式路由只认 `activeRuns`（`onMessageChunk` / `onThoughtChunk` 都从它取 run），且 `activeRuns.has(sessionId)` 是第二道并发闸门——只调 registry 的话 `agent_message_chunk` 会全部丢弃，`chat.send` 也会被 runtime 以 “This session already has a running task.” 拒掉。
  - `ActiveRun` 至少要带：`writer`、`permissionMode`、`unattended`、`normalize`、`cwd`，与普通 run 字段一致。
- `set` promise resolve 时用 `completeRun(appSessionId, { exitCode })` 结束 run。
- `pause` / `resume` / `clear` 是即时 RPC，走控制面；它们可能让 `set` 提前 resolve，从而结束 run。
- `session_info_update._meta.goal` 是状态权威源，任何时刻收到都覆盖本地状态并广播。
- `clear` 后若 run 仍挂着，主动 settle，避免前端一直「处理中」。

#### run 槽位与 `chat.send` 的副作用（必须明确）

- `startRun` 在同一 session 已有 running run 时直接返回 `null`。goal run 注册后，目标执行期间会话会持续显示“处理中”，用户无法再发普通消息——这是**有意设计**（harness 正在自动推进目标），UI 用 GoalBar 表达，而不是假装空闲。
- 但如果用户点“停止”，现有 `chat.abort` 只调 provider abort + `completeRunIfCurrent`，**不清 goal**；TRAE/Claude 在 turn 被取消后若 goal 仍 active，会立即判定“未完成”并开始下一轮，表现为“停了又自己跑起来”。
- **决策：`chat.abort` 对 goal run 视为隐式 pause**——调用 provider 的 pause（TRAE 有；Claude 没有则只中止当前 query 并抑制自动续跑），广播 `status: 'paused'`，然后 settle run。用户想彻底结束目标再显式 `clear`。这样“停止”符合直觉，也不会出现无人可解释的新一轮。

#### 通用 abort 语义

- 对非 goal 的普通 run，`chat.abort` 语义不变。
- 对 goal run：abort = 暂停目标，不删除目标；目标最终状态仍以 harness 推送为准。
- 该行为写进测试，防止「停止后目标悄悄消失」或「停止后自动复活」。

### 5.8 各适配器详细设计

#### 5.8.1 Claude

文件：`server/modules/providers/list/claude/claude-runtime.provider.ts`

1. **识别消息**：`active_goal` **已经在** `KNOWN_CLAUDE_SDK_MESSAGE_TYPES`（`claude-runtime.provider.ts:84`），不会落入 `reportUnknownProviderEvent`；现状是它被静默吞掉。需要改的是在消息循环里**拦截并映射**，不是“加入已知类型”：
   - 在 `normalizeMessage` 之前拦截；
   - `value === null` → sink.update(null)；
   - 否则 → `{ objective: value.condition, status: 'active', iterations: value.iterations, lastReason: value.last_reason ?? null, createdAt: from set_at, updatedAt: ... }`。
2. **完成语义**：SDK 明确 `value` 为 `null` 同时表示“达成（自动清除）”和“用户清除”，Claude 侧**无法上报 `completed`**。实现不要伪造 `completed`，统一按“目标已结束”处理；前端文案也不写死“已完成”。
3. **set**：
   - 若存在活动 query：走 `steer` 路径注入 `/goal ...`（是否被当命令解析待 M0 验证）。
   - 否则：创建一次 query，prompt 为 `/goal ...`；使用服务层传入的 `GoalRunOptions`（cwd/model/effort/permission/tools）；注册 run；等待 `active_goal`；query 结束后按 `result` 正常 complete。
4. **get**：有活动 query 时返回最近一次 `active_goal` 的状态；否则返回 `null`，由服务层回退镜像并标 `stale`。
5. **pause/resume**：不存在，`goal.pause/resume` 不定义。
6. **clear**：见 §5.7 的待验证项；无法即时清除时删镜像 + 标 stale，不阻塞。

#### 5.8.2 Codex

文件：`server/modules/providers/list/codex/codex-runtime.provider.ts` + `codex-app-server.client.ts`

1. **连接模型是 per-turn 的**：本仓库的 Codex 是“一条连接驱动一个 turn、turn 结束进程即退出”（`codex-app-server.client.ts` 的 `startCodexAppServerConnection` / 私有 `withAppServer`），不是常驻进程。因此：
   - 运行中可直接用当前 turn 的连接；
   - 空闲时必须新拉起一条短连接，先 `thread/resume`（threadId 来自 `sessions.provider_session_id`），再执行 goal 控制；
   - 每次控制一个进程的成本要接受；是否可接受在 M0 实测。
   - **镜像不是可选项**：进程退出后若 harness 不随 thread 持久化 goal，CloudCLI 本地镜像就是唯一状态来源；M0 必须先验证「set 后重启连接，`thread/goal/get` 还能不能读到」。
2. **方法映射**：

```ts
get(sessionId)      → thread/goal/get   { threadId }
set(sessionId, in)  → thread/goal/set   { threadId, objective, tokenBudget? }
pause(sessionId)    → thread/goal/set   { threadId, status: 'paused' }
resume(sessionId)   → thread/goal/set   { threadId, status: 'active' }
clear(sessionId)    → thread/goal/clear { threadId }
```

3. **通知映射**：`thread/goal/updated` / `thread/goal/cleared` → `sink.update`（cleared 传 `null`）。
4. **错误**：`no goal exists` → `GOAL_NOT_FOUND`；`missing field threadId` 属于实现错误，映射 `GOAL_INTERNAL`。

#### 5.8.3 TRAE

文件：`server/modules/providers/shared/acp/acp.client.ts` + `server/modules/providers/list/traecli/traecli-runtime.provider.ts`

1. **AcpClient 扩展**：

```ts
export type AcpClientHandlers = {
  // ...
  /** `session_info_update` 帧；goal 状态挂在 `update._meta.goal`。 */
  onSessionInfoUpdate?(sessionId: string, update: AnyRecord): void;
};
```

在 `dispatch` 的 `session/update` 分支增加：

```ts
if (sessionId && update?.sessionUpdate === 'session_info_update' && this.handlers.onSessionInfoUpdate) {
  this.handlers.onSessionInfoUpdate(sessionId, update);
}
```

**超时改造（必改）**：`AcpClient` 的 `DEFAULT_REQUEST_TIMEOUT_MS = 10_000`，`request()` 的 `timeoutMs` 只接受数字并直接 `setTimeout`，没有“无限等待”语义（传 `0` 会立即超时）。`set` 是持续到 goal 结束的长请求，若沿用默认值，10 秒后 promise 会 reject，而 goal 仍在运行，run 会被误判失败。必须先改造：

```ts
// AcpClient.request 增加 no-timeout 语义：timeoutMs: number | null
// null 表示不挂 setTimeout；其余数值维持现状。
async goal(
  sessionId: string,
  params: AnyRecord,
  timeoutMs: number | null = null,
): Promise<AnyRecord> {
  return this.request('_session/goal', { sessionId, ...params }, timeoutMs) as Promise<AnyRecord>;
}
```

约定：`set` 用 `null`；`pause/resume/clear` 用默认 10s。**超时不得触发 goal run settle**，run 只由 `set` promise 的 resolve/reject 或显式 clear 收尾。

2. **Runtime**：
   - `goal.get`：优先从 `session_info_update` 缓存读；没有缓存时返回 `null`（服务层回退镜像）。
   - `goal.set`：先登记 `chatRunRegistry` 与 runtime 的 `activeRuns`（见 §5.7），再发送 `{ action: 'set', objective, tokenBudget? }`；`onSessionInfoUpdate` 映射 `_meta.goal` 并 sink.update；promise settle 时 `completeRun`。
   - `goal.pause/resume/clear`：直接发送对应 action，短超时（10s）。
   - 状态映射用**白名单**，未知状态不要兜底成 active：

```ts
const STATUS_MAP = {
  active: 'active',
  paused: 'paused',
  completed: 'completed',
  cancelled: 'completed',
  cleared: 'completed',
} as const;

const status = STATUS_MAP[meta.status]; // 未知 → undefined
```

   未知 `meta.status` 时保留上一条已知状态并打日志，不能“非 paused 即 active”，否则 `completed/cancelled` 会被错误复活。
   时间戳先归一成毫秒再转 ISO（TRAE 给的是毫秒；小于 `1e12` 的值按秒处理），`createdAt/updatedAt` 缺失或为 `0` 时置 `null`。

3. **清理**：`clear` 后收到 `goal: null` → sink.update(null) + 广播 `phase: 'cleared'`；若此时 run 仍挂着，主动 `completeRun`，避免前端一直「处理中」。

#### 5.8.4 DSH

- `supportsGoal: false`，不实现 `runtime.goal`。
- 前端不渲染目标入口。
- 文档中明确：若未来 DSH ACP 暴露方法，再按同一契约接入。

### 5.9 错误码与降级

**不要复用 `sendProtocolError`**：现有 `protocol_error` 分支对未知 code 一律 `onSessionIdle(sid)` + `endTurn` + 往对话里追加一条错误行。`GOAL_*` 若走这条路径，会在“设置目标失败”时清掉正在运行 turn 的 spinner，并在正文留下用户看不懂的英文错误。Goal 错误改走 `kind:'goal', phase:'error'`，由前端 hook 拦截并展示在表单/GoalBar 内。

| code | 触发 | 前端表现 |
| --- | --- | --- |
| `GOAL_UNAVAILABLE` | provider 不支持或运行期方法不存在 | 隐藏/禁用目标入口，提示升级 CLI |
| `GOAL_NOT_FOUND` | pause/resume 时无目标 | 刷新状态，不报大错 |
| `GOAL_INVALID` | objective 为空/超长/预算非法 | 表单内联错误 |
| `GOAL_CONFLICT` | Claude 活动 turn 中无法 steer | 提示「当前轮结束后再试」 |
| `GOAL_INTERNAL` | 其他 provider 错误 | 通用错误提示 |

前端必须做的两件事：

1. `useChatRealtimeHandlers.ts` 顶部增加 `case 'goal'` / `case 'chat_goal_accepted'` 并 `return`。该 `switch` 的 `default: break` 后面是“其余消息一律进 store”的兜底，`shouldPersist` 只排除 complete/status/permission_*；不显式早退，goal 事件会被 `appendRealtime` 当成普通消息写进对话。
2. 若仍有个别 `GOAL_*` 走 `protocol_error`（保底路径），在 hook 的错误分发里加白名单：只更新 goal 错误状态，不调用 `onSessionIdle`/`endTurn`，不追加错误消息。

方法不存在检测：

- ACP：`AcpRequestError.code === -32601`。
- Codex：`AppError.details.rpcCode === -32601`。
- Claude：spike 失败时把 Claude 的能力位回退为 false（需配置或版本判断）。

### 5.10 REST（可选，但建议有）

WebSocket 适合实时控制；为了让「打开会话时无需等 socket」以及测试/脚本可用，建议增加一个只读端点：

```
GET /api/providers/sessions/:sessionId/goal
→ { goal: GoalSnapshot | null, source: 'live' | 'persisted' }
```

控制类操作仍只走 WebSocket，避免出现两套写路径。

---

## 6. 前端设计

### 6.1 能力获取

**没有独立的 `fetchProviderCapabilities` 函数**：能力拉取是 `useChatProviderState.ts` 内部内联的 fetch，并写入 `providerCapabilities` state。改造点：

1. 在该文件手写的 `ProviderCapabilities` 类型上补五个可选字段（`supportsGoal / supportsGoalPause / supportsGoalBudget / supportsGoalIterations / supportsGoalStartsImmediately`），字段全 optional，保持与现有 `supportsSideQuestions?: boolean` 一致。
2. 在返回对象里按现有方式导出：

```ts
const supportsGoal = Boolean(providerCapabilities?.[provider]?.supportsGoal);
const supportsGoalPause = Boolean(providerCapabilities?.[provider]?.supportsGoalPause);
const supportsGoalBudget = Boolean(providerCapabilities?.[provider]?.supportsGoalBudget);
const supportsGoalStartsImmediately = Boolean(
  providerCapabilities?.[provider]?.supportsGoalStartsImmediately,
);
```

3. 透传到 `ChatInterface.tsx`，与 `supportsSideQuestions` / `supportsSteering` 的传递方式一致。
4. 注意这是**第二份手写类型**：后端 `ProviderCapabilities` 必填、前端可选，字段漏配在前端会静默变 `false`，所以后端 11 个条目与前端类型要一起改（见 §4）。

### 6.2 状态管理

新增 `src/modules/chat/hooks/useSessionGoal.ts`：

- 输入：`sessionId`、`sendMessage`、能力位。
- 状态：`GoalSnapshot | null`、`loading`、`error`。
- 行为：
  - 挂载/切换会话时发送 `chat.goal.get`（带 `requestId`）；
  - 订阅 `kind: 'goal'` 事件更新；
  - 暴露 `setGoal(objective, tokenBudget?)`、`pause`、`resume`、`clear`，各自发送对应帧；
  - 乐观更新：`setGoal` 后先插入本地占位，收到 `chat_goal_accepted` 后保留，收到服务端快照后覆盖。
- **版本与乱序**：记录已见最大 `revision`，丢弃更小的快照。这样标签页 A 的旧 `get` 结果不会覆盖标签页 B 刚 `set` 的新状态。
- **重连**：监听 `websocket_reconnected`，重发一次 `chat.goal.get`。goal 事件走广播，不经过 `ChatSessionWriter`，没有 `seq`、不进 `chat.subscribe` 的 replay buffer；不重发就只能显示首屏镜像。
- 多标签：广播 + revision 才能在“两端都在线且顺序恰好正确”之外也成立。

在 `useChatRealtimeHandlers.ts` 的 `switch` **顶部**增加 `case 'goal'` 和 `case 'chat_goal_accepted'`，处理完直接 `return`，不要落到 `default` 的 store 兜底（原因见 §5.9）。`phase:'error'` 只更新 `useSessionGoal` 的 `error`，不结束 turn、不追加 transcript。

### 6.3 UI

建议三处入口：

1. **目标条（GoalBar）**
   - 位置：消息区顶部、composer 上方；仅当 `supportsGoal && goal !== null` 时显示。
   - 内容：objective（单行省略，可展开）、状态徽标、`tokensUsed / tokenBudget`（仅预算支持时）、耗时。
   - 状态文案按能力区分：
     - `supportsGoalStartsImmediately === false`（Codex）且刚设置：显示「目标已登记，等待下一轮」，不要显示成“正在执行”；
     - `supportsGoalStartsImmediately === true`：`active` 显示「进行中」；
     - `completed` 显示「目标已结束」；Claude 的 `null` 也统一用这个措辞，不写“已完成”；
     - `stale` 显示「上次已知状态，可能已过期」，隐藏暂停/恢复。
   - 操作：暂停/恢复（`supportsGoalPause`）、清除、编辑（重新打开设置框）。
   - Claude 的 `completed` 实际不会出现；若未来出现，也保留一条可关闭的「目标已结束」提示。

2. **设置入口**
   - 发送菜单（`ComposerSendMenu.tsx`）增加「设置目标」行，仅 `supportsGoal` 时显示。
   - 打开一个小对话框：多行 objective、可选预算（`supportsGoalBudget`）、说明文案。
   - 不建议本期把 `/goal` 做成 composer 斜杠命令：现有 `/btw` 等命令有自己的解析与冲突风险，聊天内容里的 `/goal` 又会和 Claude 原生命令语义重叠。

3. **会话详情/侧边栏（可选）**
   - 有活动目标的会话显示小圆点或目标图标；不做则不影响主流程。

### 6.4 i18n

在 `src/modules/i18n/locales/{zh-CN,en}/chat.json` 增加：

- `goal.title` / `goal.set` / `goal.edit` / `goal.clear`
- `goal.status.active|paused|completed`
- `goal.budget.used` / `goal.budget.none`
- `goal.error.unavailable|conflict|invalid|notFound`
- 设置对话框的 placeholder 与说明。

### 6.5 无障碍与降级

- 目标条可用键盘操作；按钮有 `aria-label`。
- provider 不支持时完全不渲染入口，不显示禁用按钮（与现有能力位策略一致）。
- 运行期返回 `GOAL_UNAVAILABLE` 时，hook 把 `available` 置 false 并提示一次，避免反复失败。

---

## 7. 状态机与边界

### 7.1 状态迁移

| 事件 | 当前 | 结果 |
| --- | --- | --- |
| `set` 成功 | 无 / active / paused | active（替换旧目标） |
| `set` 成功 | completed | active |
| `pause` | active | paused |
| `resume` | paused | active |
| `clear` | 任意 | 无目标（广播 cleared） |
| harness 报告 `completed` | active | completed → 保留展示，等待用户清除或重新设置（Codex/TRAE 可能有） |
| harness 报告 `value: null`（Claude） | active | 无目标（广播 cleared，文案「目标已结束」）；**无法区分达成与用户清除，不产生 completed** |
| 用户 abort goal run | active | paused（隐式 pause，见 §5.7） |
| 会话删除（单条） | 任意 | runtime 已连接时尽力 clear，然后删除镜像；失败不阻塞 |
| 会话删除（按项目批量） | 任意 | 只删镜像，不调用 provider clear |
| CloudCLI 重启 | 任意 | 先读镜像并标 `stale` 展示；Codex/TRAE 异步对账，Claude 保持 stale |

### 7.2 边界决策

1. **一个会话一个 goal**：三家一致；服务层串行化 set。
2. **Goal 与 fork**：fork 不复制 goal。理由是 goal 是运行控制状态而非 transcript 内容；复制会在两个会话同时触发自动续跑。方案默认不复制，评审可推翻。
3. **Goal 与 btw 抽屉**：btw 是隐藏只读 fork，不提供 goal。
4. **Goal 与 clear-context**：清空上下文后，goal 仍指向同一 app session；若 provider 的 goal 与 provider session 绑定，清空会导致 goal 失效。建议清空上下文时先尽力 `clear` goal，并在 UI 提示。
5. **Goal 与消息编辑/派生**：编辑会重指 provider session，goal 应随之清除（与 4 同理）。
   - **降级**：Claude 在空闲时没有独立 control 通道，`clear` 可能只能推迟到下次运行。因此 clear-context / 编辑 / fork 前是“尽力 clear + 删镜像 + 标 stale”，**不阻塞主操作**，也不向用户承诺“已清除”。TRAE/Codex 的 clear 成功后才删镜像。
6. **预算为 0 或负数**：视为非法（`GOAL_INVALID`）。
7. **objective 长度**：上限 20_000；超过拒绝。
8. **重复 clear**：幂等，返回 cleared。
9. **服务重启**：镜像可能与 harness 不一致；以 provider 为准，镜像只用于首屏。

---

## 8. 测试计划

### 8.1 单元测试

- `provider-capabilities.service`：五个新能力位存在；11 个 provider 条目全部有值且矩阵符合预期。
- `provider-goals.service`：
  - runtime 有 `goal.get` 时走实时，失败/未实现回退镜像；
  - `set/pause/resume/clear` 的 provider 分发与 `GoalRunOptions` 由会话行合成；
  - 不支持时返回 `GOAL_UNAVAILABLE`；
  - 镜像读写、`revision` 单调递增、广播事件形状；
  - objective 空/超长/预算非法；
  - 同一 session 并发 set 串行化。
- `sessions.db`：`goal_json` 出现在 `SESSION_ROW_COLUMNS`，`getSessionById` 能读回；坏 JSON 容错为 null；`deleteSessionsByProjectPath` 不调用 provider。
- `shared/contracts`：`goal` / `chat_goal_accepted` 在 `GATEWAY_EVENT_KINDS` 中，`serverEventDecoder` 能解码。
- `chat-websocket.service`：
  - 五个新帧的路由与会话存在性/provider 可用性校验；
  - `chat.goal.set` 立即回 `chat_goal_accepted`，不阻塞事件循环（假 runtime 的延迟 promise）；
  - `chat.abort` 对 goal run 走隐式 pause 并 settle；
  - `chat.send` 在 goal run 进行中返回 `RUN_IN_PROGRESS`。
- Claude runtime：
  - `active_goal` 消息映射（value 为对象/`null`）；确认不会落入 unknown 类型；
  - 活动 query 中 set 走 steer；
  - 空闲 set 使用 `GoalRunOptions` 创建 query 并注册 run；
  - `null` 不产生 completed。
- Codex runtime：
  - 五个方法名与参数映射；
  - 空闲控制先 `thread/resume` 再执行；
  - `thread/goal/updated|cleared` 通知映射；
  - `no goal exists` 错误映射。
- TRAE runtime：
  - `_session/goal` 四个 action；
  - `session_info_update._meta.goal` 白名单映射（unknown 不改状态）；
  - `set` 使用 no-timeout，超时不 settle run；
  - `set` 同时登记 registry 与 `activeRuns`，流式 chunk 不丢；
  - pause/clear 让 set 提前 settle 时 run 正常 complete。
- 前端：
  - `revision` 乱序丢弃；
  - `websocket_reconnected` 重发 get；
  - `goal` / `chat_goal_accepted` 不落入 store；
  - `phase:'error'` 不调 `onSessionIdle`、不追加消息。

### 8.2 集成测试

- 用真实 `AcpClient` + 假 ACP 子进程（或录制流）验证 TRAE 帧收发，特别是 `set` 超过 10 秒仍不 reject。
- 用 Codex app-server 的假连接验证 JSON-RPC 方法，以及跨连接 `thread/resume` 后 goal 是否还在。
- WebSocket 端到端：连接 → set → 收到 `chat_goal_accepted` + goal 事件 → clear → 收到 cleared。
- 多标签：A 发 get、B 发 set，验证 A 的旧 revision 被丢弃。

### 8.3 手动验证（真实 harness）

按 §3.6 的待验证项逐条跑，记录：
- Claude：`/goal` 是否被当命令、是否产生 `active_goal`、达成后形状、transcript 是否留痕。
- Codex：预算字段是否可写、pause/resume 对 turn 的影响。
- TRAE：set 期间流式输出是否完整、pause/resume/clear 时序、重启后 goal 是否还在。

### 8.4 回归

- `npm run build:server`、后端测试套件、前端 `vitest` 全量。
- 确认 11 个 provider 的能力位条目全部编译通过，前端手写类型同步。
- 确认没有改变 `chat.send` / `chat.steer` 的现有语义；`chat.abort` 仅对 goal run 增加隐式 pause，普通 run 不变。

---

## 9. 分阶段实施与验收

### M0：协议 spike（不写正式代码）

- 在真实 harness 上验证 §3.6 全部待验证项，并额外覆盖：
  - **Claude 运行中 steer `/goal`**：`steerIntoTurn` 发送的是 priority `next` 的普通用户消息，CLI 是否仍按斜杠命令解析，与“空闲 query 发送 `/goal`”是两个问题，必须单独验。
  - **Codex 跨进程持久化**：`set` 后让 app-server 进程退出，重新 `thread/resume`，`thread/goal/get` 是否还能读到；空闲 pause/resume 是否必须先 resume。
  - **TRAE 长请求超时**：`set` 超过 10 秒的行为，以及 pause/clear 对 `set` promise 的影响。
  - **时间戳单位**：Claude `set_at` 是秒还是毫秒；Codex `createdAt=0` 是否为占位。
- 产出：一份探针记录（命令、原始帧、结论）。
- 验收：Claude 两条路径（空闲/运行中）是否可行有明确结论；Codex 的持久化与预算字段有结论；TRAE 的超时语义有结论。

### M1：统一协议与骨架

- 新增 `shared/contracts/goal.ts`；`goal` / `chat_goal_accepted` 登记 `GATEWAY_EVENT_KINDS`；五个能力位（11 个 provider 条目 + 前端手写类型）。
- 增加 `chat.goal.*` 帧、`GoalEvent`（含 `revision`/`requestId`）、`chat_goal_accepted`、`goal_json` 列与镜像读写。
- 不接任何 harness；用假 runtime 跑通 WebSocket 与持久化。
- 验收：单测全绿；前端能收到假 goal 事件并渲染；乱序 revision 与重连 get 有测试。

### M2：Claude 接入

- `active_goal` 映射、set/clear、run 生命周期；空闲 set 使用 `GoalRunOptions`。
- 依赖 M0 结论；若空闲 `/goal` 或运行中 steer `/goal` 无法成立，则降级或把对应能力位回退 false，并记录原因。
- 验收：真实 Claude 会话能设置目标、看到状态更新、清除；`null` 显示为“目标已结束”。

### M3：Codex 接入

- `thread/goal/*` 五方法、通知映射、空闲连接 helper（先 `thread/resume`）。
- 验收：真实 Codex 会话能 set/get/pause/resume/clear；跨进程重启后按 M0 结论验证状态可读或降级为 stale 镜像。

### M4：TRAE 接入

- `AcpClient` 的 `session_info_update`、`_session/goal` 与 no-timeout；goal run 生命周期（registry + `activeRuns`）。
- 验收：真实 TRAE 会话能设置目标并看到流式输出；`set` 超过 10 秒不失败；pause/resume/clear 生效；abort 走隐式 pause。

### M5：前端完整 UI

- GoalBar、设置对话框、发送菜单入口、i18n、错误码提示。
- 验收：Claude/Codex/TRAE 三家走同一套 UI；DSH 等不显示入口；多标签同步。

### M6（可选）：DSH 评估

- 仅做调研，不改代码。若 DSH 侧愿意暴露 ACP goal 方法，再按同一契约接入。

---

## 10. 风险与待确认问题

| # | 问题 | 影响 | 建议 |
| --- | --- | --- | --- |
| Q1 | Claude 空闲时 `/goal` 能否经 SDK prompt 流发送并触发命令语义 | Claude 能否接入 | M0 必须验证；失败则本期 Claude 降级 |
| Q1b | Claude 运行中经 `steerIntoTurn` 发送 `/goal` 是否仍被当命令 | 运行中 set 是否可用 | M0 单独验证；否则运行中 set 返回 `GOAL_CONFLICT` |
| Q2 | Claude `clear` 在没有活动 query 时如何执行 | 用户体验/实现成本 | 降级：删镜像 + 标 stale + 下次运行补发；不阻塞主操作 |
| Q3 | Claude goal 达成后的消息形状 | `completed` 判定 | SDK 已确认 `null` 两种含义；不再区分，统一「目标已结束」 |
| Q4 | Codex/TRAE 的 `set` 是否接受 `tokenBudget` | 预算能力位 | 实测后用能力位表达，不猜 |
| Q5 | TRAE `pause/resume` 是否会重新启动 turn，`set` promise 如何 settle | run 生命周期 | 实测时序；实现上以 `session_info_update` 为准 |
| Q5b | TRAE `set` 超过 10 秒如何表现 | run 是否被误判失败 | `AcpClient` 改造 no-timeout；超时不 settle |
| Q6 | Goal 是否应进入 transcript | 编辑/历史/导出 | 各 provider 行为不同；前端只渲染 goal 条，不把 `/goal` 当普通消息 |
| Q7 | fork / clear-context / 编辑后 goal 的归属 | 数据一致性 | 尽力 clear + 删镜像 + 标 stale，不阻塞主操作 |
| Q8 | 多设备并发 set | 状态覆盖 | 服务层按 sessionId 串行化 + revision 单调；前端丢弃旧版本 |
| Q9 | 预算单位不统一 | UI 展示 | 本轮只展示原始数值与预算，不做跨 provider 归一 |
| Q10 | 运行期方法缺失（CLI 版本旧） | 静态能力位失真 | 统一降级为 `GOAL_UNAVAILABLE`，前端隐藏入口 |
| Q11 | Codex per-turn 进程退出后 goal 是否随 thread 持久化 | 镜像能否作唯一状态源 | M0 必测；不能持久化就把镜像当权威并标 `stale` |
| Q12 | abort goal run 后 harness 是否自动续跑 | 停止按钮是否可信 | 采用“abort = 隐式 pause”，并实测 Claude 无 pause 时的抑制效果 |

---

## 11. 附录 A：探针原始记录

### A.1 Claude SDK 类型

```ts
// sdk.d.ts:3658
type SDKActiveGoalMessage = {
  type: 'active_goal';
  value: {
    condition: string;
    iterations: number;
    set_at: number;
    tokens_at_start: number;
    last_reason?: string;
  } | null;
  uuid: string;
  session_id: string;
};
```

### A.2 Codex 实测

```json
// thread/goal/set { threadId, objective }
{ "goal": { "threadId": "...", "objective": "...", "status": "active", "tokenBudget": null, "tokensUsed": 0, "timeUsedSeconds": 0, "createdAt": 0, "updatedAt": 0 } }

// thread/goal/set { threadId, status: "paused" } → status: "paused"
// thread/goal/set { threadId, status: "active" } → status: "active"
// thread/goal/get { threadId } → { "goal": null | {...} }
// thread/goal/clear { threadId } → { "cleared": true }，通知 thread/goal/cleared
```

注意：`createdAt: 0` / `updatedAt: 0` 是未填充的占位，映射时一律置 `null`，不要 `new Date(0).toISOString()`（会显示 1970）。

### A.3 TRAE 实测

```json
// _session/goal { sessionId, action: "set", objective: "probe goal" }  // 长请求
// session/update -> session_info_update._meta.goal
{
  "objective": "probe goal",
  "status": "active",
  "tokenBudget": null,
  "tokensUsed": 0,
  "timeUsedSeconds": 0,
  "createdAt": 1797230985000,
  "updatedAt": 1797230985000,
  "controlMethod": "_session/goal"
}
// clear 后推送 goal: null
```

注意：TRAE 的 `createdAt/updatedAt` 是毫秒（`1797230985000`）。统一约定：进入映射层先归一成毫秒（小于 `1e12` 视为秒并乘 1000），`0`/缺失置 `null`，再转 ISO。

### A.4 关键代码位置

- 能力矩阵：`server/modules/providers/services/provider-capabilities.service.ts`
- Runtime 契约：`server/shared/interfaces.ts`
- 运行时分发：`server/modules/providers/services/provider-runtime.service.ts`
- WebSocket 帧分发：`server/modules/websocket/services/chat-websocket.service.ts`
- 广播：`server/modules/websocket/services/websocket-state.service.ts`
- ACP 客户端：`server/modules/providers/shared/acp/acp.client.ts`
- Claude runtime：`server/modules/providers/list/claude/claude-runtime.provider.ts`
- Codex app-server：`server/modules/providers/list/codex/codex-app-server.client.ts`
- TRAE runtime：`server/modules/providers/list/traecli/traecli-runtime.provider.ts`
- 会话仓储：`server/modules/database/repositories/sessions.db.ts`
- 数据库迁移：`server/modules/database/migrations.ts`
- 前端能力：`src/modules/chat/hooks/useChatProviderState.ts`
- 前端实时事件：`src/modules/chat/hooks/useChatRealtimeHandlers.ts`
- 共享事件契约：`shared/contracts/server-events.ts`（`GATEWAY_EVENT_KINDS`）
- 共享 goal 类型（新增）：`shared/contracts/goal.ts`
- 前端事件解码：`src/shared/serverEventDecoder.ts`
- run 注册表：`server/modules/websocket/services/chat-run-registry.service.ts`
- provider runtime 透传：`server/modules/providers/services/provider-runtime.service.ts`

---

## 审阅批注

### TRAE · `01a2738f-d160-7110-99b2-3d8e7934999b`

> [!IMPORTANT] §5.3 / §5.4 / §5.8：`reportGoalUpdate` 没有可用的上下文通道
> 方案把上报回调挂在 `ProviderRuntimeContext` 上，但该 context 只在 `run()` 时由 `provider-runtime.service.ts` 的模块私有 `createRuntimeContext` 构造，而 `IProviderRuntimeGoal` 的 `get/set/pause/resume/clear` 全部不接收 context。结果是 Codex 空闲 `pause`、TRAE 空闲 `clear` 这类不经过 run 的控制路径拿不到上报通道，服务层也收不到后续 `thread/goal/updated` / `session_info_update`。建议把上报 sink 作为 goal 方法的显式参数传入，并在 `provider-runtime.service.ts` 增加 goal 的 passthrough 与 context 工厂（当前该 service 只透出了 abort/steer/askSideQuestion 等）。另外 `completeRun` 的真实签名是 `completeRun(sessionId, { exitCode })`，方案里写的“complete”需要改成这个 API。

> [!IMPORTANT] §5.2 / §6.1：“前后端共用”与事件契约的落点不成立
> `server/shared/types.ts` 与 `src/shared/types.ts` 是两套独立文件，tsconfig 的 `@/*` 在前端指向 `src/`、后端指向 `server/`，前端不能 import 后端类型。`SideQuestion` / `SideQuestionEvent` 就是两侧各写一份的先例。`GoalSnapshot` / `GoalEvent` 应明确“两侧各写一份”，或把纯类型放根目录 `shared/contracts/`。此外 `kind: 'goal'` 必须登记到根目录 `shared/contracts/server-events.ts` 的 `GATEWAY_EVENT_KINDS`，否则 `encodeServerEvent` 会在首次发送时打出 “not in the wire contract” 告警；前端解码器 `src/shared/serverEventDecoder.ts` 也依赖同一白名单。§5.2 只提了 `src/shared/types.ts`，会漏掉这两处。

> [!IMPORTANT] §5.8.1 事实更正：`active_goal` 已在已知类型集合里
> `claude-runtime.provider.ts:78-92` 的 `KNOWN_CLAUDE_SDK_MESSAGE_TYPES` 已包含 `'active_goal'`（第 84 行），它不会落入 `reportUnknownProviderEvent`。需要改的是“在消息循环里拦截并映射”，而不是“加入已知类型”。按现状它会被静默吞掉，所以映射逻辑确实缺失，只是原因与方案描述不同。

> [!IMPORTANT] §3.1 / §7.1：Claude 无法区分“完成”与“清除”
> SDK 注释（`sdk.d.ts:3656`）明确写着 “reports met (clears) … value is null when the goal is cleared”，即**目标达成与用户清除都表现为 `value: null`**。这意味着 Claude 侧根本无法上报 `completed`，方案里的 `completed` 状态和“目标已完成”文案在 Claude 上很可能永远不出现；而达成目标会广播 `phase: 'cleared'`，UI 会显示“目标已清除”。建议明确 `completed` 只作前端推断或直接删掉，并区分“达成后自动清除”和“用户主动清除”的文案；否则 §7.1 的状态迁移表对 Claude 不可实现。

> [!WARNING] §5.8.3 / §3.3：TRAE 长请求会被 `AcpClient` 的 10s 超时打断
> `acp.client.ts` 的 `DEFAULT_REQUEST_TIMEOUT_MS = 10_000`，`request()` 的 `timeoutMs` 只能是数字，传 `0` 会立即超时——没有“无限等待”语义。TRAE 的 `set` 是持续到 goal 结束的长请求，若沿用默认值，10s 后 promise 会 reject，而 goal 仍在运行，goal run 会被误判为失败/完成。必须改造 `request` 支持 no-timeout（或显式传入一个足够大的值），并约定超时不得触发 run settle。

> [!WARNING] §5.5 / §5.8.2：Codex “进程内权威状态 + 重启自恢复”的假设与代码矛盾
> 本仓库的 Codex 是“一条连接驱动一个 turn、turn 结束进程即退出”的 per-turn app-server（见 `codex-app-server.client.ts:370` 与 `startCodexAppServerConnection`），`withAppServer` 还是请求即退的私有 helper（第 159 行）。因此 §5.5 的“Codex 状态可在进程重启后由 harness 自己恢复”未必成立，上一轮 turn 结束进程就已经没了。M0 必须补测：goal 是否随 thread 持久化、空闲 `get/set/pause` 是否必须先 `thread/resume` 再拉起新进程，以及每次控制拉一个进程的成本是否可接受。

> [!WARNING] §5.7：TRAE goal run 会占用 `chatRunRegistry` 的唯一运行槽
> `startRun` 在同一 session 已有 running run 时直接返回 `null`（`chat-run-registry.service.ts:264-290`），该状态同时决定 `isProcessing` 和 `chat.send` 的 `RUN_IN_PROGRESS`。goal `set` 注册 run 后，会话在目标运行期间会持续显示“处理中”，用户也无法再发普通消息；而 `chat.abort` 只调 provider abort、不清 goal。需要明确这是有意设计还是应改用独立的 goal 运行态，并补测 abort handler 是否认得这个 run、abort 后 run 如何 settle。§5.7 只写了“注册 run”，没写这些副作用。

> [!WARNING] §5.8.3：TRAE 状态映射会把未知终态当成 `active`
> `status: meta.status === 'paused' ? 'paused' : 'active'` 是“非 paused 即 active”的兜底。一旦 TRAE 推送 `completed` / `cancelled` / 其他终态，goal 会被错误地“复活”为 active。建议改成白名单映射，未知状态降级为 `completed`（或保留并打日志），不要默认 active。

> [!WARNING] §5.5 / §7.1：Claude 镜像会长期陈旧，且没有对账手段
> §5.8.1 自己也承认 Claude 的 `get` 只能靠活动 query。服务重启、或 goal 在 CloudCLI 不在线期间达成/清除时，`goal_json` 镜像会一直显示 active；§5.5 第 6 条的“首次打开与 provider 对账”对 Claude 没有可用的 provider 接口。建议为 Claude 定义镜像过期/降级策略（例如标注“上次已知状态，可能已过期”），不要让 UI 把陈旧镜像当成实时状态。

> [!NOTE] §5.5：持久化落地清单少了两处
> `sessions.db.ts` 用显式 `SESSION_ROW_COLUMNS`（第 46 行）和 `SessionRow` 类型（第 7 行）读取会话。只新增 `updateGoalJson/readGoalJson` 不够：`goal_json` 还要同时加进 `schema.ts`、`migrations.ts`、`SESSION_ROW_COLUMNS` 和 `SessionRow`（若 `getSessionById` 要读它），否则 SQL 的 SELECT 列表里永远看不到该列。

> [!NOTE] §5.6：“复用现有校验避免越权”表述过度
> `resolveSendTarget`（`chat-websocket.service.ts:191`）只校验 `sessionId` 存在、provider 有 runtime，并**不做用户归属校验**；本应用的会话本来就是全局的。建议改成“复用会话存在性与 provider 可用性校验”，不要承诺一个当前架构里不存在的授权能力。

> [!TIP] §6.1：`fetchProviderCapabilities` 这个函数不存在
> 能力拉取是 `useChatProviderState.ts` 内部内联的 fetch（约 387 行）并写入 `providerCapabilities` state，没有独立的 `fetchProviderCapabilities`。新增四个字段照 `supportsSideQuestions?: boolean` 的可选字段写即可；按文档里的函数名去找会落空。

> [!TIP] §2.2 / §5.3：`GoalStatus` 的 `'cleared'` 是死状态，`provider` 字段职责也不清
> §2.2 自己说 `cleared` 只作事件、快照永不持久化，那么 `GoalSnapshot.status` 上的 `'cleared'` 就没有合法生产者，建议删掉或拆成事件专用类型。另外 `GoalSnapshot.provider` 由只拿到 `sessionId` 的 runtime 填写容易写死，建议统一由服务层补全（与 `reportGoalUpdate` 的职责一致）。

> [!TIP] M0：Claude “运行中 steer `/goal`”应单列为待验证项
> Q1 只覆盖“空闲 query 能否把 `/goal` 当命令”。活动 turn 中的 set 走 `steerIntoTurn`（`claude-runtime.provider.ts:1430`），那是 priority `next` 的普通用户消息，CLI 是否仍按斜杠命令解析是另一个问题；不验证的话，运行中 set 可能只是把字面文本发给模型。

> [!TIP] §5.6：`chat_goal_accepted` 只在正文里被提了一句，没有定义
> TRAE 的 set 必须先 ack 再异步推进；否则前端只能靠乐观更新，之后超时/失败也没有对应事件。建议明确 ack 帧的字段，并决定是扩展 `GoalEvent.phase`（如 `accepted`）还是新增独立帧；同时说明多标签下 ack 与 `snapshot` 的先后顺序。

> [!TIP] §7.2：对 Claude 而言“操作前先 clear goal”不可行
> §5.7 已承认 Claude 没有独立控制通道，`clear` 可能只能推迟到下次运行。因此 clear-context / 编辑 / fork 前的“先 clear goal”需要降级方案：控制失败时直接删镜像并标记 stale，不要阻塞主操作，也不要让 UI 承诺“已清除”。

### Claude Code

> [!IMPORTANT] §5.6 / §6.2：`chat.goal.get` 没有请求-响应关联，广播事件也不带版本
> 现有 chat 协议是单向 fire-and-forget（`chat.steer` 也只是回 `chat_steer_accepted`），没有 requestId，所以 `chat.goal.get` 无法“返回”给调用方，只能广播一个 `kind:'goal'`。这会带出两个具体问题：(1) 标签页 A 发出 get 之后，标签页 B 的 `set` 成功并广播了新快照，A 那条旧快照后到会把新状态覆盖回去；(2) goal 事件走 `broadcastToConnectedClients`，不经过 `ChatSessionWriter`，因此没有 `seq`、不进 `chat.subscribe` 的 replay buffer，重连或新开标签只能靠重新 `get` 才拿到状态。建议给 `GoalEvent` 加单调 `revision`（前端丢弃小于已见版本的快照），并在 `useSessionGoal` 里监听 `websocket_reconnected` 重发 get；否则 §6.2“多标签：广播事件天然同步”只在两端都在线、且消息顺序恰好正确时成立。

> [!IMPORTANT] §6.2 / §5.9：goal 帧与 `GOAL_*` 错误码会被前端当成普通消息塞进 transcript
> `useChatRealtimeHandlers.ts` 的 `default: break`（约 472 行）后面是一段“其余消息一律走 store”的兜底：`shouldPersist` 只排除 complete/status/permission_*（约 529 行），所以任何新增 `kind` 只要没在 switch 里显式早退，就会被 `sessionStore.appendRealtime` 当成 `NormalizedMessage` 写进对话。`kind:'goal'` 必须在顶部 `case` 中处理并 `return`。更麻烦的是 `protocol_error` 分支（352 行）对未知 code 一律 `onSessionIdle(sid)` + `endTurn` + 追加一条错误行；`GOAL_UNAVAILABLE/GOAL_CONFLICT/GOAL_INVALID` 若复用 `sendProtocolError`，会在目标设置失败时把正在运行 turn 的 spinner 清掉，并在正文留下一条用户看不懂的英文错误。§5.9 写的是“表单内联错误”，实际需要在 hook 侧拦截这些 code，并在分发表里加白名单，方案应把这条列为必改点。

> [!IMPORTANT] §5.8.3：TRAE goal 必须同时登记 runtime 自己的 `activeRuns`
> `traecli-runtime.provider.ts` 的流式路由只认 `activeRuns`：417、430 行的 `onMessageChunk` / `onThoughtChunk` 都是 `activeRuns.get(acpSessionId)`，而这张表只在 `run()` 成功分支里 `set`（838 行）、在 finally 里 `delete`（908 行）。文档只说“注册 goal run（writer）”，如果理解成只调 `chatRunRegistry.startRun`，`agent_message_chunk` 会全部丢弃。另外 801 行的 `activeRuns.has` 是第二道并发闸门：goal 占着 `activeRuns` 时，`chat.send` 即使绕过 registry 也会被 runtime 以 “This session already has a running task.” 拒掉。两处都要覆盖，并明确 goal run 的 `ActiveRun` 需要哪些字段（`permissionMode`、`unattended`、`normalize`、`cwd`）。

> [!IMPORTANT] §5.7 / §5.8.1：Claude 空闲 set 缺少 run 选项来源
> `dispatchRun` 交给 runtime 的 `runtimeOptions` 是 `{...clientOptions, sessionId, cwd, projectPath}`（`chat-websocket.service.ts:306-323`），其中 `model/effort/permissionMode/toolsSettings` 全部来自客户端帧；`mapCliOptionsToSDK`（`claude-runtime.provider.ts:329`）正是读这些键决定 cwd、permissionMode 与 tools 设置。而 `IProviderRuntimeGoal.set(sessionId, { objective, tokenBudget }, writer)` 根本不携带它们。Claude 空闲 set 新起的 query 如果不从会话行重建（`SESSION_ROW_COLUMNS` 里有 model/effort/permission_mode，project_path 也在），目标轮会跑在错误目录，或以 `default` 权限在无人审批的 headless turn 里卡住。建议在 §5.3 明确 goal options 由服务层从 `sessions` 行合成，并说明是否调用 `recordSessionSelection`、按什么 `unattended` 值执行。

> [!WARNING] §5.7：abort 与“goal 仍 active”叠加会让停止按钮看起来失灵
> 方案写的是 abort 只调 provider abort、不清 goal。但 TRAE/Claude 在 turn 被取消后若 goal 仍为 active，harness 会立即判定“未完成”并开始下一轮，而 `chat.abort` 处理只用 `completeRunIfCurrent` 结束当前 run（`chat-websocket.service.ts:720`）。结果是用户点一次停止，几秒后会话又被新一轮跑起来，且没有对应的 `chat.send` 可解释。建议明确 abort 期间对 goal 的抑制策略（abort 后暂停自检直到下一次用户消息，或把 abort 视作隐式 pause 并广播 `paused`），至少不要让 UI 显示“已停止”而 harness 还在续跑。

> [!NOTE] §3.2 / §6.3：Codex 的 `set` 不启动 turn，UI 语义与另两家不同
> §3.2 实测明确“set 立即返回，不启动 turn”。也就是说 Codex 上设完目标，用户不发消息就什么都不会发生；而 TRAE 的 set 是长 turn、Claude 的 set 会起 query。§6.3 的 GoalBar 只按 `status` 渲染“进行中/已暂停”，两家会显示成同一个东西。建议文案区分“目标已登记（等待下一轮）”与“正在执行”，或在能力位里再加一个 `goalStartsImmediately`，别让用户设完目标干等。

> [!NOTE] §2.2 / A.2 / A.3：时间戳单位与 Claude 的用量字段没有统一
> A.3 的 TRAE 是毫秒（`1797230985000`），A.2 的 Codex probe 返回 `createdAt: 0`（多半是未填充的占位），Claude 的 `set_at` 单位文档里没写。映射层若直接 `new Date(x).toISOString()`，Codex 会显示 1970、Claude 若给的是秒则会差 1000 倍。建议在 §5.8 统一“先归一成毫秒再转 ISO”。另外 Claude 只有 `tokens_at_start`，没有当前 token 数与起始时间，`tokensUsed` / `timeUsedSeconds` 对 Claude 只能恒为 null（SDK 注释说明 `active_goal` 每次判定都会重发并累加 `iterations`，可当轮次心跳，但不是实时用量来源），§2.2 的字段注释最好写清。

> [!NOTE] §4 / §6.1：能力位要改 11 个 provider 条目，前后端类型是两份手抄
> 后端 `ProviderCapabilities` 是必填全量的 `Record<LLMProvider, ProviderCapabilities>`（`provider-capabilities.service.ts:11`、`:73`），新增 4 个字段意味着 claude/cursor/codex/opencode/workbuddy/dsh/pi/zcode/omp/openclaw/traecli 全部要补，漏一个就是编译错误——这是好事，但 §4 的矩阵只列了四行，照表实现会以为只改四家。前端 `useChatProviderState.ts:99` 的 `ProviderCapabilities` 是另一份手写类型且字段全 optional，`providerCapabilities?.[provider]?.supportsGoal` 在字段漏配时会静默变 false。建议把“两处类型 + 11 个条目”写进落地清单。

> [!TIP] §7.1：“会话删除时尽力 clear”要避开批量删除路径
> `deleteSessionsByProjectPath`（`sessions.db.ts:1419`，由 `project-delete.service.ts:85` 调用）是一条 SQL 删掉整个项目的所有会话，不经过单会话删除路径。若按 §7.1 在每个删除点串行调用 provider clear，删一个项目可能拉起 N 次 CLI 进程。建议改成：删除只清镜像，provider 侧不主动 clear；或在有 goal 镜像且 runtime 已连接时才尝试，且不阻塞删除。

---

## 12. 审阅意见处理结果

本节逐条回应上两轮批注（TRAE 16 条、Claude Code 9 条），并给出落点。状态：**已采纳** = 文档已改；**部分采纳** = 改了设计但保留取舍；**不采纳** = 说明理由。

### 12.1 TRAE 批注

| # | 批注摘要 | 状态 | 落点 / 处理 |
| --- | --- | --- | --- |
| 1 | `reportGoalUpdate` 没有可用上下文通道 | 已采纳 | §5.3 改为每个 goal 方法显式传 `GoalReportSink`；§5.3 要求 `provider-runtime.service` 增加 goal passthrough；`completeRun` 签名按真实 API 更正 |
| 2 | 前后端共用类型与事件契约落点不成立 | 已采纳 | §5.2 改为根目录 `shared/contracts/goal.ts`；登记 `GATEWAY_EVENT_KINDS`；补 `serverEventDecoder` 测试 |
| 3 | `active_goal` 已在已知类型集合 | 已采纳 | §3.1 / §5.8.1 更正为“已在 `KNOWN_CLAUDE_SDK_MESSAGE_TYPES`，缺的是拦截映射”；§8 测试同步 |
| 4 | Claude 无法区分完成与清除 | 已采纳 | §2.2 / §3.1 / §5.8.1 / §7.1 删除 Claude 的 `completed` 假设，统一“目标已结束”；UI 文案同步 |
| 5 | TRAE 长请求被 ACP 10s 超时打断 | 已采纳 | §5.8.3 增加 `request(timeoutMs: number \| null)` 改造，`set` 用 no-timeout，超时不 settle；§9 M0 / §8 测试覆盖 |
| 6 | Codex 进程内权威状态 + 重启自恢复与代码矛盾 | 已采纳 | §3.2 / §5.5 / §5.8.2 改为 per-turn 进程描述；M0 增加跨进程 `thread/resume` + goal 持久化验证 |
| 7 | TRAE goal run 占用唯一运行槽 | 已采纳 | §5.7 明确 goal run 占用 registry 是有意设计，并补 `chat.send` 返回 `RUN_IN_PROGRESS`、abort 隐式 pause；§8 测试覆盖 |
| 8 | TRAE 状态映射会把未知终态当 active | 已采纳 | §5.8.3 改为白名单映射，未知状态保留上一条并打日志 |
| 9 | Claude 镜像长期陈旧且无对账手段 | 已采纳 | §5.5 增加 `stale` 策略；§5.4 对账限定为 Codex/TRAE；§6.3 stale 文案与隐藏暂停/恢复 |
| 10 | 持久化清单漏 `SESSION_ROW_COLUMNS` / `SessionRow` | 已采纳 | §5.5 明确四处同改，并补 JSON 容错与测试项 |
| 11 | “复用现有校验避免越权”表述过度 | 已采纳 | §5.6 改为“只校验会话存在性与 provider 可用性，不做用户归属校验” |
| 12 | `fetchProviderCapabilities` 不存在 | 已采纳 | §6.1 改为 `useChatProviderState.ts` 内联 fetch + 手写类型 |
| 13 | `'cleared'` 是死状态、`provider` 字段职责不清 | 已采纳 | §2.2 已删 `cleared`；§5.4 明确 `provider` 由服务层补全 |
| 14 | Claude 运行中 steer `/goal` 应单列待验证 | 已采纳 | §3.1 / §9 M0 / §10 Q1b 单列 |
| 15 | `chat_goal_accepted` 只在正文提了一句 | 已采纳 | §5.6 定义独立 ack 帧、字段、只发发起方、登记事件白名单，并说明与 revision 的顺序关系 |
| 16 | 对 Claude “操作前先 clear goal”不可行 | 已采纳 | §7.2 改为尽力 clear + 删镜像 + 标 stale，不阻塞主操作，不承诺“已清除” |

### 12.2 Claude Code 批注

| # | 批注摘要 | 状态 | 落点 / 处理 |
| --- | --- | --- | --- |
| 17 | `chat.goal.get` 无请求-响应关联、事件无版本 | 已采纳 | §5.2 增加单调 `revision` 与可选 `requestId`；§6.2 增加乱序丢弃与 `websocket_reconnected` 重发 get |
| 18 | goal 帧与 `GOAL_*` 错误码会被当成普通消息 | 已采纳 | §5.9 明确不走 `sendProtocolError`，改 `phase:'error'`；§6.2 要求 switch 顶部早退；补前端测试 |
| 19 | TRAE 必须同时登记 runtime 的 `activeRuns` | 已采纳 | §5.7 列两处登记与 `ActiveRun` 必填字段；§8 测试覆盖流式 chunk |
| 20 | Claude 空闲 set 缺少 run 选项来源 | 已采纳 | §5.3 增加 `GoalRunOptions`；§5.4 由服务层从 sessions 行合成；§5.8.1 使用该参数 |
| 21 | abort 与 goal active 叠加导致“停了又跑” | 已采纳 | §5.7 / §7.1 采用“abort goal run = 隐式 pause”；§10 Q12 记录待实测项 |
| 22 | Codex `set` 不启动 turn，UI 语义不同 | 已采纳 | §4 增加 `supportsGoalStartsImmediately`；§6.3 区分“已登记”与“正在执行” |
| 23 | 时间戳单位与 Claude 用量字段未统一 | 已采纳 | §2.2 / §5.8.3 / A.2 / A.3 统一“先归一到毫秒，0/缺失为 null”；Claude 用量字段注明恒为 null |
| 24 | 能力位要改 11 个 provider，前后端两份手抄 | 已采纳 | §4 写成落地清单；§6.1 写明第二份可选类型 |
| 25 | 删除路径要避开批量删除 | 已采纳 | §5.5 / §7.1 区分单条与按项目批量删除 |

### 12.3 仍需 M0 实测才能定稿的点

以下不是文档缺陷，而是必须用真实 harness 验证后才能拍板的实现细节，已在 §9 M0 与 §10 登记：

- Claude 空闲 `/goal` 与运行中 steer `/goal` 两条路径是否都被 CLI 当命令解析。
- Codex 跨进程 `thread/resume` 后 goal 是否仍存在；空闲控制每次拉起进程的成本。
- TRAE `set` 超过 10 秒、pause/clear 对 `set` promise 的影响。
- 三家 provider 的 `set` 是否接受 `tokenBudget`，以及时间戳单位。
