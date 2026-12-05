# T3 Code 远程访问 / 移动端 / 多设备注意力 —— 借鉴调研

- 调研日期：2026-12-05
- 调研对象：T3 Code，`/Users/selier/Projects/open_projects/t3code`，HEAD `b992c196`
- 目标项目：CloudCLI，`/Users/selier/Projects/open_projects/cloudcli`，HEAD `17a5e907`，v1.37.11
- 前置文档：`docs/research/CloudCLI借鉴Orca能力-方案.md`（A2 设备鉴权、D1 跨端注意力、E 远程宿主）；同目录 `01-architecture-multisurface.md`（C6 配对 onboarding、C7 多路由、C9 运行阶段）
- 路径约定：下文 T3 路径相对 `t3code/`，CloudCLI 路径相对 `cloudcli/`
- 结论边界：只回答「远程访问、移动端边界、多设备注意力」这一维度；不重评 Orca 已定的 A2/D1/E 工作包，不涉及 RN 迁移、Provider 适配与 UI 视觉细节

---

## 0. 一页结论

| # | T3 Code 的做法 | CloudCLI 现状 | 结论 | 优先级 |
|---|---|---|---|---|
| 1 | 审批是 provider 契约：`options[]`（label/warning）、`responseCapability`、`fullAccessOverride`、`supportsFeedback`；移动端有长内容头尾截断、发送即反馈或先 decline、子会话审批路由 | 只有 Deny / Allow once / Always allow；问题面板独立；发送时不会处理待审批 | **最值得借**：把审批做成「可答性 + 选项 + 反馈」契约 | P1 |
| 2 | 服务端计算 thread phase（`waiting_for_approval` / `waiting_for_input` / `completed` / `failed` / `stale`），客户端只渲染；`thread.visit` 只改已读、不改活动 | 服务端已有 per-user/per-session 已读水位，但 attention 仍由前端按事件 `kind` 推断为 action/notice | **借相位投影**，不借 relay；CloudCLI 的已读水位已领先一半 | P1 |
| 3 | 通知门控：needs-you 必推；完成只在 settled、未 archived/snooze/quiet 时推，并等 5 秒确认；requestId 去重；同一客户端「在屏线程」抑制；角标 = 当前 pending 通知数 | 按 user 的 channel/event 偏好；完成与错误直接推；无 requestId 去重、无在屏抑制、无 Dock 角标 | **借门控与角标**；注意 T3 角标是单客户端口径，不是跨端清零 | P1 |
| 4 | 设备配对/审批/撤销 + 设备级 scope：一次性链接 5 分钟、审批码 10 分钟、会话 30 天、撤销即断 | 单一 JWT 7 天；logout 不撤销服务端会话；无设备表、无 scope | **并入 Orca A2**；T3 提供可落地的流程与 TTL | P0（已立项） |
| 5 | 四段连接诊断（device → tunnel → host → server）+ 多路由探测/回切 | 3s→30s 重连 + 一行 `Reconnecting...` | 先借 hop 诊断（低成本快赢）；多路由为条件项 | P1/P2 |
| 6 | 移动设备注册与 push token 生命周期（deviceId、平台、版本、token、偏好、重试/刷新/注销） | Bark / WebPush / 桌面 WS；iOS 无 APNs | 条件项，取决于付费签名与 APNs 产品化 | P2 |

**最不该借**：把 T3 Connect 的 relay + `cloudflared` 当作 CloudCLI 的核心远程访问架构。它是「单用户、localhost 宿主」的 NAT 穿透方案；CloudCLI 是「中心化、多用户、server 为真值」，照搬会引入第二套账号与环境身份、cloudflared 运维和隧道计费，且与 Orca 方案第 402 行「直搬桌面为真值的 relay/配对拓扑」的排除项直接冲突。

---

## 0.1 假设与判定口径

- A1：CloudCLI 继续以**中心化服务端为真值、多用户**，同源 Web 为主客户端；Electron 是本地 server 宿主，移动端是 Capacitor 薄壳。不换 RN、不换状态层。
- A2：远程访问的产品边界未定。本报告把「设备配对/撤销」视为 A2 的实现细节；把「多路由/多环境」视为条件项，不进入默认路线。
- A3：T3 的 relay 与 CloudCLI 的中心化 server 是两种拓扑。**只借设备授权语义与移动交互，不借 relay 拓扑**。
- 重叠判定：Orca 已覆盖的目标（A2、D1、E）不重复立项；只写 T3 更具体、可直接填进现有工作包的部分。01 已简写过的 C6/C7/C9，本报告只做补充与校正，不另立结论。

---

## A. T3 Code 现状（怎么做的）

### A1. 远程拓扑：relay、配对、路由、token

T3 Connect 是推荐路径：宿主在桌面端 `Settings → Sharing & access` 登录并打开 T3 Connect，或在 CLI 跑 `t3 up`；其他设备登录**同一个 T3 Connect 账号**后选择 environment（`docs/user/remote-access.md:5-11`）。连接分四段：本机到 T3 Connect、T3 Connect 校验登录与宿主链接、宿主的 `cloudflared` 隧道转发、宿主上的 T3 Code 应答；**第一个失败的阶段就是原因**（`docs/user/t3-connect-troubleshooting.md:3-10`）。`cloudflared` 出站走 TCP/UDP 7844（同文件 `:22`）。

relay 契约把这条链路显式化：managed endpoint 的 `providerKind` 为 `cloudflare_tunnel` 或 `t3_relay`，带 http/ws URL、local origin、运行时 `connectorToken` / `tunnelId` / `tunnelName`，失败原因枚举含 `tunnel_down`、`origin_unreachable`、`dns`、`tls`、`refused`、`timeout`、`invalid_response`（`packages/contracts/src/relay.ts:157-158,190-260,383-390`）。服务端侧要求隧道必须能回到 server、签名 origin 必须是 loopback（`apps/server/src/cloud/CloudLink.ts:586`）；Cloudflare 在隧道离线期间仍计费（`:1231`）；更新时复用隧道（`:1246`）；environment-link 也有自己的隧道（`:1270`）；hostname 来自 cloudflared connector（`:1318,1342`）。出口探测用 Cloudflare 的 SRV `_v2-origintunneld._tcp.argotunnel.com`，区域 1/2，端口 7844（`apps/server/src/cloud/ConnectReachability.ts:27-28`）。

设备信任是独立一层：

- 默认同账号设备可直接连；打开「Require approval for new devices」后，新设备要出示 **10 分钟有效**的短码，由已有设备或 `t3 auth connect-device approve <code>` 批准；可随时撤销（`docs/user/remote-access.md:15`）。
- 免费账号最多 3 台 host，付费 10/100（`:19`）。
- 配对设备在活跃期间保持登录；**30 天未使用需重新配对**（`:26`）。
- 作用域 token：`t3 pair` / `t3 auth pairing create` / `t3 auth session issue` 可重复传 `--scope`（`orchestration:read`、`source-control:write`、`filesystem:read/write`、`terminal:operate`、`relay:configure` 等）；改 scope 需重新配对（`:105`）。
- 注销 T3 Connect 或 `t3 connect unlink/logout`；离线隧道 5–10 分钟后自动清理，重连再建（`:106`）。
- 配对 URL 和短码按密码对待，不能进日志/截图（`:107`）。

鉴权实现：session 默认 TTL 30 天，支持 `revoke`、`revokeAllExcept`、按 DPoP key 撤销（`apps/server/src/auth/SessionStore.ts:473-483,492`）；pairing grant 支持一次性 token、桌面 bootstrap、信任/撤销，默认一次性 TTL 5 分钟、桌面 bootstrap 24 小时（`apps/server/src/auth/PairingGrantStore.ts:272-289,326,344-345`）；CLI 会打印 `Pairing URL`、`App link`、`Expires`，默认 5 分钟（`apps/server/src/cli/pair.ts:227-230,508`）。

LAN / Tailscale / SSH 与多路由：

