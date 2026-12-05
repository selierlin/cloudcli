# CloudCLI 借鉴 T3 Code 能力 —— 交叉核对与总方案

- 文档日期：2026-12-05
- 调研对象：`pingdotgg/t3code`（commit `b992c196`，浅克隆，2026-12-04 拉取）
- 对照对象：CloudCLI（`@cloudcli-ai/cloudcli` v1.37.11）
- 前置文档：`CloudCLI借鉴Orca能力-方案.md`（2026-12-05，Orca 6 维度）
- 证据目录：`t3code-borrowing-evidence/01–06-*.md`
- 文档状态：**待审批**

---

## 0. 给审阅者的阅读指引

本文件不是新增一份「再借鉴一遍」的清单，而是对 6 份独立调研做**交叉核对**后的合并结论。请重点判断三件事：

1. **§3 的共识与校正**——6 个 agent 相互独立，出现冲突的地方我给了裁决依据；若裁决错，后续优先级会连带错。
2. **§4 的总清单**——按「依赖 + 收益/成本」重排，不是照抄各维度自己的排序。
3. **§6 对 Orca 方案的修正**——这轮有 4 处实质性校正（相位成本、CI 形态、未知帧合并、技能缺口），不是单纯的增量。

---

## 1. 背景与目标

### 1.1 为什么再做一轮

上一轮（Orca）回答的是「CloudCLI 缺哪些能力」。这一轮换了一个更贴近的参照：T3 Code 与 CloudCLI 是**同一产品形态**——Node 服务端包住 Claude Code/Codex 等 CLI，前端 Web/桌面/手机三端展示同一批 thread。两者的代码可以逐层对照，因此这一轮回答的是「**CloudCLI 已经有的东西，T3 做得更成熟的地方在哪**」。

### 1.2 目标

- 找出 T3 Code 相比 CloudCLI 更成熟、且**能直接移植或低成本改良**的实现。
- 校正上一轮 Orca 方案中估计偏差的项（成本、形态、口径）。
- 给出合并后的优先级与路线，不引入第二套并行的「借鉴清单」。

### 1.3 非目标

- 不重写 CloudCLI 的 Express + 单包结构、Capacitor 移动端、provider 架构。
- 不与 T3 功能一一对齐；T3 的多环境/relay/durable workflow 明确不借。
- 不承诺排期，只给相对阶段与硬依赖。

---

## 2. 架构差异（为什么不能直搬）

| 维度 | T3 Code | CloudCLI | 借鉴含义 |
|---|---|---|---|
| 真值源 | 单机 server + provider JSONL | 服务端 SQLite 多用户 | 账号/配对/relay 拓扑不可搬 |
| 服务端形态 | Effect services + 单 WS 268 方法 RPC | Express REST + 按 pathname 分 4 路 WS | 借契约与协商思想，不借运行时 |
| 客户端 | Web / Electron / React Native | Web / Electron / Capacitor 薄壳 | 不换移动端形态 |
| 执行宿主 | 桌面即 host，可再挂 Tailscale/T3 Connect | 中心 server，桌面可起本地 server | 远程拓扑不搬，配对语义可搬 |
| 会话单元 | thread 自带 worktree + checkpoint | session + Git 面板 CRUD | worktree 绑定需要补 |
| 工程工具链 | vp（Vite+）任务缓存 | npm + vitest + node --test | 闸门思想可搬，缓存实现不可搬 |

**结论性假设**：

- A1：CloudCLI「服务端为真值 + 多用户 Web」不变。
- A2：T3 的 wire 契约、派发策略、worktree 生命周期、工程闸门与产品形态无关，可移植。
- A3：CloudCLI 近期不引入多环境 relay / RN 移动端 / durable workflow。

> A3 若被推翻，§4 的条件项需重新评估；A1 若被推翻，本轮一半结论失效。

---

## 3. 六个维度的共识、冲突与校正

### 3.1 无争议的共识（6 份报告一致）

