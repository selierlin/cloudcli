# T3 Code 架构 / 多客户端一致性 / 通信协议 —— 借鉴调研

- 调研日期：2026-12-05
- 调研对象：T3 Code（`/Users/selier/Projects/open_projects/t3code`，commit 快照）
- 目标项目：CloudCLI（`/Users/selier/Projects/open_projects/cloudcli` v1.37.11）
- 前置文档：`docs/research/CloudCLI借鉴Orca能力-方案.md`（A/B/C/D/E 工作包）
- 结论边界：只回答「架构、多端、协议」这一维度哪些值得借；不重评 Orca 方案已定的安全/编排/事件工作包，不涉及 UI 与 Provider 适配细节。

---

## 0. 一页结论

| # | T3 Code 的做法 | CloudCLI 现状 | 结论 | 优先级 |
|---|---|---|---|---|
| 1 | 单一 `packages/contracts` 定义全部 wire 类型与校验 | 两侧手写类型，`NormalizedMessage` 定义两份，`ServerEvent` 是 `kind?: string` | **最值得借**：共享契约 + 边界校验 | P0 |
| 2 | 连接时用 `orchestrationProtocol` + 环境描述符能力表做版本协商 | 只有 `/health` 的 `version`，仅用于提示重启 | **最值得借**：协议版本 + 能力协商，成本极低 | P0 |
| 3 | WS 用 HTTP 换取的短期 ticket，token 不进 URL；每条 RPC 声明 scope | OSS 模式 JWT 直接放 `/ws?token=`，一条连接获得全部能力 | 借机制，不必借 DPoP/Effect | P1 |
| 4 | 断线续传是显式契约：`afterSequence` / `snapshotSequence` / `snapshot-required` + HTTP 回退 | 聊天 run 已有 `seq`+内存回放；侧栏/项目事件无游标；回放超限后语义不明 | 补齐「gap 即全量快照」的契约 | P1 |
| 5 | 连接监督者是唯一重试 owner；先探测后替换；连接健康 ≠ 数据新鲜 | 重连逻辑在 `WebSocketContext`，各 feature 自行处理 `websocket_reconnected` | 借三条规则，成本低 | P1 |
| 6 | 配对 secret 放 URL fragment，用后清除；一次性配对链接 + 深链 | 移动端手填服务器 URL，桌面端保存 URL 配置 | 借 onboarding 细节 | P2 |
| 7 | 环境 ID 与路由解耦：同一环境多路由（LAN/Tailscale/隧道）探测选路 | 每个 tab/页面整体加载一个 server origin，无路由目录 | 仅当产品确定做「单 UI 多机」再借 | P2（条件） |
| 8 | 桌面端远程环境的 localhost 走固定 SOCKS5 预览隧道 | 远程环境整体加载远端 origin，本机/远端 localhost 语义会串 | 仅当做远程预览再借 | P2（条件） |

**最不该借**：把 CloudCLI 整体改造成 T3 的形态——Effect RPC + 单 WS 承载 268 个方法 + React Native 三端共享 runtime。这是重写，不是借鉴；Orca 方案已明确不换移动端形态，且 CloudCLI 的「同源 Web 薄壳」是刻意选择。

---

## 0.1 假设与判定口径

- A1：CloudCLI 继续以**服务端为真值、同源 Web 为主客户端**。移动端是 Capacitor 薄壳，Electron 是 BrowserView/本地 server；不换 RN、不换状态层。
- A2：远程/多机是否产品化未定。C7（多路由）、C8（预览隧道）标「条件项」，不进入默认路线。
- A3：CloudCLI 的 Express REST + 单 WS 传输本身**不需要推翻**；借鉴的是 wire 契约、协商、续传语义与鉴权细节。
- 重叠判定：Orca 方案已覆盖的，只写「t3 更优的补充」；已有结论不重复。

---

## A. T3 Code 现状（怎么做的）

### A1. 顶层结构与依赖方向

T3 是典型「应用 + 共享包 + 原生模块」的 monorepo：

- `apps/server`：环境控制面，拥有 provider 进程、终端、Git、checkpoint、持久化与项目文件。
- `apps/web`：React SPA，可被 server 静态托管，也可由 Electron 以应用内协议加载。
- `apps/desktop`：Electron 壳，**打包并启动 server**，renderer 加载同一份 web 构建产物。
- `apps/mobile`：Expo / React Native 客户端，消费同一份 contracts 与 client-runtime。
- `apps/docs`、`apps/marketing`：站点与文档，不参与运行链路。
- `packages/contracts`：**唯一的 wire 边界**。
- `packages/client-runtime`：web/desktop/mobile 共享的连接与领域状态。
- `packages/provider-*`、`source-control-*`：能力适配层。
- `packages/ssh`、`packages/tailscale`：主机可达性。
- `native/*`：ghostty-vt、resource-monitor、平台原生能力。

依赖方向被写成硬约束：

> Server owns processes/state; client-runtime owns shared connection and domain state; contracts is the typed wire boundary; providers stay behind an adapter.
> —— `docs/internals/01_architecture.md:3-21`

`client-runtime` 还用「无根导出 + 窄子路径」强制边界，应用只能按域导入：

> The package intentionally has no root export. Applications should import the narrowest relevant subpath.
> —— `packages/client-runtime/README.md:3-4, 34-37`