- LAN 用 `t3 up --lan` 或 `t3 serve --lan`，`t3 pair` 生成二维码/配对 URL；`t3code://pair` 直接打开桌面 App；托管 Web 端 `app.t3.codes` 需要 HTTPS（T3 Connect 或 Tailscale HTTPS）；LAN 明文 HTTP 只能在本机浏览器或 App 内配对（`docs/user/remote-access.md:21-26`）。
- Tailscale HTTPS 需 MagicDNS + HTTPS 证书，桌面开关或 `t3 serve --tailscale-serve`（`:32-37`）。
- 桌面管理的 SSH：填 host/alias，下载 runtime 到远端 `~/.t3/runtime`，自动管理端口转发；可撤销 SSH session（`:43-49`）。
- 一个 host 可有多条路由（LAN、Tailscale、VPN、公网、SSH、T3 Connect）；自动学习 LAN/Tailscale，走最快可用路由，回家后切回高优先级；Android 按保存顺序；桌面/Web 可按 host 做新 thread 的负载均衡（Prefer/Normal/Less often/Manual only）（`:30,39-41`）。
- 远程环境的浏览器 tab 属于 host，Web/移动端流式观看；桌面端可把 `localhost` 经 **preview tunnel** 转到远端；移动端有「Open on this device」；可关闭预览隧道（`:51-60`）。
- 多机链接（beta）是另一套：单向链接、30 天不活跃过期、访问边界、委托、只读跟随；thread 可带未推送 commit/未提交改动/新文件迁移，要求 thread idle，>50MB 要求先 push 分支，不支持 submodule，LFS 留在源机（`:72-99`）。

### A2. 桌面作为宿主

Electron 不是简单 `loadURL`，而是把 server 当子进程管：

- 启动 bundled server：`/electron /server/bin.mjs --bootstrap-fd 3`，fd 4 遥测、fd 5 控制；用 `/.well-known/t3/environment` 判 ready；重启退避 500ms→10s；ready 超时 3 分钟；终止先 5s 再 SIGKILL；捕获输出（`apps/desktop/src/backend/DesktopBackendManager.ts:40-55,463-530`）。
- 暴露模式：`local-only` 绑 `127.0.0.1`，`lan` 绑 `0.0.0.0`；对外广播的 LAN 地址会跳过 loopback、link-local、Tailscale 和 host-only 虚拟网卡（`apps/desktop/src/backend/DesktopServerExposure.ts:70-141`）。
- 后台服务：`t3 up` / `t3 status` / `t3 service install|status|restart|uninstall` / `t3 update`；配对码从不写日志；新服务默认只绑 localhost；`t3 up --lan` 才监听 LAN/Tailscale，同网段任何人都能到端口但受配对门禁；托管 `app.t3.codes` 始终走 T3 Connect（`docs/user/background-service.md:9-25`）。
- 宿主机资源告警也会进入注意力面：内存不足、磁盘将满、机器过载，侧栏或移动端底部 pill 提示，可按设备隐藏到问题消失/1 小时/明天（`docs/user/background-service.md:57-73`）。
- preview tunnel 只把远端预览流量送到 loopback，一个 WebSocket 一条 TCP，原样字节；拒绝转发 server 自己的端口，只拨 `127.0.0.1`/`::1`，可按设置/策略关闭（`apps/server/src/preview/PreviewTunnel.ts:1-3,70-100`）。

### A3. 移动端边界与审批

T3 移动端是 Expo/React Native 原生应用，不是 WebView。设备流媒体要求 HTTPS 或 `localhost`，否则 iOS 退化为静态图、Android 禁用视频（`docs/user/devices.md:30-32`）；还支持 SSH device host 与 Simlock 池（`:34-50`）。这些能力与 CloudCLI 无关，后文不借。

推送与设备注册：

- 推送要求手机和宿主都登录 T3 Connect，宿主打开「Publish agent activity」，手机打开「Device Notifications」（`docs/user/mobile-notifications.md:7-9`）。
- 注册字段：`deviceId`、label、platform、iOS 版本/Android API、appVersion、bundleId、`apsEnvironment`、`pushToken`、`pushToStartToken`、偏好（`packages/contracts/src/relay.ts:42-75`）。
- 移动端 payload **硬编码** notifyOnApproval/Input/Completion/Failure 为 true；`notificationsEnabled` 与 `liveActivitiesEnabled` 取决于推送是否可用（`apps/mobile/src/features/agent-awareness/registrationPayload.ts:40-58`）。注册失败 15 秒重试，前台刷新，退出时注销（`apps/mobile/src/features/agent-awareness/remoteRegistration.ts:53,426,465-484,798`）。
- 推送只有经 T3 Connect 才有后台投递；直连/Tailscale 不投。Live Activity（iOS）/Agent Live Updates（Android 16+）/Ongoing（旧 Android）完成结果保留最多 15 分钟；iOS 小组件 10 分钟标记 stale；普通 alert 在 App 前台静音，**但在另一台设备查看 thread 不会让手机静音**（`docs/user/mobile-notifications.md:7-19`）。

前台抑制是「本机在屏线程」级别，不是跨端已读：

- 只有通知深链等于当前屏上的 thread 才抑制，否则照常 banner/列表/声音，badge 不设（`apps/mobile/src/features/agent-awareness/foregroundNotificationBehavior.ts:19-27`）。
- `setAgentNotificationPathname` 跟踪当前 thread 深链；点击/冷启动点击只路由一次，response id 去重（`apps/mobile/src/features/agent-awareness/notificationNavigation.ts:11-26`）。
- Android 原生侧同样有 `threadOnScreen`；消息最大年龄 10 分钟、running 活动 2 小时、最大 24 小时（`apps/mobile/modules/t3-agent-notifications/android/src/main/java/expo/modules/t3agentnotifications/AgentNotifications.kt:53-55,97-173`）。

审批卡是移动端最值得看的部分：

- 默认选项是 `Allow once` / `Allow session`，但**provider 给了 options 就用 provider 的**；选项可带 warning；只有 `responseCapability === "live"` 才能答；不能操作 thread 时按钮禁用并提示「This connection cannot respond to approvals.」（`apps/mobile/src/features/threads/PendingApprovalCard.tsx:23,35-45,124-145`）。
- 长 detail 只展示头/尾，中间隐藏并给出字符数；`fullAccessOverride` 可展开解释「为什么全权限还会弹审批」（`PendingApprovalCard.tsx:49-91,100-111`）。
- 契约层：decision 为 `accept | acceptForSession | acceptAlways | decline | cancel`；option 有 label 与可选 warning；`fullAccessOverride` 为 `ask_rule | provider_check`（`packages/contracts/src/providerPolicy.ts:58-77`）。runtime request 的 `responseCapability` 为 `live | message | not_resumable`，可带 `supportsFeedback`；决策、feedback、answers 都在 request 上（`packages/contracts/src/orchestrationV2.ts:1500-1521`）。
- 发送时如果还有待审批：若审批 `supportsFeedback`，把文本当审批反馈发出去，**不带附件/上下文**；否则先把所有待审批 decline，再发送，并在 decline 期间检查「草案是否被改过」「是否来了新审批」；任一不满足就不发（`apps/mobile/src/features/threads/ThreadDetailScreen.tsx:1340-1380`）。
- 状态优先级：Stop 状态放在待审批检查之前，因为「卡在审批的 agent 也可能不响应 Stop」；有待审批/待输入时其它浮动状态让位；子 thread 的审批/问题显示为入口并打开子 thread（`ThreadDetailScreen.tsx:867-900,893,909-913`）。
- 审批/问题身份会使配额面板失效：「在任一客户端回答都会恢复消耗」（`ThreadDetailScreen.tsx:1051`）。
- 问题卡：按 question 保存 draft、可折叠、支持多选/自定义答案、markdown 与文件链接、`not_resumable` 判断；iOS 用 overlay、Android 用 in-flow，带键盘高度适配（`apps/mobile/src/features/threads/PendingUserInputCard.tsx:48-55,89-128,287-371,407-414`）。
- 列表状态优先级：审批 > 输入 > guest request > 连接态 > waiting > working；未看到的完成用 `completedAt > lastVisitedAt` 判断（`apps/mobile/src/features/threads/threadListV2.ts:270-330`）；标签为 Approval/Input/Request/Working/Waiting/Goal（`apps/mobile/src/features/threads/thread-list-v2-items.tsx:139-165`）。