| 共识 | 涉及报告 |
|---|---|
| CloudCLI **没有 `pull_request` CI**，7 个 workflow 全是 push/dispatch/release | 05，已抽查复核 |
| `NormalizedMessage` 在 `server/shared/types.ts:564` 与 `src/shared/types.ts:765` **各写一份**，`ServerEvent` 的 `kind` 无类型 | 01、02，已抽查复核 |
| provider 能力矩阵**只被前端消费**，服务端无门控 | 02 |
| worktree 只是 Git 面板 CRUD，**不绑定 agent 执行** | 03 |
| 注意力/已读部分在服务端有水位，但**相位由前端推断** | 01、04 |
| 明文凭据落库是最高风险项，T3 的「引用化」只补暴露面、**不能替代加密** | 06 |

### 3.2 三处实质性校正（推翻或调整上一轮结论）

| 编号 | 上一轮结论 | 本轮校正 | 依据 |
|---|---|---|---|
| Δ1 | Orca 方案 D1 / 01 C9 认为「服务端注意力相位」成本高（需 relay/push） | **成本下调为中**。相位计算本身不需要 relay；CloudCLI 已有服务端 `session_read_state` + WS 广播，T3 的 phase 计算与 relay 解耦 | 04 §C2、`AgentAwarenessRelay.ts` 与 `relay.ts` 分离 |
| Δ2 | Orca 方案 A4 第二步描述为「通用 preflight 框架」 | **改用 T3 形态**：一个共享映射 + 一个约 150 行的 `check-changed.mjs`，本地与 CI 同源；比通用框架更轻、更防漂移 | 05 §C2/E3 |
| Δ3 | Orca C1「未知帧落可见兜底行」 | **合并为「T3 吸收 + Orca 可见行 + 指标」**：纯服务端吸收会让「UI 少内容」不可见；纯落行会污染对话。两者必须同时存在 | 02 §C-2/D-3 |
| Δ4 | Orca 方案摘要称「CloudCLI 技能体系弱」 | **技能发现并不弱**（per-provider 根矩阵更完整），真正缺口是「**禁用某技能**」与「**为自家能力交付 SKILL.md**」；不要反向移植 | 06 §D-4 |

### 3.3 一处删减与一处纠正事实

- **删减**：Orca C3（自有 append-only journal）在 T3 侧得到验证——T3 的事件日志**有界、投影不可重建**，买到的不是「完整重放」。本轮结论：**不建 journal**，只借「轮次 settle 屏障」。
- **纠正事实**：任务书里假设的 `.t3/setup-*` 标记文件**不存在**；T3 的 setup 完成靠终端 sentinel，仓库内 `.t3/` 仅用于 sparse 模式。CloudCLI 若要 setup 脚本，用同步 spawn + 超时即可。

### 3.4 两个口径必须拍板（不能默认）

| 口径 | T3 的实际做法 | Orca D1 的写法 | 建议 |
|---|---|---|---|
| 完成通知 | 会在 settled 且未静音时推完成 | 「完成默认不打扰」 | **先定产品口径**再实现；CloudCLI 可在偏好里提供「完成静音」 |
| 角标清零 | 单客户端 pending 数，focus 清零，**不跨端** | 「手机查看后桌面清零」 | 若坚持跨端清零，必须基于**服务端**全局 needs-you 计数，T3 实现不能直接套用 |

---

## 4. 合并后的总清单

去重后共 22 项，按**依赖顺序**分组。标注：优先级 / 成本 / 依赖 / 来源报告。

### 4.1 第 0 组：零依赖、1 周内可独立完成

| # | 项 | 优先级 | 成本 | 来源 | 一句话 |
|---|---|---|---|---|---|
| G0-1 | 最小 PR CI | P0 | 低 | 05 C1（Orca A4 第一步重合） | `pull_request` → typecheck / lint / test-server / test-client |
| G0-2 | `check-changed.mjs` 改动闸门 | P0 | 低 | 05 C2 | git diff → 5 个路径桶 → 改动旁测试 + 通过缓存，本地与 CI 同源 |
| G0-3 | `--report-unused-disable-directives` + 抑制必须带理由 | P0 | 低 | 05 C6 | 元 ratchet，零存量冲击，压住豁免债务 |
| G0-4 | 协议版本 + 环境描述符 + 能力表 | P0 | 低 | 01 C2 | `GET /api/environment`；WS 版本不匹配回 426；客户端按能力隐藏入口 |
| G0-5 | 能力驱动的服务端派发策略 | P0 | 低 | 02 C-1 | `chat.steer` 注入/排队/重启/拒绝由服务端决定，前端不再猜 |
| G0-6 | 未知帧可观测兜底 | P0 | 低 | 02 C-2（合并 Orca C1） | 解码边界吸收 + 每形状一次告警 + 指标 + 可选折叠行 |
| G0-7 | 分阶段连接诊断 | P1 | 低 | 04 C5 | 本机网络 → DNS/TLS → 可达性 → 认证 → WS 握手 → ready，只报第一失败段 |
| G0-8 | `knip` 未使用代码检测 | P0 | 低 | 05 C3 | 先只查 files/deps，避免首日存量爆炸 |