桌面端与浏览器端复用不是「共享代码片段」，而是**同一份 web 构建产物**：`DesktopWindow` 用 `applicationUrl` 直接 `loadURL`（`apps/desktop/src/window/DesktopWindow.ts:465, 933`），生产环境是 `t3code://app/` 这类应用协议（测试中可见，`DesktopWindow.test.ts:552-584`）。server 同时托管 web 静态资源（`apps/server/src/http.ts:709-745`）。移动端则通过 `@t3tools/client-runtime` 与 `@t3tools/contracts` 接同一套语义（`apps/mobile/package.json` 依赖，`apps/mobile/src/connection/runtime.ts:1-16`）。

### A2. 服务端：Effect services + 薄传输

启动入口把 Node HTTP、WS、静态资源、MCP、CLI 都挂在同一个 Effect 层图上（`apps/server/src/server.ts:1-120`；`apps/server/src/bin.ts:1-60`）。模块按域划分：`provider/`、`orchestration-v2/`、`terminal/`、`git/`、`preview/`、`peer/`、`device/`、`auth/`…

关键纪律是**能力 = service 方法，传输只做解码/调用/映射错误**：

> A capability is a method on a service. A transport handler does three things: decode the request, call one service method, and map the service's typed errors. Users trigger it from WebSocket, agents through MCP, scheduled tasks and CLI too.
> —— `docs/internals/02_effect-services.md:5-30`

WS 侧只有一个 RPC 组（`WsRpcGroup`，`packages/contracts/src/rpc.ts:2607`），组级中间件做鉴权（`RpcScopeAuthorization`，`rpc.ts:2602-2605`），服务端在 `apps/server/src/ws.ts:4005-4067` 挂载 `GET /ws` 并用 `RpcServer.make` 提供协议。HTTP 只承担快照、上传、预览、OAuth 等「非实时/大块」流量（`packages/contracts/src/environmentHttp.ts:589-640`，61 个端点）。

一个可量化的对照：T3 contracts 里约 **268 个 RPC 方法**、**61 个 HTTP 端点**；CloudCLI 约 **220 条 Express 路由** 加 **6 个 WS 入站类型**。数量级相近，差别不在多少，而在**是否有一个可校验、可版本化的边界**。

### A3. 契约、版本与能力协商

这是本维度最值得看的三层：

1. **Schema 即契约**：所有 RPC 用 Effect Schema 声明 payload/success/error（`packages/contracts/src/rpc.ts` 全文），客户端 `RpcClient.make(WsRpcGroup)` 直接得到类型化调用（`packages/client-runtime/src/rpc/protocol.ts:1-15`）。服务端解码失败就是协议错误，不会把未知帧当业务数据处理。
2. **协议版本**：`ORCHESTRATION_PROTOCOL_VERSION = 2`，WS 查询参数 `orchestrationProtocol=2` 必带；不匹配直接 **426**（`packages/contracts/src/environment.ts:14-17`；`apps/server/src/ws.ts:4028-4036`；`hasCompatibleOrchestrationProtocol` 在 `ws.ts:837-841`）。客户端有对称检查：服务端版本更高 → 「客户端太旧」；更低 → 「服务端太旧」，并在可自更新时提示升级（`packages/client-runtime/src/connection/compatibility.ts:15-45`）。
3. **能力表**：`GET /.well-known/t3/environment` 返回 `ExecutionEnvironmentDescriptor`，含 `environmentId`、`serverVersion`、`orchestrationProtocolVersion`、`databaseMigration`、`capabilities`（`packages/contracts/src/environmentHttp.ts:589-593`；`packages/contracts/src/environment.ts:241-252`）。能力是细粒度布尔/结构，例如 `shellThreadFamilies`、`shellOlderSettled`、`threadForceStop`、`attachmentUploads`、`accessTokenRenewal`（`environment.ts:89-130`）。客户端据此**隐藏**而不是失败一个不支持的功能。

此外 WS 还带 `clientCapabilities=`，让服务端只对声明过的客户端下发可选字段（`apps/server/src/ws.ts:845-852`；`packages/client-runtime/src/connection/compatibility.ts:47-60`）。这是「服务端可独立升级、客户端可独立升级」的实际落地方式。

### A4. 多端一致性：共享 runtime + 平台能力注入

`packages/client-runtime` 把「连接、鉴权、RPC、领域状态」做成平台无关层，只把平台差异抽象成 Effect Context 服务：

- `CloudSession`、`RelayDeviceIdentity`、`ClientPresentation`、`PrimaryEnvironmentAuth`、`SshEnvironmentGateway`（`packages/client-runtime/src/platform/capabilities.ts:20-100`）。
- web 提供 DOM/浏览器实现；mobile 提供 Expo `Network` / `AppState` / 移动存储实现，SSH 明确返回 `unsupported`（`apps/mobile/src/connection/platform.ts` 尾部）。
- `Connection.layerWithOptions` 组合这些能力（`packages/client-runtime/src/connection/layer.ts:77-128`）。
- 领域状态以 `state/<domain>` 的 Atom 构造器暴露，但由应用自己的 runtime 实例化（`packages/client-runtime/README.md:16-27`）。

因此「重连/多环境行为不会在 web、desktop、mobile 各写一套」：

> Web, desktop, and mobile share one connection owner per environment… Keeping retry and session ownership here prevents competing reconnect loops.
> —— `docs/internals/09_connection-runtime.md:3-5`

移动端的具体复用点：`apps/mobile/src/connection/runtime.ts:1-70` 使用共享 `Connection` 与 `state/threads`、`state/shell`；`apps/mobile/src/state/threads.ts:1-35` 直接调用 `createEnvironmentThread*Atoms`。状态键是 **(environmentId, threadId)** 复合键，不是裸 threadId（`apps/mobile/src/lib/scopedEntities.ts:7`；contracts 里也有 `ScopedThreadRef`，`packages/contracts/src/environment.ts:296-302`）。