### A4. 多设备一致性：服务端相位 + visit 水位

T3 的「注意力」不是客户端自己猜的，服务端把 thread 投影成固定相位：

- `user_input` → `waiting_for_input`；其它 runtime request（除 `auth_refresh`）→ `waiting_for_approval`；子 agent 的请求压过父 thread 的运行状态；`preparing/starting` → `starting`；`running/waiting` → `running`；`completed` 但仍有 background work/monitor → `running`；`failed` → `failed`；idle/queued/interrupted/cancelled/rolled_back → 不发布（`packages/shared/src/agentAwareness.ts:130-180`）。标题文案固定为 Starting agent / Agent is working / Approval needed / Waiting for input / Agent finished / Agent failed / Update delayed（`:180-212`）。
- 发布有白名单：thread 创建/归档/删除/元数据/PR/issue/settled/model/provider、run.created/updated、runtime-request、subagent、provider-thread 会发布；**visit、visit-recorded、marked-unread、snooze、pin、tags、tool-overrides、runtime/interaction mode、background-work-cancelled、output-submitted、run-attempt、node、provider-session、provider-turn 明确不发布**；turn-item 只有在「能结束后台工作」或「能改变用户等待」时才发布（`apps/server/src/relay/AgentAwarenessRelay.ts:85-140`）。
- 发布侧还有：按 threadId 去重、合并排队（`:155-180`）；snooze 期间的完成抑制（`:369-384`）；投影未变则跳过；完成有 5 秒确认窗口；未 settled 的完成会被重新发布（`:589-626`）。

已读水位：

- `thread.visit` 的 `opens` 用**服务端时钟**（避免设备时钟偏差），`lastVisitedAt` 只允许向前；记录 opens 与 searchQuery。注释写得很直白：「Viewing a thread changes read state only. Loading its transcript, bumping updatedAt, or copying the thread into the event makes a read receipt scale with it.」（`apps/server/src/orchestration-v2/Orchestrator.ts:4420-4445`）。
- 契约里 visit 事件只带 `lastVisitedAt` 与 `opens`，不复制 thread 其余字段（`packages/contracts/src/orchestrationV2.ts:621-671`）。
- 客户端 tracker：10 秒 dispatch 节流；服务端第一次听到 visit 后记为打开；按水位去重；丢失 ack 会重试；mark-unread 是粘性的；有 unseen completion 或节流到期才 dispatch（`packages/client-runtime/src/state/threadVisits.ts:8-10,150-230`）。
- projection 层明确：visit / visit-recorded 只改已读，不改活动（`apps/server/src/orchestration-v2/ProjectionStore.ts:1133,2600,3499`）。

因此 T3 的「未读完成」是 `completedAt > lastVisitedAt`（`threadListV2.ts:270-290`），而不是「任何内容时间戳超过水位」。它不会因为用户在另一台设备发了一条消息就把桌面标成未读。

### A5. 注意力的消费侧：通知门控与角标

Web 端的 `ThreadNotificationCoordinator` 把 thread 状态变化变成声音/toast/系统通知/角标：

- 需要人处理的状态是 `input`、`request`、`approval`、`failed`、`limited`（`apps/web/src/components/ThreadNotificationCoordinator.tsx:270-276`）。
- 门控逻辑（`ThreadNotificationCoordinator.logic.ts:30-120`）：
  - 只有「新出现的 needs-you」才通知；同一 requestId 的重复更新不再通知；requestId 消失后重新计数。
  - 完成只有在 `settled`（没有 background work/monitor）时才通知；如果是 background wake 的完成，等 5 秒确认窗口，防止「进度 wake 后立刻终态」造成两次。
  - archived、`latestRunStopRequested`（quiet）、snoozed 一律不通知完成；第一次看到线程也不补通知。
- 前台策略：toast 只在页面 visible + focused 且**不是当前打开 thread** 时出现（`ThreadNotificationCoordinator.tsx:166-170`）；系统通知只在页面不可见/无焦点、且 Notification 权限已给时出现（`:207-238`）；通知带 thread tag、silent，Windows 完成通知 `requireInteraction`。
- 角标：`pending` Map 的大小就是角标数；`setNotificationBadge(pending.size)`（`:83,125,130`）；设置变化或窗口 focus 时 `clearPending()`（`:396-408`）。
- 桌面桥：count 0..2^31-1，可选 PNG data URL；**有 focused window 时强制 count=0**；Windows 用 overlay icon，macOS/Linux 用 `app.setBadgeCount`；focus/quit 清空（`apps/desktop/src/ipc/methods/notificationBadge.ts:10-42,49-69`）。
- Web 端在没有桌面桥时，用 canvas 画一个 count 角标（>9 显示 `9+`）替换 favicon；有桌面桥时把 `{count, image}` 交给 Electron（`apps/web/src/threadNotifications.ts:42-81`）。它是「待处理数量」角标，不是 completion/failure/approval 三态图标。

关键校正：T3 的角标是**本客户端当前弹出的通知集合**，focus 清空；它不是服务端「全局 needs-you 数」。所以在手机上查看 thread **不会**清掉桌面的角标（`docs/user/mobile-notifications.md:19` 明确说另一台设备查看不会让手机静音）。这与 Orca D1 的验收「手机前台查看会话后桌面角标清零」并不一致；CloudCLI 已有的服务端已读水位反而更接近 D1 的目标（见 B3）。

---

## B. CloudCLI 现状与差异

### B1. 拓扑与移动壳

CloudCLI 是中心化多用户服务端：Express REST + 单 WS，Web 由 server 托管；OSS server 默认 `HOST=0.0.0.0`（`server/index.ts:394-395`）。桌面端启动本地 server，默认 `HOST=127.0.0.1`，可在设置里打开 `exposeLocalServerOnNetwork` 改为 `0.0.0.0` 并生成 LAN URL（`electron/localServer.js:12,346-356,466-472`）。

移动端是 Capacitor 8（SwiftPM）薄客户端：`mobile/www` 是服务器选择页，选定后 WKWebView 直接导航到该服务器，前端保持同源，`/api` 与 WebSocket 无需改动；冷启动读取 `cloudcli.restoreTarget` 还原上次服务器与路由（`mobile/README.md:7-12`）。选择页把服务器列表存在 `cloudcli.servers`，探测延迟，**没有二维码/局域网发现**（`mobile/www/picker.js:11-12,364`）。还原逻辑持久化绝对 URL，只对当前可见的已保存 origin 生效，避免 basename 404（`src/modules/mobile-session-restore/RestoreTargetTracker.tsx:1-80`）；schema 不匹配时静默跳过还原（`ios/App/App/WebCachePlugin.swift:12-60`）。

差异：CloudCLI 每个 WebView 只加载一个 origin，没有「同一环境多路由」目录，也没有 host 侧 `cloudflared`/preview tunnel；远程访问靠用户填 URL 或部署层反代。

### B2. 鉴权与设备

- JWT 有效期 7 天（`server/modules/auth/auth.middleware.ts:104-112`）。
- logout 只记审计，注释明确「JWTs stay valid until they expire」，**没有服务端会话撤销**（`server/modules/auth/auth.service.ts:217-225`）。
- 没有 `devices` 表、没有 scope 实现（在 `server/modules/database` 与 `server/modules/auth` 下 grep `device`/`scope` 无业务实现；Orca 方案 `:117` 也已记录「无设备配对/撤销，仅单一 JWT」）。
- 唯一的 deviceId 是桌面通知 socket 的路由键：`/api/notifications/endpoints/desktop/:deviceId`，同一 device 重连会以 4000 关闭旧 socket（`server/modules/notifications/services/desktop-notification-clients.service.ts:33-47`；`server/modules/notifications/websocket/desktop-notifications-websocket.service.ts:65-76` 要求 deviceId）。它不是可撤销的凭据。
- 移动端 onboarding 是手填 URL，没有一次性配对链接、二维码、深链或设备审批。

