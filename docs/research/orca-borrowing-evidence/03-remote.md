# 调研证据 03：远程主机与云端执行

> 来源：Orca 只读调研（2026-12-05）。路径前缀 `orca/` = `/Users/selier/Projects/open_projects/orca`，`cloudcli/` = `/Users/selier/Projects/open_projects/cloudcli`。

## Orca 的实现

- **四种运行模式统一为「执行宿主」**：`orca/src/shared/execution-host/execution-host.ts` 定义 `local | ssh:<id> | runtime:<id>`，项目/worktree 绑定宿主；`orca/docs/site/content/docs/ways-to-run.mdx` 说明本地、SSH、Remote Server、Cloud VM 四选一且可混用。
- **SSH 是一等公民**：`orca/src/shared/remote-runtime/ssh/ssh-types.ts` 保存 host/port/user/identity/proxyCommand/jumpHost/host-key 策略，以及 `relayGracePeriodSeconds`（0=永不回收，上限 7 天）；`orca/src/main/ssh/connection/ssh-connection.ts` 按情况选内置 ssh2 或系统 OpenSSH（GSSAPI/FIDO2 走系统），`.../connection/reconnect/` 做错误分类与分级重连。
- **首次连接自举远端守护**：`orca/src/main/ssh/host-server/ssh-host-server-on-connect.ts` 在「终端安全允许」时部署/迁移/更新托管服务，sshd 禁转发时回退 stdio；`orca/src/main/managed-server/install/` 用版本化槽位、安装锁、sha256 校验、回滚、GC 把 orcad + 固定 Node 运行时装进用户目录（`remote-install-root.ts` 的 `.orca-remote`）。
- **会话存活靠远端租约，而非笔记本**：`orca/src/main/ssh/legacy-relay/README.md` 描述 relay 进程持有 PTY lease，断连后 pane 可重挂、`pendingKill` 可跨重启；`orca/src/shared/remote-runtime/serve-supervisor/serve-supervised-terminal-durability.ts` 表明 orcad 没有独立终端守护就拒绝启动，避免重启杀终端；`orca/src/main/daemon/AGENTS.md` 记录终端守护的端点接管与防误删不变量。
- **Remote Orca Server**：`orca/src/main/orcad/serve-startup/orcad-start-contract.ts` 与 `orca/src/cli/specs/serve.ts` 提供 `orca serve --bind/--pairing-address/--allow-public/--refuse-public/--mobile-pairing`；`orca/src/main/runtime/rpc/server/pairing/device-entry.ts` 每个客户端独立 token（只存 SHA-256）、scope、grants、credentialRevision、parentDeviceId；`orca/src/cli/server/pair.ts` 提供 `pair devices/revoke`。
- **来源准入在 TCP accept 阶段就拒绝**：`orca/src/main/runtime/rpc/transports/websocket/source-admission/ws-network-source-guard.ts` 与 `orca/src/main/runtime/rpc/server/serve-network-source-policy.ts` 只放行 loopback/私网/Tailscale（100.64/10、fd7a:…），公网默认拒绝并提示 `--allow-public`。
- **每个 worktree 的云 VM**：`orca/src/shared/workspace-setup/orca-yaml-hook-types.ts` 的 `environmentRecipes` 定义 `create/suspend/resume/destroy`；`orca/src/shared/remote-runtime/ephemeral-vm-recipes/ephemeral-vm-recipes.ts` 约定 recipe 返回 `orca-server(pairingCode)` 或 `ssh` 两种连接；`orca/src/main/ephemeral-vm/runtime-service.ts` 跑脚本并持久化，`workspace-suspend.ts` 挂起后断开 SSH，`recipe-vm-*.ts` 处理 asleep/lost-contact/wake。
- **休眠 VM 不被后台登录唤醒**：`orca/src/main/ssh/connection/ssh-host-sleep-hold.ts` 对 runtime-owned target 在 workspace 睡眠时拒绝连接，防止 provider 一登录就 resume。
- **远程文件/端口/浏览器**：`orca/src/main/ssh/file-transfer/`（SFTP 上传/下载/目录传输）、`orca/src/main/ssh/port-forwarding/ssh-port-forward.ts`、`orca/src/main/ports/linux-proc-net-tcp-rows.ts`（扫 `/proc/net/tcp` 找监听端口）、`orca/src/main/browser/network/tunnels/remote-browser-socks-client-owner.ts`（按进程 owner 准入 SOCKS）。
- **断连时可读**：`orca/src/main/remote-layout-snapshot/remote-layout-snapshot-recorder.ts` 只录已推送的 tabs 帧做展示快照，离线侧边栏不空且不额外拉流。
- **云只是控制面**：`orca/src/main/webhooks/webhook-host-service.ts` 注释明确 webhook 全在 bot 执行宿主上跑；`orca/src/main/connector-cloud/connector-deliveries.ts` 用 receipt 做至少一次投递与去重。
- **方法级权限**：`orca/src/main/runtime/rpc/callers/rpc-method-permission.ts` 把 RPC 分为 workspace / desktop-control / accounts-admin / settings-write / skills-admin / pairing-admin / host-admin / device-self，配对客户端默认只拿 workspace，desktop-control 需配对时显式授予。

## CloudCLI 的现状