同时，移动端有依赖图测试，禁止跨层反向依赖并检测静态 import 环（`apps/mobile/src/dependency-graph.test.ts:1-160`）。这类约束让「多端一致」不只靠自觉。

### A5. 连接模式：身份与路由解耦

T3 把「怎么到达」与「连到哪台机器」分开：

- 连接目标有 `Primary`、`Relay`、`Bearer`、`SSH` 四类；每个目标带 profile、凭据和可选替代路由（`packages/client-runtime/src/connection/catalog.ts:1-90`）。
- 环境 ID 跨重启、跨端点变化保持不变；路由只是不可信提示，连上后必须验证对方确实是期望的 `environmentId`（`docs/internals/05_remote.md:7-20`）。
- 同一环境可有多路由（LAN、Tailscale、公网、SSH、T3 Connect），客户端探测后选最快可用路由，回家后回切；改动路由集合会撤销 PR 路由信任，重排不会（同上）。
- 配对：secret 放 URL **fragment**（`#token=`），不进查询串、不进日志/Referer；用后从 history 删除（`packages/shared/src/remote.ts:5, 148-172`；`apps/web/src/hostedPairing.ts:53-84`）。
- T3 Connect：relay 只做身份/链接/bootstrap/隧道分配，**数据面直连环境**；bootstrap 凭据绑定 DPoP，relay 看不到 session token（`docs/internals/06_t3-connect.md:3-30`）。
- SSH：桌面端自举远端 runtime、复用或启动 server、自动端口转发（`packages/ssh/src/tunnel.ts:1-120`；`docs/user/remote-access.md`）。
- 鉴权：WS 握手不等于授权全部方法；每条 RPC 在 `RpcAuthorization.ts` 声明并检查 scope；client 侧有一份共享的 `CLIENT_GUARDED_RPC_SCOPES` 做预判（`packages/contracts/src/clientRpcPermissions.ts:15-40, 114-150`；`docs/internals/04_environment-auth.md:28-31`）。
- WS 用 HTTP 换取的短期 ticket：`POST /api/auth/websocket-ticket`（`packages/contracts/src/environmentHttp.ts:619-631`），长期 token 不出现在 socket URL（`docs/internals/04_environment-auth.md:28-30`）。

### A6. 断线续传与快照

T3 把「重连后拿什么」写成契约，而不是隐式约定：

- 订阅输入带 `afterSequence`；服务端能从游标续传就续传，不能就回 `snapshot-required`，客户端改走 HTTP gzip 全量快照（`packages/contracts/src/orchestrationV2.ts:4408-4432`）。
- 快照带 `snapshotSequence`；客户端记录它，后续事件从该序列续（`orchestrationV2.ts:2682-2695, 4554-4562`）。
- 快照可以是**有界/部分**的：省略 idle subagent、older settled threads，并另行提供 family/shelf/search 查询；因此「快照里没有」不等于「被删除」（`docs/internals/09_connection-runtime.md:33-45`；`orchestrationV2.ts:4418-4430`）。
- 客户端用能力位（`acceptBoundedSnapshot`、`acceptDedupedBodies`、`acceptCompactIds` 等）声明自己能处理哪些压缩/裁剪形式（`orchestrationV2.ts:4529-4540`）。
- RPC session 自身有 ping 超时与 initial-config 就绪语义（`packages/client-runtime/src/rpc/session.ts:54-68`；`PING_TIMEOUT = 15 seconds` 在 `protocol.ts:10-13`）。

### A7. 「服务端为真值」的显式约束

- 线程结算由 server 拥有；客户端渲染持久化的 settlement，不用本地时钟或 PR 缓存推导（`docs/internals/01_architecture.md:55-70`）。
- 设置归属：客户端偏好归客户端，环境默认与项目覆盖归所属 server；目标环境不可用时**不得回退到另一个环境**；「All environments」只是显式批量编辑，不是全局同步（`01_architecture.md:23-28`）。
- 命令 ack 只表示「意图已提交」，不表示副作用完成；副作用由 effect worker 在事务后执行（`01_architecture.md:30-45`）。这条与 Orca B1 的编排状态机语义一致，本报告不展开。

---

## B. 与 CloudCLI 的差异（CloudCLI 现在怎么做）

### B1. 拓扑与构建

| 维度 | T3 Code | CloudCLI | 差异影响 |
|---|---|---|---|
| 形态 | pnpm monorepo，apps/packages 分层 | 单 npm 包，`server/` + `src/` 两个 TS 项目，无 workspaces | 无共享包边界；只能靠根 `shared/` 与 lint 约束 |
| 服务端 | Effect service 图 + 1 个 WS RPC 面 + HTTP 快照 | Express 单进程，220 条 REST + 1 个 WS server 按 pathname 分 4 路 | CloudCLI 的 REST 更简单；缺口在契约与协商，不在传输形态 |
| Web | server 托管，桌面/浏览器同构建 | 同样由 server 托管，`vite` 构建 | 一致，无需改 |
| 桌面 | Electron 打包并启动 server，renderer 加载应用协议 URL | Electron 启动本地 server，每个目标一个 BrowserView `loadURL` | 形态等价；CloudCLI 的远程目标也是整页加载 |
| 移动 | RN 客户端，共享 client-runtime/contracts | Capacitor WKWebView 加载远端 server 的完整 Web 应用 | CloudCLI 更省维护；代价是没有平台能力抽象与原生状态层 |