### B3. 注意力与已读：已有服务端水位，但相位仍在客户端

CloudCLI 已经有一层服务端已读水位，这一点比 Orca D1 写作时的假设更强：

- per-user、per-session，存在 `auth.db`；一个 (user, session) 一行，后写覆盖，不会让两台设备互相覆盖无关 session（`server/modules/database/repositories/session-read-state.db.ts:63-75`）。
- 没有水位就**永远不算未读**，避免升级时满屏红点；只比较内容时间戳，不用文件 mtime（`src/shared/sessionReadState.ts:30-50`）。
- 客户端 hydrate 服务端水位并作为真值（`:70-90`）。
- 服务端 `isUnread = content_updated_at > last_seen_at`（`server/modules/projects/services/projects-with-sessions-fetch.service.ts:176-188`）；客户端在拉取后做两个本地修正：本设备刚读过的不被旧快照标未读；重载前刚在屏的恢复空心点（`src/modules/project-workspace/hooks/useProjectsState.ts:909-960`）。

但 attention 仍是前端推断：

- `SessionAttentionLevel = 'action' | 'notice' | 'notice-seen'`；只有 `permission_request` 算 action，其它（包括 error）都算 notice（`src/shared/types.ts:2252-2262`；`useProjectsState.ts:48-55`）。
- `markSessionAttention`：跳过当前查看的 session；action 不降级为 notice；已读 notice 不被无新内容的信号重新点亮；真正的新信号可以重新点亮（`:667-721`）。
- `noteSessionViewed`：查看只证明「读过」，不证明「处理过」；只有 notice 会进入 grace，画空心点；镜像到 localStorage，重载后恢复（`:757-790`）。
- 实时事件：`permission_request` 记 requestId；`permission_resolved/cancelled` 在**别的设备**回答时，清掉该 session 的最后一个 pending 并清 attention；其它大多数事件 kind 标 attention，排除 `chat_subscribed/loading_progress/session_upserted/scheduled_messages_changed/status/stream_end/permission_resolved/permission_cancelled/websocket_reconnected`（`:1245-1345`）。
- 这意味着 CloudCLI 的跨设备「审批已在别处回答」已经能收敛；缺的是**服务端统一的相位**与**失败/限额等 needs-you 语义**，不是从零做跨端。

UI 侧：

- 侧栏三态：activity spinner/紫点、attention 琥珀胶囊（action）/蓝色实心或空心点（notice/notice-seen）、draft 笔（`src/modules/sidebar/SessionStatusIndicators.tsx:49-120`）。
- favicon 三态：approval > failure > completion；completion 600ms 闪、failure 常亮、approval 1200ms 闪；approval 粘到 pending 清空；后台 tab 挂起清除，回到前台再倒数 2 秒（`src/shared/favicon.ts:1-31,120-260`）。
- **没有 Dock/任务栏角标**；Electron 只有托盘菜单（`electron/desktopWindow.js:711-722`）。桌面通知也不看窗口焦点，直接 `new Notification(...).show()`（`electron/desktopNotifications.js:309-332`）。

### B4. 审批与问题

- `PermissionRequestsBanner`：普通请求是 Deny / Allow once；Claude/OpenCode 有 `alwaysPatterns` / `requestedPatterns`，显示「Always allow covers」，按钮是 Deny / Always allow（或 Allow and remember）/ Allow once；相同 requestId 的请求合并回答；工具输入折叠在 `<details>`（`src/modules/chat/composer/PermissionRequestsBanner.tsx:28-29,80-120,135-145,201-228`）。
- 审批横幅在 composer 上方，composer 仍可用；没有「发送时自动处理待审批」，也没有「把发送文本作为审批反馈」（`src/modules/chat/composer/ChatComposer.tsx:332-380`）。
- 问题面板：按 question 分步、单选/多选、Other 自定义、OpenCode 的 label-lists、skip/dismiss、键盘快捷键（`src/modules/chat/tools/InteractiveRenderers/AskUserQuestionPanel.tsx:30-40,95-112`）；但没有 per-question draft 持久化、回答历史、`not_resumable` 语义，也不是原生键盘布局。
- 没有 `responseCapability`、provider 选项 warning、`fullAccessOverride`、长内容头尾截断、子会话审批路由、审批身份使配额失效这些概念。

### B5. 通知

- 服务端 kind：`action_required | stop | error | info`；映射到偏好 `actionRequired/stop/error`（`server/modules/notifications/services/notification-orchestrator.service.ts:11-16,47`）。
- 去重 key 默认 `provider:kind:code:session`，窗口 20 秒（`:86,324-326`）；requestId 不参与。
- payload code：`permission.required`、`run.stopped`、`run.background_completed`、`run.failed`、`agent.notification`、`push.enabled`（`:213,276,400-459`）。
- 通道：webPush、desktop（WS）、bark、webhook；偏好是 **per-user** 的 channels/events，不是 per-device（`server/modules/database/repositories/notification-preferences.ts:9-42`；设置 UI `src/modules/settings/tabs/NotificationsSettingsTab.tsx:269-300`）。
- 桌面 WS 按 deviceId 注册，`showNativeNotification` 不看焦点；点击打开对应 session（`electron/desktopNotifications.js:6-7,144-145,255-264,309-332`）。
- Web Push 的 service worker 用 tag/renotify，点击优先 focus 已有 client 并 `postMessage`，否则打开 `/session/:id`（`public/sw.js:104-130`）；没有 `visibilityState` / 在屏 session 判断。
- iOS 没有 APNs：Live Activity 只能本地更新，免费签名没有 `aps-environment`，`pushType` 恒为 nil（`ios/App/App/CloudCLIActivityPlugin.swift:4-16,134-138`）；Live Activity 在 run 持续 2 秒后才开始，15 分钟 stale，跟随被观看的 session（`src/modules/mobile-live-activity/LiveActivityTracker.tsx:1-60`）。

### B6. 连接状态

- WS 重连：3 秒起、指数退避、上限 30 秒；页面重新可见 2 秒内的 close 视为挂起时排队，立即重连；隐藏超过 60 秒视为 server 已杀 socket（`src/shared/context/WebSocketContext.tsx:53-66,148-172`）。
- UI 只有 `connecting | connected | disconnected` 三态和一行 `Reconnecting...`（`src/modules/project-workspace/WorkspaceConnectionStatus.tsx:13-14`）。
- 没有 hop 诊断、没有「第一个失败阶段」、没有可复制的诊断信息。

---

## C. 可借鉴项清单

### C1. 移动审批交互模型（P1）

**缺口**：CloudCLI 把审批压成「Deny / Allow once / Always allow」，问题面板是另一套；移动端（Capacitor WebView）没有任何「这个连接能不能答」「为什么全权限还弹」「发送时还有审批怎么办」的表达。

**T3 证据**：`PendingApprovalCard.tsx:23,35-45,49-91,100-111,124-145`；`providerPolicy.ts:58-77`；`orchestrationV2.ts:1500-1521`；`ThreadDetailScreen.tsx:867-900,893,909-913,1051,1340-1380`；`PendingUserInputCard.tsx:48-55,89-128,287-371,407-414`。

**做法**：

1. 把审批请求契约扩成 provider 可描述的形状：`options[]`（decision、label、warning）、`responseCapability`（live/message/not_resumable）、`supportsFeedback`、`fullAccessOverride`。客户端不再自己拼「Always allow」；provider 没给就不显示。
2. 不能答时禁用按钮并给一句可读原因（「This connection cannot respond to approvals.」），不要静默失败或假装成功。
3. 长 tool input 用头/尾预览 + 中间隐藏字符数；warning 用警示色；`fullAccessOverride` 可展开解释。
4. 明确「发送时还有待审批」的策略，二选一并在 UI 说清楚：
   - 支持 feedback：把发送文本作为审批反馈，禁止附件/额外上下文；
   - 不支持：先 decline 全部，再发送；decline 期间若草案被改或来了新审批，中止发送。
   - 若同时有**待输入问题**，T3 不自动 decline（`activePendingUserInput === null` 才走该路径）；CloudCLI 应明确要求先回答问题，或给出「回答问题并发送」的显式动作。
   现在 CloudCLI 是「直接发送」，审批仍挂着，用户在手机上容易以为已经处理。