### 4.2 第 1 组：协议与会话地基（2–4 周）

| # | 项 | 优先级 | 成本 | 依赖 | 来源 |
|---|---|---|---|---|---|
| G1-1 | 统一 wire 契约（`shared/contracts/`） | P0 | 中 | 无（G0-4 可并行） | 01 C1 |
| G1-2 | 显式续传契约（gap → 全量快照） | P1 | 中 | G1-1 | 01 C5 |
| G1-3 | 连接监督者三条规则（单重试 owner、先探测后替换、健康≠新鲜） | P1 | 低–中 | 无 | 01 C4 |
| G1-4 | worktree 变成会话执行单元 | P0 | 中 | 无 | 03 C1（Orca B2 同目标，T3 生命周期更完整） |
| G1-5 | 测试分片 + 改动旁测试选择 | P1 | 低 | G0-1/G0-2 | 05 C4 |
| G1-6 | 测试禁 sleep/轮询 lint | P1 | 低 | 无 | 05 C5 |

### 4.3 第 2 组：安全地基 + 会话能力（与 Orca A2 同批）

| # | 项 | 优先级 | 成本 | 依赖 | 来源 |
|---|---|---|---|---|---|
| G2-1 | 设备配对 / 审批 / 撤销 + 设备级 scope | P0 | 中 | 无 | 04 C4（并入 Orca A2） |
| G2-2 | WS 一次性 ticket + 粗粒度 scope 表 | P1 | 中 | G2-1 | 01 C3（A2 实现细节，不另立包） |
| G2-3 | 凭据引用化 + 一次性 secretRef | P0 | 中 | 无（A1 加密仍独立做） | 06 C1 |
| G2-4 | 服务端 item 快照薄层（仅 6 类） | P1 | 中 | G1-1 | 02 C-3（Orca C2 同目标，增量快照更抗丢帧） |
| G2-5 | worktree 创建阶段流 + 恢复/清理 | P1 | 中 | G1-4 | 03 C2 |
| G2-6 | commit→push→PR 堆叠动作 + CLI 优先多 forge | P1 | 中 | G1-4 | 03 C4 |
| G2-7 | 入站 webhook 事件入口 | P1 | 中 | 无 | 06 C2（Orca D2 重合，T3 形状更贴合） |
| G2-8 | 移动审批交互模型 | P1 | 中 | 无 | 04 C1 |
| G2-9 | 服务端注意力相位投影 | P1 | 中 | G2-1 | 04 C2（并入 Orca D1；Δ1 校正） |
| G2-10 | 通知门控 / 在屏抑制 / Dock 角标 | P1 | 低–中 | G2-9 | 04 C3（并入 Orca D1） |

### 4.4 第 3 组：条件项 / 高成本（产品拍板后再做）

| # | 项 | 优先级 | 成本 | 触发条件 | 来源 |
|---|---|---|---|---|---|
| G3-1 | 轮次快照 + 「Edit from here 连文件一起退」 | P1 | 高 | G1-4 完成且会话独占 worktree | 03 C3 |
| G3-2 | 正文流「服务端快照 + 边界节流」 | P1 | 低 | 仅对新 provider 灰度 | 02 C-4 |
| G3-3 | 定时任务补强（`threadMode`、补跑、去重） | P1 | 低 | 无 | 06 C4 |
| G3-4 | 技能「禁用」+ first-party `SKILL.md` | P1 | 低 | 无 | 06 C5 |
| G3-5 | 集成注册抽象（definition/driver/registry） | P2 | 中 | 出现 connector 子系统 | 06 C6 |
| G3-6 | ACP「一个核心 + 薄 flavor」收敛 | P2 | 中 | 6 个月内再接入 ≥3 个 ACP CLI | 02 C-5 |
| G3-7 | 同 provider 换模型（分隔符 + 下轮生效） | P2 | 低 | 无 | 02 C-6 第一档 |
| G3-8 | 多路由探测与回切 / 预览隧道 / push token | P2 | 高 | 产品确定多机/远程预览/付费 APNs | 01 C7/C8、04 C6/C7 |