证据：CloudCLI `package.json` 无 `workspaces`（根目录）；`server/` 与 `src/` 各自 `tsconfig`，别名 `@` 分别指向两侧（`tsconfig.json:10-14`，`server/tsconfig.json`）；根 `shared/` 目前只有 `networkHosts.js`，但已被两侧共同 include（`server/tsconfig.json` 的 `include` 含 `../shared/**/*.ts`，根 `tsconfig.json` 的 `include` 含 `shared`），这是后续放契约的现成落点。

### B2. Wire 协议

| 维度 | T3 Code | CloudCLI | 差异 |
|---|---|---|---|
| 帧定义 | Effect Schema + RpcGroup，未知帧解码失败 | `kind` 下行 / `type` 上行，`ServerEvent` 为 `kind?: string` + 索引签名（`src/shared/types.ts:322-328`） | 无运行时校验；未知 `kind` 会落入默认分支被 `appendRealtime`（`useChatRealtimeHandlers.ts:247-270, 515-527`） |
| 类型来源 | `packages/contracts` 单一来源 | `server/shared/types.ts` 与 `src/shared/types.ts` 各写一份：`NormalizedMessage` 在 `server:564`、`src:765`；`MessageKind` 在 `server:253`、`src:979` | 天然漂移；重构/加字段需改两处 |
| 入站消息 | 268 个 RPC + 流式订阅 | 6–8 个 `type`：`chat.send/edit-send/steer/abort/stop-task/subscribe/permission-response`（`chat-websocket.service.ts:977-1012`） | CloudCLI 刻意小协议；不必扩大，但需要类型化 |
| 版本协商 | `orchestrationProtocol` + 426 + descriptor 能力表 | `/health` 只返回 `version/installMode`（`server/index.ts:215-222`），前端只用来提示重启（`useVersionCheck.ts:35-50`） | 新旧客户端/服务端混连无明确语义 |
| 错误 | 每个 RPC 有 typed error union | `protocol_error` + `UNKNOWN_MESSAGE_TYPE` / `INTERNAL_ERROR`（`chat-websocket.service.ts:1011-1020`） | 可接受；类型化后更利于客户端分支 |
| REST | HTTP 只做快照/大块/上传 | 历史、列表、设置、Git、provider 等全部 REST | 合理，不建议迁移到 WS |

### B3. 多端状态与作用域

- CloudCLI 的「一致」来自**同一份 Web 构建**：移动端选择服务器后 WKWebView 直接导航到该 origin，登录/API/WS 全部同源工作（`mobile/README.md:7-12`；`capacitor.config.ts:17-43`）。Electron 同理，每个目标一个 BrowserView（`electron/tabs.js:14-38`；`electron/viewHost.js:46`）。
- 该方式下平台差异由 WebView/Electron preload 吸收，**没有** T3 那种 `Connectivity/Wakeups/Storage/CloudSession` 抽象，也没有跨端共享的连接监督者。单端单 server 时这不是问题。
- 状态以 `sessionId` 为唯一键：`useSessionStore` 用 `Map<string, SessionSlot>`（`useSessionStore.ts:960`），全仓 `environmentId` 出现次数为 **0**。一旦出现「同一 UI 连多台服务器」，所有 Map、路由、缓存、草稿都要补复合键；这是 T3 用 `ScopedThreadRef` 提前规避的成本。
- 桌面多目标目前是「多 tab、各自整页加载」（`electron/main.js:784` 远程菜单；`tabs.js:14-38`），不是「单 UI 内多环境实时切换」。

### B4. 多环境与远程

- Electron 维护 `serverProfiles`（本地/自定义服务器 URL）与云端 `environments`，点击后整页加载目标；`lastActiveServerId` 用于冷启动还原（`electron/localServer.js:134, 292, 614-635`；`electron/main.js:178-199, 574, 647`）。
- 移动端是「服务器选择页 → 导航到该 origin」，无配对 secret、无一次性链接、无多路由探测（`mobile/README.md:7-12`）。
- 云端环境走 control plane 的 `launch_url`，桌面端也可直接加载（`electron/cloud.js:48-66`；`electron/main.js:690-715`）。
- 结论：CloudCLI 有「多服务器」，但没有 T3 的「环境身份 + 路由目录 + 故障切换 + 配对」抽象。是否补，取决于产品是否要把「一个客户端同时管理多台」做成核心。

### B5. 鉴权

- 所有 WS path 在 upgrade 时统一鉴权一次；platform 模式取 DB 第一个用户并忽略 token；OSS 模式先取 `?token=`，再取 `Authorization`（`server/modules/websocket/services/websocket-auth.service.ts:32-48`）。
- 客户端 OSS 模式把 JWT 拼进 `/ws?token=`（`src/shared/context/WebSocketContext.tsx:69-77, 158-162`）。
- HTTP 侧是单一 7 天 JWT + 半程自动续期（`server/modules/auth/auth.middleware.ts:22-80`），没有按方法/资源的 scope 表，也没有「握手不授权全部方法」的概念。
- 与 T3 的差别不在「有没有鉴权」，而在：token 位置、方法级授权、票据生命周期、设备撤销。设备/scope 的整体方案已在 Orca A2 覆盖；T3 的**具体机制**（ticket + 共享 scope 表）比 Orca 描述更可落地。

### B6. 续传

- 聊天：每 run 一个 `seq`，内存保留 5000 条、完成后 5 分钟；重连发 `chat.subscribe(lastSeq)` 回放；超限则回退 REST 历史（`chat-run-registry.service.ts:61-78, 121-155`；`docs/architecture/01-websocket-transport.md:41-55`；`docs/architecture/02-realtime-stream.md:11-21`）。
- 侧栏/项目：靠 `session_upserted`、`loading_progress` 增量 + 重连后 `websocket_reconnected` 触发 refetch，没有全局游标或「gap 必须全量」的显式返回。
- 终端：`ptySessionsMap` 内存保存，回放缓冲 5000 行，无连接 30 分钟回收（`shell-websocket.service.ts:29-35, 565-588, 742-765`）。
- 结论：聊天路径已有 80% 的 T3 语义；缺口在**非聊天事件**与**回放失效后的显式降级**。