5. 子 agent/子 thread 的审批显示来源并提供跳转，不要全平铺到父 thread 的横幅。
6. 问题卡保留 per-question draft、回答历史、`not_resumable` 判断；移动端按 iOS overlay / Android in-flow 适配键盘高度。

**成本**：中（契约 + 2 个组件 + 竞态测试）。**风险**：provider 差异（Claude/Codex/OpenCode/Cursor）、跨端同时回答的竞态、feedback 语义只有部分 provider 支持。

**验收**：

- provider 给 3 个选项就渲染 3 个，不额外造「Always allow」；
- `not_resumable` 时按钮禁用并显示原因；
- 长输入显示头尾与隐藏字符数，不出现无限滚动；
- 发送时按选定策略处理审批，竞态下不会丢消息或重复回答；
- 在手机回答后，桌面同 requestId 的横幅在合理时间内消失；
- 子 thread 审批可从父 thread 一步打开。

**与 Orca/01 关系**：Orca 未覆盖；01 也未展开。纯增量。

---

### C2. 服务端注意力相位投影（P1，归入 Orca D1）

**缺口**：CloudCLI 的 action/notice 是前端按 `event.kind` 推断；`error` 被定为 passive notice（`useProjectsState.ts:48-55`），而 T3 把 `failed`、`limited` 都算 needs-you（`ThreadNotificationCoordinator.tsx:270-276`）。CloudCLI 没有「waiting_for_approval / waiting_for_input / stale」这种可被所有客户端一致渲染的相位，也没有 background work / subagent 对相位的压制规则。

**T3 证据**：`agentAwareness.ts:130-212`；`AgentAwarenessRelay.ts:85-140,155-180,369-384,589-626`；`Orchestrator.ts:4420-4445`；`orchestrationV2.ts:621-671`；`threadVisits.ts:8-10,150-230`；`ProjectionStore.ts:1133,2600,3499`。

**做法**：

1. 服务端为每个 session 计算 `phase`：`waiting_for_approval | waiting_for_input | running | completed | failed | stale`（可再加 `starting`）。输入：pending runtime requests、run status、background tasks、subagent requests、stop requested。
2. 只有相位变化才广播；visit / mark-unread / snooze / pin / tag 等只改已读的事件不触发 activity 广播（照 T3 的白名单裁剪）。
3. 所有客户端只渲染 phase；前端的 `notice/seen` 保留为「已读装饰」，不再作为「是否需要人」的唯一来源。
4. 已读水位继续用现有 server `session_read_state`，但补两条 T3 语义：
   - `lastVisitedAt` 只向前；`opens` 用服务端时钟；
   - 「未读完成」用 `completedAt > lastVisitedAt`，而不是任何内容时间戳；用户自己从另一台设备发的消息不应把本机标成未读。
5. 子 agent 的请求压过父 thread 的运行状态；父 thread 显示子 thread 的等待入口。

**成本**：中（server 计算 + summary 字段 + 广播裁剪 + 客户端渲染）。**风险**：CloudCLI 的事件模型是扁平的 `kind`，相位映射要按 provider 补；历史 session 没有 phase 时的回填；不要把「已读」误当「已处理」。

**验收**：

- 同一 session 在 Web/桌面/手机看到同一个 phase；
- 手机回答审批后，桌面 phase 从 `waiting_for_approval` 变 `running`，而不是继续显示 action；
- 有 background work 的 `completed` 不显示完成，等真正 settled；
- 在另一台设备发消息不会把本机标未读；
- 仅改已读的操作不触发 activity 推送。

**与 Orca/01 关系**：Orca D1 的目标已覆盖；01 C9 已提出 phase，但估计「成本高（需要 relay/push）」。T3 的相位计算本身不依赖 relay，CloudCLI 也已有 server 已读水位与 WS 广播，**成本应下调到中**。这是对 01 C9 的校正。

---

### C3. 通知门控、在屏抑制与 Dock 角标（P1，归入 Orca D1）

**缺口**：CloudCLI 的通知是「事件 → 通道」，没有「这个事件是否值得打扰」的门控；完成和错误都会推；同一审批的重复事件只靠 20 秒通用去重；桌面窗口聚焦时仍弹系统通知；没有 Dock/任务栏角标。

**T3 证据**：`ThreadNotificationCoordinator.logic.ts:30-120`；`ThreadNotificationCoordinator.tsx:83,166-170,207-238,270-285,396-408`；`notificationBadge.ts:10-42,49-69`；`mobile-notifications.md:19`。

**做法**：

1. 门控：
   - 只对 `waiting_for_approval` / `waiting_for_input` / `failed`（可加 `limited`）的**新出现**通知；
   - 完成只在 settled 时通知；background wake 的完成等 5 秒确认；
   - archived / quiet（用户已 Stop）/ snoozed 不通知完成；
   - 用 requestId/runId 去重，而不是只靠 20 秒窗口。
2. 在屏抑制：
   - 桌面端：`BrowserWindow.getFocusedWindow()` 或 webContents 聚焦时跳过原生通知；角标归 0；失焦时角标 = 待处理 needs-you 数；focus/quit 清空。
   - Web/移动端：只抑制**本客户端当前在屏的 thread**；不要因为另一台设备看过就抑制（T3 明确不这样做）。
3. 角标：
   - Electron 调 `app.setBadgeCount`（macOS/Linux）或 `setOverlayIcon`（Windows）；T3 的数量来自当前 pending 通知集合（含完成通知），不是未读数。CloudCLI 若只想算 needs-you，需要另算并明确口径。
   - Web 可继续用 favicon 三态，但 favicon 与 Dock 角标要同源，避免一个清一个不清。
4. 偏好：
   - 至少做到 per-device mute（手机静音不影响桌面）；T3 的 per-device `notifyOn*` 在移动端目前是硬编码 true（`registrationPayload.ts:50-54`），不要照抄这个「契约有、UI 没有」的半成品。

**成本**：低–中。**风险**：跨平台焦点检测；角标计数来源要单点；不要用「跨端已读」去抑制推送，否则会回到 Orca D1 未验证的假设。

**验收**：

- 同一审批的重复 upsert 只响一次；
- 有 background work 的完成不响，真正结束后响一次；
- 桌面聚焦时不弹系统通知，失焦时角标数 = needs-you 数，focus 后归零；
- 手机在审批页时不弹本 thread 的推送，但桌面仍能看到角标；
- 另一台设备查看 thread 不会让本机静音（与 T3 一致）。

**与 Orca/01 关系**：Orca D1 写的是「仅 needs-you 推送、完成默认不打扰」；T3 的实际口径是「needs-you 必推，完成在 settled 且未静音时推」——比 D1 更保守，但仍会推完成（`ThreadNotificationCoordinator.logic.ts:104-120`；`mobile-notifications.md:3`）。CloudCLI 若想完全静音完成，应在偏好里关掉 `stop`，而不是照抄 T3。**T3 的角标也不是跨端清零**；若 D1 坚持「手机查看后桌面角标清零」，需要服务端全局 needs-you 计数，CloudCLI 的 server 水位 + phase 比 T3 更适合做这件事。不要把 T3 的单客户端角标当成 D1 的完整实现。

---

### C4. 设备配对、审批与撤销 + 设备级 scope（P0，归入 Orca A2）

**缺口**：CloudCLI 只有 7 天 JWT；logout 不撤销；没有设备表、设备审批、scope、撤销。手机 onboarding 只能手填 URL，没有二维码/深链/一次性链接。

