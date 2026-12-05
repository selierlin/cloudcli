# 调研证据 04：移动端与多端协同

> 来源：Orca 只读调研（2026-12-05）。路径前缀 `orca/` = `/Users/selier/Projects/open_projects/orca`，`cloudcli/` = `/Users/selier/Projects/open_projects/cloudcli`。

## Orca 的实现

- 手机是独立 React Native/Expo App，不是 WebView 套壳；桌面进程在 `6768` 端口起 WebSocket RPC 供手机连接（`orca/mobile/README.md`、`orca/mobile/src/pairing/pairing.ts`）。
- 配对用二维码/深链发放 deviceToken + 公钥，并用 scope 区分「手机受限」与「浏览器全功能」，网页端会主动拒绝 mobile scope（`orca/mobile/src/pairing/mobile-pairing-offer-scope.ts`、`orca/src/renderer/src/web/pairing/WebConnect.tsx`）。
- 远程不止 LAN：手机传输层带 Relay 中继、直连自动升级、断线重连、凭据轮换与恢复（`orca/mobile/src/transport/relay/mobile-relay-direct-upgrade.ts`、`.../mobile-relay-reconnect-controller.ts`）。
- 多主机聚合：手机把所有已配对主机/远程 server 的 worktree 合成一个列表，在 HostScreen 内切换，不需要换设备（`orca/docs/site/content/docs/mobile.mdx`、`orca/mobile/src/host-screen/HostScreen.tsx`）。
- 混合渲染：原生页面 + `mobile-web-shell` 在 WebView 中运行桌面下发的 web bundle，带 schema/pageVersion 兼容闸门、哈希校验与 fetch 拒因（`orca/mobile/src/mobile-web-shell/MobileWebShellScreen.tsx`、`orca/mobile/src/transport/web-bundle/mobile-web-bundle-compat.ts`）。
- 桌面是唯一事实源：手机只是远程控制，Chat UI 也是覆盖在桌面会话上的视图（`orca/docs/site/content/docs/mobile.mdx`）。
- 手机能力覆盖终端回溯、发键/输入、Chat UI、附件拍照、语音、模型与会话选项、批量关 tab、双向同步的 Quick Commands（`orca/docs/site/content/docs/mobile.mdx`、`orca/mobile/src/terminal/quick-commands/`）。
- 外部入口抽象为 Bot：Slack/Linear/GitHub 的外部消息由 Orca Cloud connector 承接，桌面 `ConnectorCloud` 轮询并把外部线程映射为本地会话/工作项（`orca/src/main/connector-cloud/connector-cloud.ts`、`orca/src/main/external-conversations/external-conversation-host.ts`）。
- 工单与仓库入口：Linear/Jira/GitHub 均有读取层、任务抽屉、工作树关联与 CLI skill（`orca/src/main/linear/`、`orca/src/main/jira/`、`orca/src/main/github/`、`orca/skills/orca-linear/SKILL.md`、`orca/skills/orca-jira/SKILL.md`）。
- 入站 webhook 可派活：调用先落 host ledger，再走与 connector trigger 相同的事件路径启动 automation（`orca/src/main/webhooks/webhook-host-service.ts`、`orca/src/main/webhooks/webhook-call-runs.ts`）。
- 「需要你」分 reason（完成/终端 bell/手动未读），按 surface 活跃度、是否在屏、workspace 静音做准入，并支持自动已读（`orca/src/renderer/src/attention/agent-attention-policy.ts`、`on-screen-attention-scan.ts`、`agent-auto-ack-presence.ts`）。
- 多端已读同步：客户端每 10s 上报屏上 workspace/tab，主机据此抑制已读；跨设备归属用 pairing 判「别人的 worktree」（`orca/src/renderer/src/attention/client-workspace-view-report.ts`、`unread/unread-badge-count.ts`）。
- 手机 push 走云网关：host 注册 token，gateway 汇总各 host 的「Needs you」为图标角标；手机有投递策略、前台接收、取消/已读对账（`orca/src/main/runtime/push/push-badge-sync.ts`、`orca/mobile/src/notifications/mobile-notifications.ts`、`dismissal/push-dismissal-reconciliation.ts`）。
- 桌面注意力可见化：tray 图标叠加琥珀点、Dock 角标；通知先设 tray 再 fanout 到手机（`orca/src/main/tray/tray-attention-icon.ts`、`orca/src/main/notifications/notification-delivery-service.ts`、`orca/mobile/src/attention/unread/UnreadDockBadgeSync.tsx`）。
- popout：Dashboard 弹出独立 BrowserWindow，独立 React root，靠 preload/主进程广播同步设置（`orca/src/renderer/src/popout.tsx`、`orca/src/renderer/src/components/dashboard-popout/DashboardPopoutRoot.tsx`）。

## CloudCLI 的现状