---

## C. 可借鉴项清单

> 每项均给「优先级 / 成本 / 风险 / 验收」。成本按 CloudCLI 单仓、无 workspace 的现状估算。

### C1. 统一 wire 契约（单一来源 + 边界校验）

- **优先级**：P0
- **成本**：中（类型迁移面大，但可分步）
- **做法**：
  1. 在根 `shared/contracts/` 建契约目录（两侧 tsconfig 已 include `shared`，零构建改造）。
  2. 第一批只覆盖：WS 下行 `ServerEvent`（按 `kind` 的判别联合）、WS 上行消息、`NormalizedMessage`、`SessionEvent`、`ChatAttachment`。
  3. 服务端出口统一 `encodeServerEvent()`，客户端入口统一 `decodeServerEvent()`；未知 `kind` 记录计数并**丢弃**，不再 `appendRealtime`。
  4. REST DTO 第二批迁移；用类型别名让旧路径逐步收敛，不做一次性大爆炸。
- **风险**：两侧别名/构建差异；`server` 不能 import `src`（已由 tsconfig exclude 强制）；类型迁移期出现重复定义。
- **验收**：
  - 全仓 `NormalizedMessage` 只有一处定义；
  - 契约新增字段导致两端 typecheck 同时失败；
  - 注入未知 `kind` 帧，客户端不产生空行/脏行，日志有计数；
  - `npm run typecheck` 与 `test` 绿。
- **与 Orca 关系**：Orca C2 是「provider 事件生命周期契约」，本项是**wire 类型层**，不重叠；C2 落地时可直接复用本项的类型机制。

### C2. 协议版本 + 环境描述符 + 能力协商

- **优先级**：P0
- **成本**：低（1 个端点 + 1 个查询参数 + 客户端 UI 分支）
- **做法**：
  1. 新增 `GET /api/environment`（或 `/.well-known/cloudcli/environment`），返回 `{ serverVersion, protocolVersion, capabilities }`；`environmentId` 现在可不做，但要预留字段语义。
  2. WS 连接带 `?protocol=2`；不匹配返回 **426** 与可读原因，客户端显示「客户端/服务端需升级」，而不是静默半功能。
  3. 能力表先放 3–5 个真实分歧点（例如 `streamingSteer`、`sideQuestion`、`scheduledMessages`），客户端按能力隐藏入口。
  4. 客户端启动时先拉描述符，再决定是否建 WS；描述符缓存带 TTL。
- **风险**：兼容矩阵长期维护；描述符泄露内部信息（只放版本/能力，不放路径/密钥）。
- **验收**：
  - 旧客户端连新服务端：收到 426 并给出明确提示；
  - 新客户端连旧服务端：不支持的功能被隐藏，不点出 500；
  - 描述符不包含任何路径、token、主机名；
  - 协议版本变更时 CI 有单测覆盖两侧兼容分支。
- **与 Orca 关系**：无重叠；这是 t3 独有且性价比最高的补充。

### C3. WS 票据 + 每方法 scope 表

- **优先级**：P1（安全前置项，若 A2 已排期则并入 A2）
- **成本**：中（涉及 auth、WS、Electron main、多 tab）
- **做法**：
  1. 新增 `POST /api/auth/ws-ticket`：用现有 JWT 换一次性、短 TTL（如 60s）、绑定用户与用途的 ticket；WS 用 `?ticket=`，彻底移除 `?token=`。
  2. `/shell`、`/desktop-notifications` 也走同一 ticket（或至少同一签发/校验函数），不再各自解释 token。
  3. 在 `shared/contracts` 维护 `RPC_REQUIRED_SCOPES`（服务端强制）与 `CLIENT_GUARDED_RPC_SCOPES`（客户端预判）两张表；先覆盖写操作与终端/预览。
  4. scope 先粗分：`read` / `operate` / `settings-write` / `access-write`；不必一步做到 T3 的 12 个。
- **风险**：ticket 与 7 天 JWT 续期的交互；多 tab 各自换票；platform 模式「忽略 token」的现状要一并收口。
- **验收**：
  - 服务器访问日志、代理日志、Referer 中不再出现 JWT；
  - 过期/复用/跨用户 ticket 被拒；
  - 只读会话调用 `chat.send`、`terminal.write`、`settings` 写接口均 403，且客户端不展示对应操作；
  - 负向用例进测试（无 ticket、旧 ticket、他人 ticket）。
- **与 Orca 关系**：A2 已覆盖设备级 token/撤销/scope 概念；**t3 更优的是 ticket 交换与「客户端共享 scope 表」**，建议作为 A2 的实现细节补充，不另起工作包。

### C4. 连接监督者三条规则

- **优先级**：P1
- **成本**：低–中
- **做法**（只借规则，不借 Effect）：
  1. **单一重试 owner**：把 `WebSocketContext` 的重连定时器与退避收敛到一个 `shared/connection/` 模块；feature 不得自行 `setTimeout(reconnect)`。
  2. **先探测后替换**：页面恢复、网络变化、显式重试先发轻量探测（现有 `server.getConfig`/`health` 即可），探测失败才替换 socket；不要因 OS 的 offline 事件盲目重连（loopback 经常误报）。
  3. **健康 ≠ 数据新鲜**：socket OPEN 不代表会话可用；订阅失败不得显示成「重连中」，离线缓存也不得覆盖新数据。
  4. **不自动重放 mutation**：重连只恢复订阅与只读状态；写操作由用户/调用方决定是否重试。