**T3 证据**：`remote-access.md:15,19,26,105-107`；`SessionStore.ts:473-483,492`；`PairingGrantStore.ts:272-289,326,344-345`；`pair.ts:227-230,508`；`relay.ts:42-75,280-294`。

**做法**：

1. `devices` 表：`deviceId`、`tokenHash`（只存 SHA-256）、`scopes`、`credentialRevision`、`lastSeen`、`revokedAt`、label/platform/appVersion。
2. 配对：
   - 一次性链接默认 5 分钟；secret 放 URL fragment，前端读取后 `history.replaceState` 清除；
   - 二维码 + `cloudcli://pair` 深链；移动端选择页支持粘贴链接；
   - 新设备审批码 10 分钟，由已有设备或 CLI 批准；可撤销；
   - 配对 session 30 天未使用需重新配对。
3. Scope：沿用 Orca A2 的分级（默认 workspace；`desktop-control` / `host-admin` / `accounts-admin` / `pairing-admin`）；每个 REST/WS 入口校验。T3 证明 per-scope token 可行，且改 scope 需重新配对（`remote-access.md:105`）。
4. 撤销：单设备或全部；`credentialRevision` 变更使旧 token 立即失效；撤销时关闭该设备的 WS。
5. 迁移：现有 JWT 在下次登录时绑定为「legacy device」；logout 可选撤销当前设备；改密码撤销全部。

**成本**：中。**风险**：迁移期旧 token 兼容；iOS Keychain 存储；深链被其他 App 抢注；secret 仍可能被截图。**验收**（负向用例必须包含）：

- 同一配对链接第二次使用被拒；
- 过期审批码被拒；
- 撤销设备后其 REST 与 WS 立即 401/断开；
- 无 scope 的 token 访问受限端点被拒；
- 配对 secret 不出现在访问日志、Referer、前端路由参数；
- 改密码后所有旧设备失效。

**与 Orca/01 关系**：Orca A2 已定为 P0，01 C6 已写 fragment + 一次性链接 + 深链。T3 的增量是**设备审批码、30 天会话、scope 表、撤销即断**这些具体 TTL 与流程。并入 A2，不另立工作包。

---

### C5. 分阶段连接诊断（P1/P2，低成本快赢）

**缺口**：CloudCLI 只有 `Reconnecting...`，用户不知道是本机断网、DNS/TLS、服务端没起、认证过期，还是 WS 握手失败。

**T3 证据**：`diagnosis.ts:20-126`（hop 为 device/tunnel/server；headline 覆盖 offline、session_pending、approval_pending、outdated、clock_skew、not_linked、relay_error、tunnel_pending、tunnel_not_enabled、released、tunnel_down、origin_unreachable、invalid_response、dns、tls、refused、timeout）；`driver.ts:73-77`（每路由 2.5 秒检查，直连先跑 500ms 再让 relay 加入）；`supervisor.ts:47-100`（重试 1s→300s、审批 pending 4s×150、establish 15s、sync 75s、probe 15s）。

**做法**：

1. 把 T3 的 hop 模型裁成 CloudCLI 的六段：**本机网络 → DNS/TLS（HTTPS 时）→ 服务端可达性（`/health`）→ 认证（401/403）→ WS 握手 → 服务端 ready**。
2. 每次失败只报「第一个失败阶段」+ 一句可执行建议；不要把所有错误堆在一起。
3. 探测要有时间预算（单段 ≤2.5 秒），不要无限 spinner；恢复后自动清状态。
4. 提供「复制诊断」：URL（去敏）、阶段、HTTP 状态、WS readyState、最近一次成功时间。

**成本**：低。**风险**：诊断文案泄露内部地址；过度诊断导致误判；不要把「连接健康」等同于「数据新鲜」。**验收**：

- 断网、DNS 错、TLS 错、服务端 502、token 过期、WS 被拒，各显示不同阶段与建议；
- 恢复后 1 个重连周期内清除错误；
- 诊断信息不含 token/密码；
- 不出现「一直 Reconnecting 但没有任何原因」。

**与 Orca/01 关系**：Orca E 是远程宿主，01 C7 是多路由；T3 的诊断与 relay hop 绑定，但 hop 思路可独立用于单服务器。建议不等 E，先做六段诊断。

---

### C6. 多路由探测与回切（P2，条件项）

**T3 证据**：路由 kind 有 relay/loopback/lan/tailnet/vpn/public/ssh（`packages/client-runtime/src/connection/routes.ts:26-32,153-159`）；`routeOrder` 为 responsive/saved，2.5 秒检查、500ms 头启动、refused route、成功后切更好路由（`driver.ts:51-226`）；supervisor 有路由冷却、探测、resume 替换（`supervisor.ts:47-100`）；文档写最快路由、回家切回、Android 保存顺序（`remote-access.md:30`）。

**CloudCLI 现状**：每个 WebView 一个 origin，没有路由目录；切服务器要回选择页。

**结论**：只有在产品确定「一个客户端管理多台/远程优先」时才做；01 C7 已写最小版（稳定 environmentId、多 route、探测、回切、HTTPS 不降级、路由集合变更撤销信任）。本报告不重复，只补 T3 的「500ms 头启动 + 2.5 秒检查 + refused route」三个实现细节。**P2，条件项**。

**成本**：高。**风险**：客户端逻辑与测试矩阵大；TLS/隧道运维；与「每 tab 一个 BrowserView」模型冲突。**验收**：LAN 断、备用路由通时会话不丢；回家后切回高优先级；HTTPS 配对后不允许明文重连；路由增删触发信任撤销、仅重排不触发。

---

### C7. 移动设备注册与 push token 生命周期（P2，条件项）

**T3 证据**：`relay.ts:42-75`；`registrationPayload.ts:40-58`；`remoteRegistration.ts:53,426,465-484,798`；`mobile-notifications.md:7-19`。

**CloudCLI 现状**：Bark endpoint、WebPush subscription、桌面 WS；iOS 无 APNs（`CloudCLIActivityPlugin.swift:4-16`）。

**结论**：如果拿到付费 Apple Developer 账号并把 APNs 产品化，可以借 T3 的**设备注册模型**（deviceId/label/platform/version/token/偏好、15 秒重试、前台刷新、注销、stale token 不覆盖新 token）；不要借 RN 实现。**P2，条件项**。

**成本**：中高（APNs 证书/密钥、服务端发送、token 失效处理）。**风险**：免费签名无法获得 `aps-environment`；token 失效与重复注册；推送隐私。**验收**：新设备注册后能收到审批推送；15 秒重试生效；前台刷新不丢 token；注销后不再推送；旧 token 不覆盖新 token。在此之前，Bark + WebPush + 本地 Live Activity 已是可用的替代。

---

## D. 不适用 / 不建议的部分及理由