- 移动端是 Capacitor 薄客户端：WKWebView 直接加载用户配置的远程 server，同源使登录/聊天/WS 天然可用（`cloudcli/capacitor.config.ts`、`cloudcli/mobile/www/index.html`）。
- 有服务器保存与切换（列表、彩色标识、切 WebView），但**未发现**设备配对/设备列表/Relay 实现（`cloudcli/src/shared/hooks/useSavedServers.ts`、`cloudcli/src/modules/sidebar/SidebarServerMenu.tsx`；grep `pairing|qrcode` 无实现命中）。
- 原生增强较强：iOS 灵动岛/锁屏 Live Activity（仅本地更新、无 push、15 分钟 stale）、会话恢复、WebView 缓存、深链、触感（`cloudcli/ios/App/App/CloudCLIActivityPlugin.swift`、`cloudcli/src/modules/mobile-live-activity/LiveActivityTracker.tsx`、`cloudcli/src/modules/mobile-session-restore/RestoreTargetTracker.tsx`）。
- 手机/桌面/网页共用同一 Web 应用，响应式 + 移动 sheet；同步靠 server DB + WebSocket 广播，同一 run 可供多客户端订阅与回放（`cloudcli/server/modules/websocket/services/chat-run-registry.service.ts`、`cloudcli/src/modules/sidebar/SidebarContent.tsx`）。
- 通知多通道：Web Push(VAPID)、桌面 WS 客户端、Bark（免费签名无 APNs 的自建 iOS 推送）、出站 webhook；**没有入站 webhook**（`cloudcli/server/modules/notifications/services/notification-orchestrator.service.ts`、`bark-notification.service.ts`、`webhook-notifications.service.ts` 注释明确写 Outbound）。
- 注意力有 `action/notice/notice-seen` 三档与侧栏左右槽位，但状态是前端 `useState` Map、按本机 grace 清除，不上服务端、不跨设备（`cloudcli/src/shared/types.ts:2258`、`cloudcli/src/modules/project-workspace/hooks/useProjectsState.ts:527`、`cloudcli/src/modules/sidebar/SessionStatusIndicators.tsx`）。
- Electron 有 tray（Local/Cloud 菜单）但无未读点/角标；**没有** dashboard popout 窗口（`cloudcli/electron/desktopWindow.js:599`；grep popout 仅编辑器 modal）。
- Quick Settings 有 Commands 页，但只是 slash command 列表，不含可保存并双向同步的终端命令/agent prompt（`cloudcli/src/modules/quick-settings-panel/QuickSettingsCommandsTab.tsx`）。
- Shares 是单向 transcript 发布链接（7 天、可撤销），不是多端协同（`cloudcli/server/modules/shares/shares.service.ts`）。
- **无** Slack/Linear/GitHub/Jira 入口；外部自动化只有出站 webhook 与定时任务（`scheduled-task-dispatcher.service.ts`）。

## 可借鉴清单

| 功能点 | Orca 做法 | CloudCLI 价值 | 落地成本 | 优先级 |
|---|---|---|---|---|
| 跨端注意力已读同步 | view report + read frontier + presence 自动已读 | 高：手机/桌面同一会话不重复提醒 | 中 | P0 |
| Tray/Dock 未读角标 | tray 叠点 + dock badge | 中：桌面常驻时可见「需要你」 | 低 | P0 |
| 保存式 Quick Commands | 桌面/手机共享列表、双向同步 | 中：手机常用命令可复用 | 低 | P1 |
| Push 角标与已读对账 | gateway 汇总 needs-you，点开后对账 | 高：Bark 现无 badge/点击联动 | 高（需 APNs 付费签名或扩 Bark） | P2 |
| 统一多主机视图 | 单列表汇总本地+远程 host | 高：现在按 WebView 切服务器 | 高 | P1 |
| 入站 webhook 触发 run | ledger → 与 trigger 同路径 | 高：CI/表单/告警可直接派活 | 中 | P1 |
| 手机 push 深链到会话/item | `orca://bot/...` | 中：点通知直达而非回首页 | 低 | P1 |
| Slack/Linear/GitHub 入口 | 云 connector + 外线程映射 | 很高 | 很高（OAuth/云中继/多租户） | P2 |
| 任务抽屉 + 工作树关联 | Linear/Jira/GitHub 统一抽屉 | 中 | 高 | P2 |
| Dashboard 弹出窗口 | 独立 BrowserWindow + store 同步 | 低-中 | 中 | P2 |

## 落地前提与风险

- CloudCLI 是「服务器为真值 + 同源 WebApp」，Orca 是「桌面为真值 + 原生遥控」。照搬 Relay/配对会与现有账号登录、Capacitor 双 WebView 模型冲突；先补服务端 attention/read 存储收益更大。
- APNs 受免费签名限制，Orca 的 push gateway 需要付费开发者账号与云端组件；短期应继续 Bark/Web Push，但至少补 badge 与点击深链。
- 入站 webhook 必须做签名、重放保护、并发上限与去重；Orca 的 ledger + start slots 正是为此，CloudCLI 出站 webhook 需反向新增一套。
- 多主机统一视图要先抽 host 抽象（Orca 的 RuntimeClientTarget/host-catalog），CloudCLI 当前每个 server 是独立 WebView，改造面大。
- 移动端形态不必换：CloudCLI 的薄客户端 + 原生增强（Live Activity/会话恢复）已优于 Orca 的 RN 双端维护成本；真正缺的是「同步语义」而非 UI。

## 一句话结论

Orca 最值得抄的是「跨设备注意力闭环（上报在屏→服务端已读→角标/push 对账）」与「外部事件入口（入站 webhook、Slack/Linear 派活）」，而非它的移动端形态；CloudCLI 应保留现有薄客户端与原生增强，把精力放在服务端状态与外部入口上。