- **风险**：改核心 socket，回归聊天与终端；需要 e2e 覆盖 resume/网络切换。
- **验收**：
  - 全仓只有一处创建重连定时器；
  - 模拟 iOS 挂起后恢复：先探测，探测失败才新建 socket，不闪断健康连接；
  - 订阅失败时 UI 文案不是「重连中」；
  - 断网期间不重发 `chat.send`/写操作。
- **与 Orca 关系**：无直接重叠（D1 是注意力，不是传输）；t3 独有。

### C5. 显式续传契约（gap → 全量快照）

- **优先级**：P1
- **成本**：中
- **做法**：
  1. 保留聊天现有 `seq` + `chat.subscribe(lastSeq)`；补一个明确语义：**服务端无法从 `lastSeq` 续传时必须返回 `snapshot_required`（而不是静默少发）**，客户端收到后走 REST 全量刷新。
  2. 侧栏/项目/定时消息等增量事件补轻量游标（可以是服务端单调 revision 或每 scope 的 `lastSeq`）；重连时带游标，gap 同样返回 `snapshot_required`。
  3. 明确「部分快照」：列表接口可以只返回活跃/最近项，但客户端**不得因缺行删除本地会话/会话文件**；删除必须走显式删除事件或二次确认。
  4. 能力位声明客户端能接受的裁剪形式（如 `boundedSnapshot`、`omitIdle`），旧客户端不声明则服务端发全量。
- **风险**：服务端需要维护可比较的 revision/游标；与现有 REST 分页契约对齐；内存成本。
- **验收**：
  - 构造回放缓冲被挤出后重连：客户端收到 `snapshot_required` 并全量刷新，最终状态与未断线一致；
  - 断线期间新增/删除会话，重连后侧栏一致；
  - 列表缺行时不会触发删除本地数据或 worktree；
  - 旧客户端（不声明能力）仍能收到完整数据。
- **与 Orca 关系**：C3（journal）解决「真值存储」，本项解决「wire 上的续传语义」；两者互补，不重复。t3 的 `snapshot-required` + HTTP 回退比 Orca 文档更具体。

### C6. 配对 onboarding：fragment + 一次性链接 + 深链

- **优先级**：P2
- **成本**：低–中
- **做法**：
  1. 生成配对链接时，服务器地址放 query，secret 放 `#token=`；前端读取后立即 `history.replaceState` 清掉 fragment。
  2. 配对 token 一次性、短 TTL；兑换后服务端记录设备/会话（与 A2 的设备模型一致）。
  3. 移动端/桌面端注册自定义 scheme（如 `cloudcli://pair`），扫码或点击链接直达配对页；移动端选择页支持粘贴链接而非只能手填 URL。
- **风险**：iOS/Android 自定义 scheme 注册与审核；深链被其他应用抢注；secret 仍可能被截图。
- **验收**：
  - 配对 secret 不出现在服务器访问日志、Referer、前端路由参数中；
  - 同一链接第二次使用被拒；
  - 扫码/点击深链能完成配对，失败有可读原因；
  - 配对完成后 URL 历史不含 secret。
- **与 Orca 关系**：A2 的配对流程已含二维码/深链概念；t3 更优的是 **fragment 承载 secret + 用后清除**，建议并入 A2 的实现细节。

### C7. 环境身份 + 多路由目录与故障切换（条件项）

- **优先级**：P2（仅当产品确定「单客户端管理多台 / 远程优先」）
- **成本**：高
- **做法（最小版）**：
  1. 服务端持久化稳定 `environmentId`（跨重启不变），并纳入描述符。
  2. 客户端为同一环境保存多条 route（LAN/Tailscale/隧道/公网），连接前逐一探测；成功后记录；网络变化时回切更高优先级路由。
  3. 认证前先验证目标 `environmentId`，防止「URL 写错但 301 到别的项目/机器」；HTTPS 配对的凭据不得降级到 HTTP。
  4. 路由集合变更撤销信任（与 PR 路由同类规则），仅重排不撤销。
- **风险**：客户端逻辑量与测试矩阵大；TLS/Tailscale/隧道运维；与「每 tab 一个 BrowserView」模型冲突（要么放弃多 tab，要么每 tab 独立选路）。
- **验收**：
  - 同一环境 LAN 断、隧道通时自动切换，会话不丢；
  - 错误 environmentId 的目标在发送凭据前被拒；
  - HTTPS 配对后不允许明文重连；
  - 路由增删触发信任撤销，重排不触发。
- **与 Orca 关系**：E 包覆盖 SSH/端口转发/云 VM；t3 更优的是**多路由探测与回切、身份与路由解耦、信任随路由集合变更**。若 E 不做，本项也不做。

### C8. 远程环境 localhost 预览隧道（条件项）

- **优先级**：P2（仅当远程桌面预览是产品目标）
- **成本**：高
- **做法**：
  1. 在远端 server 暴露 `/api/preview/tunnel`（SOCKS5 或等价），桌面端为远程视图配置**固定代理**，只把 loopback 流量送入隧道。
  2. 隧道失败必须**报错**，绝不回落到本机 localhost；排除 link-local；不跟随重定向。
  3. 本机监听端口只能被当前 OS 用户连接（Linux `/proc/net/tcp`、macOS `lsof`），读不到 owner 就拒绝。