- **模型**：`cloudcli/server/index.ts` 默认 `SERVER_PORT=3001`、`HOST=0.0.0.0`，单体 Express+WS；`cloudcli/docs/nginx-subpath-template.conf` 说明靠外部 nginx 子路径反代，自身无 TLS/配对。
- **执行**：`cloudcli/server/modules/providers/services/provider-cli.service.ts` 用 `cross-spawn`，`cloudcli/server/modules/providers/list/claude/claude-runtime.provider.ts` 的 `cwd` 只能是本机路径；`package.json` 只有 `node-pty`，无 `ssh2`，无远程主机抽象。**无**。
- **终端**：`cloudcli/server/modules/websocket/services/shell-websocket.service.ts` 用内存 `ptySessionsMap`、`PTY_SESSION_TIMEOUT=30min`、5000 条 buffer 重连回放；socket 关闭起 30 分钟定时杀 PTY，**服务进程一退全丢**；无独立 daemon。**弱**。
- **worktree**：`cloudcli/server/modules/worktrees/services/worktree-create.service.ts` 只在本机执行 `git worktree`，无宿主选择。**无**。
- **移动端**：`cloudcli/capacitor.config.ts` 注释说明手机是薄客户端、直接加载用户填的远程 URL；`cloudcli/mobile/www/picker.js` 只是 URL 列表，**无**配对/中继/NAT 穿透/设备撤销。
- **云端 VM**：`cloudcli/docker/README.md` + `cloudcli/docker/shared/start-cloudcli.sh` 把整个 CloudCLI `nohup` 进 Docker microVM，靠 `sbx ports` 手工映射端口；是「整机沙箱」，**不是**按 worktree 的 create/suspend/resume/destroy。
- **已有的可复用件**：web push（`cloudcli/server/modules/notifications/vapid-keys.service.ts`）、进程内定时任务（`scheduled-task-dispatcher.service.ts` 的 `setInterval`）。
- **注意**：`cloudcli/shared/networkHosts.js` 只做 URL 主机名归一，不是访问控制。

## 可借鉴清单

| 功能点 | Orca 做法 | CloudCLI 价值 | 落地成本 | 优先级 |
|---|---|---|---|---|
| PTY/agent 与 Web 服务解耦 | 独立终端 daemon + 租约，服务重启不杀终端 | 修复「重启即丢会话」，是所有远程能力的地基 | 中 | P0 |
| 设备配对 + 每设备可撤销 token | pairing link、token 哈希、credentialRevision、parentDeviceId | 替换单一 7 天 JWT，支持撤销与多端 | 中 | P0 |
| 来源准入 | TCP accept 前拒绝公网，仅 loopback/私网/tailnet | 低成本堵住 0.0.0.0 暴露风险 | 低 | P0 |
| 方法级 RPC 权限 | workspace/desktop-control/host-admin 等分级 | 手机/浏览器/自动化只给最小权限 | 中 | P1 |
| SSH 自举远端守护 | 装 orcad+固定 Node，带锁/校验/回滚 | 把 agent 挪到 VPS/GPU 机，避开本机睡眠 | 高 | P1 |
| 端口转发 | `/proc/net/tcp` 探测 + forward manager + 特权端口重映射 | 沙箱/远程里跑 dev server 可在本地预览 | 中 | P1 |
| 终端资源上限 | systemd scope `MemoryMax` | 防单会话 OOM 拖垮整机 | 低 | P1 |
| 每 worktree 云 VM | `orca.yaml` 生命周期 + server/ssh 双连接 | 隔离、可丢弃的任务环境 | 高 | P2 |
| 断连布局快照 | 录制已推送帧，离线可读 | 断线时侧边栏不空 | 低 | P2 |
| 云 relay 穿透 | relay/relay-edge + mobile-cloud-relay | 手机异地也能连 | 高 | P2 |

## 落地前提与风险（安全边界）

- **远程执行 agent 等于以服务账号任意执行命令**：权限面等同 shell，不是普通 API。Orca 的防线是组合拳，缺一不可：来源准入（`ws-network-source-guard.ts`）、host key 校验先于凭据询问（`ssh.mdx`）、设备 token 哈希 + 撤销 + `credentialRevision`（`device-entry.ts`）、公网必须显式 `--allow-public`（`serve-network-source-policy.ts`）、安装锁/fencing/sha256（`orcad-remote-install.ts`、`remote-node-runtime-host-download.ts`）、终端 cgroup 内存上限（`remote-servers.mdx` 的 `ORCA_TERMINAL_MEMORY_MAX`）。
- **CloudCLI 现有边界不足**：`auth.middleware.ts` JWT `expiresIn:'7d'` 且半程自动续期；`auth.service.ts` logout 只记审计、token 到期前仍有效；`server/index.ts:190` `cors()` 全开；auth 无限流/锁定；无内置 TLS。一旦加远程执行，任何拿到 token 的人就是长期 RCE。
- **先做权限模型再做远程**：设备级 token + 撤销、方法分级、来源准入、TLS、登录限流应排在 SSH/云 VM 之前。
- **自举安装不要 sudo**：照 Orca 装用户目录、加锁、校验、回滚；并保留 `ssh-types.ts` 的 `allowRemoteCliControl` 式 per-host 开关，默认不开桌面控制。
- **端口转发只绑 loopback**，TCP/SOCKS 按 owner 校验（`remote-browser-socks-client-owner.ts`），避免本机其他进程搭便车。
- **未验证**：Orca 云 relay 的部署拓扑（GCP Cloud Run）仅来自 `cloud/docs/relay-security-2026-10-21.md`，relay 协议逐行实现未读；CloudCLI 是否有未暴露的远程实验分支未查。

## 一句话结论

Orca 把「UI 客户端」和「执行宿主」彻底拆开，用独立 daemon + 可撤销设备 + 方法级权限 + 来源准入把远程执行做成可托管的产品能力；CloudCLI 目前只是「装在哪台机器就在哪台跑」的单体 Web 服务，最该先借的是 **PTY 守护进程化 + 设备级可撤销鉴权 + 来源准入**，SSH 自举与云 VM 属于第二梯队。