---

## 5. 与 T3 明确不做的（6 份报告去重后）

| 不做项 | 理由 |
|---|---|
| 整套事件溯源 + CQRS 投影 / 自有 journal | T3 的日志有界、投影不可重建；迁移会冲撞 `docs/architecture/04` 的分页/懒加载不变量 |
| Effect 全栈 / 单 WS 268 方法 RPC | 与 Express + `ws` 现状冲突，改造面远大于收益 |
| 全量 27 种 TurnItem + 70 项能力 | 大量类型在 CloudCLI 无对应 UI，会造出死能力 |
| T3 Connect relay / cloudflared 作核心远程架构 | 单用户 localhost 穿透，与中心多用户 server 冲突；只借配对/授权语义 |
| RN 移动端 / 桌面自绘 UI | 形态不变；缺的是协议语义，不是 UI 框架 |
| durable workflow 引擎 | 假设单机单 owner，多用户下无法按用户隔离 |
| `test-cached.ts` / `scenarios:prove` / `evals` 原样移植 | 绑死 vp 任务缓存与全应用 e2e/付费模型 |
| `provider-acp-registry` 的 auto/npx/uvx 自动分发 | 会下载并执行第三方可执行文件，新增 RCE 面 |
| 自动解合并冲突 / 多环境 thread handoff / guest 实时审批 | 两边均明确不做或产品面不同 |
| 多 worktree 的 APFS CoW、sparse checkout、submodule 全矩阵 | 量级未到，做了没有用户 |

---

## 6. 对 Orca 方案的修正清单

建议在 `CloudCLI借鉴Orca能力-方案.md` 上直接修订以下 5 处，避免两份文档打架：

| Orca 方案位置 | 修正 |
|---|---|
| §5-A4 第二步（改动范围闸门） | 改用 T3 的「共享映射单脚本」形态，替换「通用 preflight 框架」描述 |
| §5-C1（未知帧兜底） | 改为「吸收 + 每形状一次告警 + 指标 + 可选折叠行」三件套 |
| §5-D1（跨端注意力） | 相位计算成本下调为中；补充「完成通知/角标口径需产品先拍板」 |
| §附录 ratchet | 把 `--report-unused-disable-directives` + 抑制理由列为**业务 ratchet 的前置**，而非第 40 个 ratchet |
| §3.5 技能描述 | 更正为「技能发现已完整；缺禁用与 first-party 交付」 |

**合并结论**：Orca 方案的安全（A1/A2）、编排（B 组）、远程（E）骨架不变；T3 本轮的价值集中在 **wire 契约、派发策略、worktree 生命周期、工程闸门、入站 webhook、移动审批** 六块，均为 Orca 方案的补充或更优实现。

---

## 7. 开放决策点（需拍板）

| 编号 | 决策 | 选项 | 建议 |
|---|---|---|---|
| T1 | 先做「协议 + 派发」还是先做「worktree 绑定」 | ① G0 组 + G1-1 ② 直接 G1-4 | ①，两者互不阻塞，但协议改动会影响后续所有端 |
| T2 | 是否引入 `shared/contracts/` 单点契约 | ① 只做 WS 帧第一批 ② 含 REST DTO 全量 | ① 起步，REST 第二批 |
| T3 | 服务端 item 快照的类目 | ① 6 类（text/reasoning/tool/subagent/plan/notice） ② 暂不做 | ①，以兼容追加方式落地 |
| T4 | 完成通知是否默认静音 | ① 静音 ② 按 T3 推 settled 完成 | 与 Orca D1 口径一起定，二者择一 |
| T5 | 角标口径 | ① 本客户端 pending ② 跨端全局 needs-you | 若产品坚持跨端，必须基于服务端计数 |
| T6 | 多环境 / 远程预览是否在路线内 | ① 是 ② 否/暂缓 | 否则 G3-8 全部不做 |