- **风险**：SSRF/本机服务暴露；平台差异；Chromium 不支持 SOCKS5 认证；CloudCLI 目前没有内置预览产品，投入可能无处落地。
- **验收**：
  - 远程环境里 agent 起的 `localhost:PORT` 能在桌面端打开，且不会打开本机同名端口；
  - 隧道关闭/失败时页面报错，不回落；
  - 非当前用户连接本机转发端口被拒。
- **与 Orca 关系**：E 包的端口转发覆盖「转发」；t3 更优的是**Chromium 固定 SOCKS5 + fail-closed + owner 校验**这一具体实现。建议仅在 E 包启动后评估。

### C9. 服务端运行阶段与跨端注意力（可选，归入 Orca D1）

- **优先级**：P2
- **成本**：高（需要 relay/push）
- **做法**：服务端把 run 阶段收敛为 `starting/running/waiting_for_approval/waiting_for_input/completed/failed/stale`，由 server 计算并通过 relay 推送到移动端；客户端只渲染，不用本地时钟推导（`packages/contracts/src/relay.ts:22-33`；`docs/internals/06_t3-connect.md`）。
- **与 Orca 关系**：D1 已覆盖跨端注意力；t3 的补充是**阶段枚举 + server-owned settlement + 按阶段的通知偏好**。不建议在 D1 之前单独做。

---

## D. 不适用 / 不建议的部分及理由