| 不建议项 | 理由与证据 |
|---|---|
| **T3 Connect relay + `cloudflared` 作为核心架构** | 它是单用户、localhost 宿主的 NAT 穿透；CloudCLI 是中心化多用户 server 真值。照搬会引入第二套账号/环境身份、`cloudflared` 出站 7844、Cloudflare 离线计费（`CloudLink.ts:1231`）、host 限额（`remote-access.md:19`）。Orca 方案第 402 行已把「直搬桌面为真值的 relay/配对拓扑」列为不做；01 报告也排除了 relay/DPoP/Clerk 信任体系。只借配对/审批/scope 语义，不借拓扑。 |
| **把 Capacitor 换成 RN** | 任务明确禁止；`mobile/README.md:7-12` 也说明薄壳 + 同源 Web 是刻意选择，维护成本远低于 RN。T3 的移动审批体验可以在 WebView 内做到，不需要原生重写。 |
| **APNs + 远程 Live Activity 推送照搬** | CloudCLI 的 iOS 走 AltStore/免费签名，没有 `aps-environment`，`pushType` 只能是 nil（`CloudCLIActivityPlugin.swift:4-16,134-138`）；服务端也没有 APNs key。需要付费账号 + 推送运维，属于产品决策，不是现在的技术债。Bark/WebPush 已覆盖大部分场景。 |
| **Linked environments / 「Continue on another machine」** | T3 自己也限制很多：单向链接、30 天不活跃过期、thread 必须 idle、>50MB 要求先 push、不支持 submodule、LFS 留源机、目标分支有源机没有的 commit 就拒绝（`remote-access.md:72-99`）。这与 CloudCLI 的 server 真值、Git 面板模型冲突，复杂度远高于收益。 |
| **Guest links 的实时访客交互** | T3 的 guest link 是「匿名浏览器看一个 thread、消息等 owner Send/Dismiss、无 diff/审批/模型切换」（`docs/user/guest-links.md:3-19`）。CloudCLI 已经是多用户，且有静态 transcript 分享（`server/modules/shares/shares.service.ts:38-60`）；再做实时 guest 审批是另一个产品，不是当前缺口。 |
| **SSH device hosts / Simulator / Simlock** | 与 CloudCLI 的编码 agent 产品无关（`devices.md:34-50`）；CloudCLI 没有设备流媒体/模拟器面板，也不应为此引入 SSH 设备编排。 |
| **桌面端「启动 server 子进程」本身** | CloudCLI 已经做了（`electron/localServer.js:466-472`）。T3 的 readiness 探针、500ms→10s 退避、3 分钟超时、5s 终止再 SIGKILL（`DesktopBackendManager.ts:463-530`）可以作为健壮性参考，但不是新能力。 |
| **多 host 负载均衡（Prefer/Normal/Less often/Manual）** | 需要「单客户端多环境」；CloudCLI 现在每个 WebView 一个 origin（`mobile/README.md:7-12`），没有 host 目录。与 01 C7 一样，等产品立项。 |
| **DPoP / 签名 JWT proof / relay 的 link scopes** | 这些是 T3 relay 的信任机制（`relay.ts:270-400`）；CloudCLI 没有 relay，也没有对应威胁模型。设备级 scope 用普通 JWT/session 表即可，不需要 DPoP。 |
| **Host 资源告警（内存/磁盘/CPU pill）** | T3 的 host pressure 提示（`background-service.md:57-73`）依赖服务端有 host 指标；CloudCLI 目前没有。可作为 P3 备选，不属于本维度。 |

---

## E. 两个关键问题

### E1. T3 Connect 隧道是否适合 CloudCLI（server 为真值、多用户）？

**作为核心远程访问架构：不适合。作为设备授权流程的参考：适合。**

理由：

1. **真值模型冲突**。T3 的 environment 是「一台运行中的 server 及其机器」，relay 把客户端接到某个 host environment（`remote-access.md:3-11`）；CloudCLI 的 session 真值在中心 server，桌面只是本地宿主。把用户的桌面通过 relay 接进来，会多出一个「环境」身份，session/权限/已读都要跨两套真值同步，正是 Orca 第 402 行排除的形态。
2. **身份重复**。T3 Connect 账号是第二套身份，relay link 再叠一层 scope（`relay.ts:280-294`）；CloudCLI 已有用户/JWT，设备授权应挂在现有 user 下，而不是新增一个云账号。
3. **运维与成本**。`cloudflared` 要出站 7844（`t3-connect-troubleshooting.md:22`）；Cloudflare 在隧道离线时仍计费（`CloudLink.ts:1231`）；空闲隧道 5–10 分钟清理（`remote-access.md:106`）；免费 3 host、付费 10/100（`:19`）。CloudCLI 要么自建这套 relay，要么依赖 Cloudflare，两者都不是当前阶段的必要投入。
4. **需求不匹配**。CloudCLI server 本身已有可达 URL；移动端选择页接受任意 URL（`mobile/www/picker.js:11-12`）；桌面端可以开 LAN 暴露（`electron/localServer.js:346-356`）。NAT 穿透是**部署层**问题，用 Cloudflare Tunnel / Tailscale / 反代即可，不需要在应用内再建一套 relay 与账号。
5. **什么情况下才考虑**：如果 CloudCLI 要做「单用户、桌面即宿主、无中心 server」的模式，relay 才有意义；但那是另一个产品形态，和当前多用户 server 真值冲突。

**该借的部分**：一次性配对链接（5 分钟）、二维码/深链、设备审批码（10 分钟）、设备级 scope、30 天会话、撤销即断（C4）。这些不依赖 relay，可以直接落在 Orca A2 上。

### E2. CloudCLI 缺哪些移动审批细节？

按影响排序：

1. **Provider 选项与 warning**。CloudCLI 自己合成 Deny/Allow once/Always allow；T3 用 provider 给的 `options[]`，每个选项可带 warning（`PendingApprovalCard.tsx:35-45`；`providerPolicy.ts:58-77`）。CloudCLI 在 `PermissionRequestsBanner.tsx:135-228` 只区分 alwaysPatterns 与普通请求，缺少「这个选项为什么危险」的表达。
2. **`responseCapability`**。T3 区分 live/message/not_resumable，不能答时禁用并解释（`PendingApprovalCard.tsx:44,139-145`；`orchestrationV2.ts:1500-1510`）。CloudCLI 没有「这个连接能不能答」的概念，按钮永远可点。
3. **长内容头尾截断**。T3 显示头/尾 + 中间隐藏字符数（`PendingApprovalCard.tsx:49-91`）；CloudCLI 把工具输入塞进 `<details>`（`PermissionRequestsBanner.tsx:80-120`），长命令要么全展开要么全折叠，没有「安全预览」。
4. **`fullAccessOverride` 解释**。T3 在「全权限仍弹审批」时解释是用户 ask rule 还是 provider 强制检查（`PendingApprovalCard.tsx:100-111`；`providerPolicy.ts:66-70`）。CloudCLI 没有这个概念，用户会困惑「我不是全权限吗」。
5. **发送即反馈 / 先 decline 再发**。T3 在发送路径上处理待审批：支持 feedback 就把文本当反馈（不带附件），否则 decline 全部再发，并检查竞态；有待输入问题时不走自动 decline（`ThreadDetailScreen.tsx:1340-1380`）。CloudCLI 的 composer 在审批横幅下方照常发送（`ChatComposer.tsx:332-380`），审批仍挂着，用户以为已经回答。
6. **子会话审批路由**。T3 把子 thread 的审批/问题做成入口并打开子 thread（`ThreadDetailScreen.tsx:893,909-913`）；CloudCLI 把所有 pending 平铺在一个 banner 里，没有来源 thread。
7. **问题卡的 draft/历史/可答性**。T3 有 per-question draft、回答历史、`not_resumable`、iOS overlay/Android in-flow（`PendingUserInputCard.tsx:48-55,89-128,287-371,407-414`）；CloudCLI 的 `AskUserQuestionPanel` 有分步/Other/skip，但没有 draft 持久化、历史、可答性语义（`AskUserQuestionPanel.tsx:30-40,95-112`）。
8. **审批身份使配额失效**。T3 把 `activePendingApproval.requestId` 纳入 usage limit panel 的 key，任一客户端回答后配额面板失效（`ThreadDetailScreen.tsx:1051`）；CloudCLI 没有这个联动。
9. **通知去重按 requestId**。T3 的 attention key 用 `status:requestId`，同一审批不会重复通知（`ThreadNotificationCoordinator.tsx:277-283`；`ThreadNotificationCoordinator.logic.ts:70-86`）；CloudCLI 是 20 秒通用 dedupe（`notification-orchestrator.service.ts:86,324-326`）。
10. **移动端键盘/布局**。T3 的审批与问题卡按 iOS overlay / Android in-flow 处理键盘（`ThreadDetailScreen.tsx:1000-1050`；`PendingUserInputCard.tsx:407-414`）；CloudCLI 是 Web composer，虽然有 Capacitor Keyboard 插件，但没有针对审批面板的原生布局策略。

---

## F. 与 Orca D1/E 及 01 C6/C7/C9 的重叠矩阵