---

## 8. 风险登记（新增或加强的）

| 编号 | 风险 | 影响 | 缓解 |
|---|---|---|---|
| T-R1 | wire 契约迁移期两侧类型重复定义 | 类型漂移、编译通过但运行不一致 | 第一批只做 WS 帧；用别名收敛；CI 断言「定义只有一处」 |
| T-R2 | item 快照薄层回归分页/滚动不变量 | 核心体验退化 | 以 `docs/architecture/02/04` 的检查项逐条验收；旧推断路径保留回退 |
| T-R3 | worktree 绑定后多用户共享路径 | 跨用户数据破坏 | 共享 worktree 一律拒绝，不做复用 |
| T-R4 | 轮次文件回退在共享 checkout 上执行 | 破坏其他会话 | 硬门槛：无独占 worktree 时服务端拒绝 |
| T-R5 | `check-changed` 映射漏项导致本地绿/CI 红 | 带病合入 | `push main` 仍跑全量兜底 |
| T-R6 | 相位/角标口径未定就实现 | 多端行为不一致、返工 | T4/T5 先拍板 |

---

## 9. 建议路线（合并三份落地顺序）

```text title=T3 借鉴分阶段路线
阶段 0（1 周，零依赖）
  G0-1 PR CI
  G0-2 check-changed
  G0-3 禁豁免债务
  G0-4 协议版本 + 能力表
  G0-5 服务端派发策略
  G0-6 未知帧兜底
  G0-7 连接诊断
  G0-8 knip

阶段 1（2–4 周，协议与会话地基）
  G1-1 统一 wire 契约
  G1-2 续传契约
  G1-3 连接监督者
  G1-4 worktree 绑定会话
  G1-5 测试分片
  G1-6 测试 lint

阶段 2（与 Orca A2 同批）
  G2-1 设备配对/撤销/scope
  G2-2 WS ticket + scope 表
  G2-3 凭据引用化
  G2-4 item 快照薄层（6 类）
  G2-5 worktree 阶段流
  G2-6 commit→push→PR
  G2-7 入站 webhook
  G2-8 移动审批交互
  G2-9 相位投影
  G2-10 通知门控/角标

阶段 3（拍板后）
  G3-1 轮次快照 + 文件回退
  G3-2~G3-8 按条件逐项
```

**硬依赖**：`G1-1 → G2-4`、`G1-4 → G2-5/G2-6/G3-1`、`G2-1 → G2-2/G2-9`、`G2-9 → G2-10`。G0 组全部可并行。

---

## 10. 附录：6 份证据报告

| 文件 | 维度 | 核心结论 |
|---|---|---|
| `t3code-borrowing-evidence/01-architecture-multisurface.md` | 架构 / 多端 / 通信 | 统一 wire 契约、协议版本 + 能力表是两项 P0；不换 Effect RPC/RN |
| `02-provider-adapter.md` | Provider / 事件模型 | 能力驱动派发、未知帧吸收、item 快照薄层；不搬事件溯源 |
| `03-thread-checkpoint-git.md` | thread / checkpoint / Git | worktree 是执行单元；轮次快照可做但有前置；不建 journal |
| `04-remote-mobile.md` | 远程 / 移动 / 注意力 | 移动审批契约、服务端相位、设备配对；不搬 relay |
| `05-engineering-guards.md` | CI / 测试 / 性能 | 单文件 check-changed + 元 ratchet；`test-cached` 不可搬 |
| `06-ecosystem-automation.md` | 技能 / 自动化 / 密钥 | 入站 webhook、凭据引用化、能力 service 化；不做 durable workflow |

**方法**：6 个独立只读 agent 按维度并行调研，主笔做交叉核对与冲突裁决；每条结论要求 `文件路径:行号` 证据。
**局限**：浅克隆无 git 历史；未读 T3 `native/` 与 `mobile/` 全部实现；CloudCLI 是否存在未公开迁移计划未验证。
**快照时间**：2026-12-05。T3 Code `b992c196`，CloudCLI v1.37.11。