| 不建议项 | 理由 |
|---|---|
| 全盘采用 Effect / Effect Schema / Effect RPC / pnpm workspace | 等于重写服务端与构建；CloudCLI 的 Express + 单包结构不是瓶颈。借契约与协商的**思想**，不借运行时。 |
| 把 220 条 REST 迁进单 WS 的 268 方法 RPC 组 | REST 适合列表/设置/Git/大文件；单 WS 会让调试、缓存、权限都更复杂。t3 自己也把快照/上传留在 HTTP。 |
| 移动端改 React Native、桌面端自绘 UI | Orca 方案已明确不换形态；Capacitor/BrowserView 的维护成本更低。缺的是协议语义，不是 UI 框架。 |
| 现在就给所有状态加 `environmentId` 复合键 | 单环境阶段是投机设计（YAGNI）。等「单 UI 多机」立项时再做，且先只改契约与连接层。 |
| 照搬 t3 的 event-sourced orchestrator + journal | 已由 Orca B1/C3 覆盖，且成本高；本报告只借 wire 层的续传语义。 |
| 照搬 T3 Connect 的 relay/DPoP/Clerk 信任体系 | 依赖云端账号体系；CloudCLI 的 Cloud 控制面是另一套。设备/scope 先按 A2 落地，relay 相关延后。 |
| Peer links / 跨机 thread handoff | 产品范围未定，且依赖多环境、权限上限、Git 状态迁移，复杂度远高于收益。 |
| 把 JWT 放 query（现状）当成可保留设计 | 这是要修的反模式；t3 明确用 ticket 规避，应在 C3 中移除。 |
| 照搬 t3 的「200 方法拆两个 RpcGroup」TypeScript 实例化规避 | 那是 t3 规模下的工程 trick，CloudCLI 没有对应问题，不应引入。 |
| 照搬 native/*（ghostty-vt、resource-monitor、无障碍） | 与 CloudCLI 技术栈和产品无关。 |

---

## E. 与 Orca 方案（A/B/C/D/E）的重叠矩阵

| 本报告项 | Orca 工作包 | 关系 | 建议 |
|---|---|---|---|
| C1 统一 wire 契约 | C2（统一事件契约） | **互补**：C2 管事件生命周期，C1 管 wire 类型 | C1 可先做，C2 复用其类型机制 |
| C2 协议版本/能力协商 | 无 | **t3 独有** | 直接新增，P0 |
| C3 WS ticket + 每方法 scope | A2（设备鉴权/来源准入/scope） | **A2 覆盖概念，t3 机制更优** | 作为 A2 的实现细节，不另立包 |
| C4 单重试 owner / 健康与新鲜度分离 | 无（D1 是注意力） | **t3 独有** | 独立小项，P1 |
| C5 续传契约（snapshot-required/部分快照） | C3（append-only journal） | **互补**：C3 管真值存储，C5 管重连语义 | 先做 C5 的 gap 语义，C3 落地时复用 |
| C6 配对 fragment/深链 | A2、D（多端入口） | **A2 覆盖流程，t3 细节更优** | 并入 A2 |
| C7 环境身份 + 多路由 | E（远程宿主） | **E 覆盖传输，t3 多路由更完整** | 仅当 E 启动且产品要多机 |
| C8 预览隧道 | E（端口转发） | **E 覆盖转发，t3 具体实现更安全** | E 启动后再评估 |
| C9 运行阶段/注意力 | D1（跨端注意力） | **D1 覆盖目标，t3 阶段模型更细** | 并入 D1，不单列 |
| （不展开）入站 webhook 稳定 URL + 离线 inbox | D2 | t3 有更完整实现（relay HookForwarder/HookInbox） | D2 时参考 |
| （不展开）事件溯源编排 | B1 | t3 的 EventSink/EffectWorker 更严格 | B1 时参考，不改变本报告结论 |

---

## F. 建议落地顺序（仅本维度）

```text title=T3 借鉴落地顺序
第 1 步（1 周内，低风险）
  C2 协议版本 + 描述符 + 能力表
  C4 连接监督者规则收敛（先只做单 owner 与文案语义）

第 2 步（2–3 周，中风险）
  C1 统一契约第一批：WS 帧 + NormalizedMessage + 未知帧丢弃
  C5 聊天路径的 snapshot_required 语义（复用现有 seq）

第 3 步（与 A2 合并）
  C3 WS ticket + 粗粒度 scope 表
  C6 配对 fragment/深链

第 4 步（条件项，产品拍板后）
  C5 侧栏/项目游标
  C7 多环境路由
  C8 预览隧道
  C9 并入 D1
```

依赖关系：`C1 → C5`（续传字段需要类型）；`C2 → C1` 可并行但 C2 先行能立刻止血；`C3` 与 A2 同批；`C7/C8` 依赖 A2 与 E 的决策。

---

## 附录：关键证据索引

### T3 Code（相对 `/Users/selier/Projects/open_projects/t3code`）

| 结论 | 证据 |
|---|---|
| 应用/包/原生分工与依赖方向 | `docs/internals/01_architecture.md:3-21`；`packages/client-runtime/README.md:3-37` |
| 服务端 Effect 层图与启动 | `apps/server/src/server.ts:1-120`；`apps/server/src/bin.ts:1-60` |
| 能力=service，传输薄 | `docs/internals/02_effect-services.md:5-30` |
| 单一 RPC 组 + 组级鉴权 | `packages/contracts/src/rpc.ts:2599-2607, 2876` |
| WS 协议版本 426 | `packages/contracts/src/environment.ts:14-17`；`apps/server/src/ws.ts:837-841, 4028-4036` |
| 环境描述符与能力表 | `packages/contracts/src/environmentHttp.ts:589-593`；`packages/contracts/src/environment.ts:89-130, 241-252` |
| 客户端能力查询参数 | `apps/server/src/ws.ts:845-852`；`packages/client-runtime/src/connection/compatibility.ts:47-60` |
| 每个 RPC 的 scope 表 | `packages/contracts/src/clientRpcPermissions.ts:15-40, 114-150`；`apps/server/src/auth/RpcAuthorization.ts:28-120` |
| WS ticket | `packages/contracts/src/environmentHttp.ts:619-631`；`docs/internals/04_environment-auth.md:28-31` |
| 连接监督者规则 | `docs/internals/09_connection-runtime.md:3-45`；`packages/client-runtime/src/connection/supervisor.ts:55-105` |
| 平台能力注入 | `packages/client-runtime/src/platform/capabilities.ts:20-100`；`packages/client-runtime/src/connection/layer.ts:77-128` |
| 多端共享 runtime | `apps/mobile/src/connection/runtime.ts:1-70`；`apps/mobile/src/state/threads.ts:1-35` |
| 环境作用域键 | `apps/mobile/src/lib/scopedEntities.ts:7`；`packages/contracts/src/environment.ts:296-302` |
| 续传/快照契约 | `packages/contracts/src/orchestrationV2.ts:4408-4432, 4529-4562`；`docs/internals/09_connection-runtime.md:33-45` |
| 配对 secret 在 fragment | `packages/shared/src/remote.ts:5, 148-172`；`apps/web/src/hostedPairing.ts:53-84` |
| 多路由/身份与路由解耦 | `docs/internals/05_remote.md:3-20`；`packages/client-runtime/src/connection/catalog.ts:1-90` |
| T3 Connect 数据面直连 | `docs/internals/06_t3-connect.md:3-30` |
| 桌面加载 web 构建 | `apps/desktop/src/window/DesktopWindow.ts:465, 933`；`apps/server/src/http.ts:709-745` |
| 服务端为真值的约束 | `docs/internals/01_architecture.md:23-45, 55-70` |

### CloudCLI（相对 `/Users/selier/Projects/open_projects/cloudcli`）

| 结论 | 证据 |
|---|---|
| 单包/无 workspace，两侧别名分离 | 根 `package.json`（无 `workspaces`）；`tsconfig.json:10-14`；`server/tsconfig.json` |
| 根 `shared/` 可放共享代码 | `server/tsconfig.json` 的 `include`；`vite.config.js:5`；`server/index.ts:25` |
| 单 WS server 按 pathname 分 4 路 | `server/modules/websocket/services/websocket-server.service.ts:87-122`；`docs/architecture/01-websocket-transport.md:11-38` |
| upgrade 时统一鉴权、OSS token 在 query | `websocket-auth.service.ts:32-48`；`src/shared/context/WebSocketContext.tsx:69-77, 158-162` |
| 6–8 个入站消息 / `kind` 下行 | `chat-websocket.service.ts:977-1012`；`docs/architecture/01-websocket-transport.md:60-90` |
| `ServerEvent` 无类型、未知 kind 落库 | `src/shared/types.ts:322-328`；`useChatRealtimeHandlers.ts:247-270, 515-527` |
| 类型两侧重复 | `server/shared/types.ts:253, 292, 307, 564`；`src/shared/types.ts:765, 979` |
| 无协议版本协商，仅重启提示 | `server/index.ts:215-222`；`src/shared/hooks/useVersionCheck.ts:35-50` |
| 聊天 seq 回放上限 | `chat-run-registry.service.ts:61-78, 121-155` |
| 终端 PTY 内存态 | `shell-websocket.service.ts:29-35, 565-588, 742-765` |
| 移动端为远端 Web 薄壳 | `mobile/README.md:7-12`；`capacitor.config.ts:17-43` |
| 桌面多目标 = 多 tab 整页加载 | `electron/tabs.js:14-38`；`electron/viewHost.js:46`；`electron/main.js:178-199, 711` |
| 服务器配置/远程 profile | `electron/localServer.js:134, 292, 614-635`；`electron/main.js:574, 647, 784` |
| 无 environmentId / 无方法级 scope | 全仓 `environmentId` 计数 0；`server/modules/auth/auth.middleware.ts:22-80` |
| 状态以 sessionId 为键 | `src/modules/chat/hooks/useSessionStore.ts:960` |