| 本报告项 | 既有工作包 | 关系 | 建议 |
|---|---|---|---|
| C1 移动审批交互 | 无 | **新增** | 独立做，P1；可与 A2 无关 |
| C2 服务端相位投影 | Orca D1；01 C9 | D1 覆盖目标，T3 更具体；01 C9 估的成本偏高 | 并入 D1；先做 phase，不依赖 relay |
| C3 通知门控/角标 | Orca D1；01 C9 | D1 写「仅 needs-you、完成不打扰、Tray/Dock 角标」；T3 仍会推 settled 完成 | 并入 D1；先决定完成是否静音，再决定角标口径「本客户端/跨端」 |
| C4 设备配对/撤销/scope | Orca A2；01 C6 | A2 已 P0；01 C6 已写 fragment/一次性链接/深链 | 并入 A2；T3 补审批码、30 天、scope、撤销即断 |
| C5 分阶段连接诊断 | Orca E（弱相关）；01 C7 | E 是远程宿主，01 C7 是多路由；T3 的 hop 思路可独立 | 先做单服务器六段诊断，P1/P2 |
| C6 多路由 | Orca E；01 C7 | 01 C7 已写最小版 | 条件项，等「单客户端多机」立项 |
| C7 设备注册/push token | Orca D1/E；无 | APNs 受签名限制 | 条件项，付费账号后再做 |
| D 不借 relay | Orca 第 402 行已排除；01 D 也已排除 | **一致** | 只借授权语义，不借拓扑 |

**关键校正**：T3 的角标是「本客户端当前 pending 通知数」，focus 清零；它**没有**实现 Orca D1 的「手机查看后桌面角标清零」。D1 若坚持跨端清零，应基于 CloudCLI 的服务端 `session_read_state` + phase 计算全局 needs-you 数；T3 只能提供门控与「在屏抑制」的客户端实现，不能提供跨端角标口径。

---

## G. 建议落地顺序（仅本维度）

1. **C4（A2 切片，P0）**：如果 A2 尚未开工，先做 `devices` 表 + logout/改密撤销 + 设备列表；再加一次性配对链接/二维码/深链与审批码。安全地基优先。
2. **C5（P1/P2，独立）**：六段连接诊断，成本低，先替换 `Reconnecting...`。不依赖 A2/C2。
3. **C1（P1，独立）**：审批契约 + 移动端审批卡/问题卡。可与 C2 并行。
4. **C2（P1，归 D1）**：server phase + 广播裁剪 + 未读完成语义；随后做 C3 的门控、在屏抑制与 Dock 角标。
5. **C6/C7（P2，条件项）**：等多环境/APNs 产品决策。

依赖关系：C1、C5 无依赖；C2 的 phase 计算可独立，C3 的跨端角标口径依赖 A2 的设备身份（若只做本客户端角标则不需要）；C4 是 A2 的一部分。Orca 的 `A2 → D1` 仍成立，但 CloudCLI 已有 server 已读水位，D1 的「读」半程可以先做，「设备级」半程等 A2。

---

## 附录：关键证据索引

### T3 Code（相对 `t3code/`）

| 结论 | 证据 |
|---|---|
| T3 Connect 四段链路与 7844 | `docs/user/t3-connect-troubleshooting.md:3-10,22` |
| 设备审批 10 分钟、30 天会话、3/10/100 host、scope、idle 清理 | `docs/user/remote-access.md:15,19,26,30,105-107` |
| relay 契约与失败原因 | `packages/contracts/src/relay.ts:157-158,190-260,383-390` |
| 隧道必须回 server、离线计费、复用 | `apps/server/src/cloud/CloudLink.ts:586,1231,1246` |
| session 30 天 / 撤销 | `apps/server/src/auth/SessionStore.ts:473-483,492` |
| 一次性 5 分钟 / 桌面 bootstrap 24 小时 | `apps/server/src/auth/PairingGrantStore.ts:326,344-345` |
| 桌面 server 子进程与退避 | `apps/desktop/src/backend/DesktopBackendManager.ts:40-55,463-530` |
| local-only vs LAN 暴露 | `apps/desktop/src/backend/DesktopServerExposure.ts:70-141` |
| preview tunnel 只拨 loopback | `apps/server/src/preview/PreviewTunnel.ts:1-3,70-100` |
| 相位解析与标题 | `packages/shared/src/agentAwareness.ts:130-212` |
| 发布白名单 / 去重 / snooze / 5 秒确认 | `apps/server/src/relay/AgentAwarenessRelay.ts:85-140,155-180,369-384,589-626` |
| visit 只改已读；lastVisitedAt 只向前，opens 用服务端时钟 | `apps/server/src/orchestration-v2/Orchestrator.ts:4420-4445` |
| 审批 options/decision/warning | `packages/contracts/src/providerPolicy.ts:58-77` |
| responseCapability / feedback | `packages/contracts/src/orchestrationV2.ts:1500-1521` |
| 审批卡默认项、头尾截断、full access | `apps/mobile/src/features/threads/PendingApprovalCard.tsx:23,35-45,49-91,100-111,124-145` |
| 发送时 decline/feedback | `apps/mobile/src/features/threads/ThreadDetailScreen.tsx:1340-1380` |
| 通知门控 | `apps/web/src/components/ThreadNotificationCoordinator.logic.ts:30-120` |
| 前台抑制与角标 | `apps/web/src/components/ThreadNotificationCoordinator.tsx:83,166-170,207-238,396-408`；`apps/desktop/src/ipc/methods/notificationBadge.ts:10-42,49-69` |
| 移动端在屏抑制 | `apps/mobile/src/features/agent-awareness/foregroundNotificationBehavior.ts:19-27`；`notificationNavigation.ts:11-26` |
| 跨端 push 不静音 | `docs/user/mobile-notifications.md:19` |
| 连接 hop 诊断 | `packages/client-runtime/src/connection/diagnosis.ts:20-126` |

### CloudCLI（相对 `cloudcli/`）

| 结论 | 证据 |
|---|---|
| 移动端薄壳、选择页、冷启动还原 | `mobile/README.md:7-12`；`mobile/www/picker.js:11-12,364`；`src/modules/mobile-session-restore/RestoreTargetTracker.tsx:1-80` |
| 桌面本地 server 与 LAN 暴露 | `electron/localServer.js:12,346-356,466-472` |
| JWT 7 天 / logout 不撤销 | `server/modules/auth/auth.middleware.ts:104-112`；`server/modules/auth/auth.service.ts:217-225` |
| 服务端已读水位 | `server/modules/database/repositories/session-read-state.db.ts:63-75`；`src/shared/sessionReadState.ts:30-90` |
| 未读 = 内容时间戳超过水位 | `server/modules/projects/services/projects-with-sessions-fetch.service.ts:176-188` |
| attention 前端推断、action 只给 permission_request | `src/modules/project-workspace/hooks/useProjectsState.ts:48-55,667-721,1245-1345` |
| 侧栏三态 / favicon | `src/modules/sidebar/SessionStatusIndicators.tsx:49-120`；`src/shared/favicon.ts:1-31,120-260` |
| 无 Dock 角标、桌面通知不看焦点 | `electron/desktopWindow.js:711-722`；`electron/desktopNotifications.js:309-332` |
| 审批 banner 选项 | `src/modules/chat/composer/PermissionRequestsBanner.tsx:28-29,80-120,135-145,201-228` |
| composer 不处理待审批 | `src/modules/chat/composer/ChatComposer.tsx:332-380` |
| 通知 kind/dedupe/payload | `server/modules/notifications/services/notification-orchestrator.service.ts:11-16,47,86,213,276,324-326,400-459` |
| 通知偏好 per-user | `server/modules/database/repositories/notification-preferences.ts:9-42` |
| WS 重连 3s→30s / 简单状态 | `src/shared/context/WebSocketContext.tsx:53-66,148-172`；`src/modules/project-workspace/WorkspaceConnectionStatus.tsx:13-14` |
| iOS Live Activity 只能本地更新 | `ios/App/App/CloudCLIActivityPlugin.swift:4-16,134-138` |
| 静态分享 | `server/modules/shares/shares.service.ts:38-60` |
