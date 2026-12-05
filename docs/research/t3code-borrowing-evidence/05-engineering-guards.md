# T3 Code 工程护栏 / CI / 测试 / 性能度量 —— 借鉴调研

- 调研日期：2026-12-05
- 调研对象：T3 Code（`/Users/selier/Projects/open_projects/t3code`）
- 目标项目：CloudCLI（`/Users/selier/Projects/open_projects/cloudcli` v1.37.11）
- 前置文档：`docs/research/CloudCLI借鉴Orca能力-方案.md`（A4 与附录 ratchet）
- 结论边界：只回答「哪些机制值得借鉴、能否直接落地」；不重复 Orca 方案已定的工作包划分。

---

## 0. 一页结论

| 机制 | 是否可移植 | 结论 |
|---|---|---|
| `check:changed` 的**判定逻辑**（路径→检查） | 是，且比 Orca A4 更轻 | **最值得借鉴**，用纯 Node 重写约 150 行 |
| `ci-changes.cjs` 的**单点映射**（本地=CI） | 单包项目可大幅裁剪 | 与上一条合并实现 |
| `test-cached` 的**实现** | 否，绑死 Vite+ 任务缓存 | 不搬实现，搬三个子思想 |
| 「只跑改动文件旁的同名测试」 | 是 | **最值得借鉴**，解决 560 文件全量慢 |
| `15_testing.md` 测试哲学 + 5 条 lint 规则 | 哲学可直接搬，规则需重写 | 挑 2 条先落 |
| 自定义 oxlint 插件（28 条不变量） | 模式可搬 | 中成本，按需 |
| `knip:check` 未使用代码 | 是 | 低成本，直接加 |
| `--report-unused-disable-directives` + `require-suppression-reason` | 是 | **最值得借鉴**的 ratchet 形态 |
| `pr-size` / `test-delta` | 是，价值低 | 团队规模变大再说 |
| `agent-context-budget` 数字 ratchet | 模式可搬 | 可选 |
| metrics A/B + A/A 噪声地板 | 方法论可搬，harness 不可 | 暂不 |
| `scenarios:prove` / `evals` | 否 | 不适用 |

---

## A. T3 Code 现状（带证据）

### A1. 改动范围闸门：`check:changed`

入口 `package.json:32`，实现在 `scripts/check-changed.ts`（634 行）。它不是通用 preflight 框架，而是一个**固定步骤清单**的脚本：

1. **基线**取「与任一 remote main 的最近 merge-base」，按落后提交数选最近的那个（`check-changed.ts:184-211`）。
2. **改动集合** = `git diff --name-only --no-renames <base>` + `git ls-files --others --exclude-standard`，未提交/未跟踪都算（`check-changed.ts:278-281`）。
3. **步骤由改动内容决定**（`check-changed.ts:487-555`）：
   - 所有存在的改动文件 → `fmt --check`（:489-491）
   - 代码文件 → `lint`（:492-494）
   - 代码或 `package.json`/`knip.jsonc` 改动 → `knip:check`（:400-402, :495）
   - 受影响包及依赖者 → `typecheck`（:499-516）
   - **改动文件旁边的同名测试** + 改动测试文件自身（:344-361）
   - `.github/scripts` 下的测试走 `node --test`（:216-224, :531-539）
   - React Compiler 覆盖率按改动文件过滤（:363-394, :541-553）
4. **并发预算**按 `cores/2` 与 `availableMemory/6GiB` 取小（:46-49），每步 900s 超时（:270-273），Vitest 步骤串行避免竞态（:58-59, :527）。
5. **通过缓存**：key = sha256(文件清单 + 每个改动文件字节 + 忽略的生成文件 + node 版本 + base + CI 变量)（:293-337），写 `node_modules/.cache/check-changed.json`（:328）。重跑只打印上次摘要。
6. **失败开放**：无法识别归属的路径进入 `ownersOf → null`，`decide()` 把 `everything = true`（`.github/scripts/ci-changes.cjs:110-125, 133-142`）。

关键取舍在 :344-347 的注释：Vitest 的 import-graph `related` 会把一个叶子 server 文件扩散到 252/406 个测试、耗时 7 分钟，所以**故意不用 `related`**，只抓同目录同 basename 的测试文件，其余交给 CI 全量。

`.github/scripts/ci-changes.cjs` 是本地与 CI 共用的**唯一映射**（:1-2 注释、`check-changed.ts:41` 直接 import `decide`）：

- `INERT`（docs/md/LICENSE）→ 不触发任何 job（:8-13）
- `RUNS_EVERYTHING`（共享测试设施、mobile deps）→ 跑全部（:16-19）
- `EXTRA_OWNERS` 补声明外的跨包读取（:22-32）
- `RUST`、`TEST_ONLY_DEPS`、`BUILD_ONLY_DEPS`（:33-49）
- `decide()` 做**传递依赖闭包**，输出 `typecheck/build/test/test_packages/test_web/test_server/rust/release_smoke/mobile_native`（:127-190）

### A2. 静态检查与类型

| 项 | 证据 | 要点 |
|---|---|---|
| lint | `package.json:35` `vp lint --report-unused-disable-directives` | 让**过期 disable 注释**也报错，是廉价 ratchet |
| typecheck | `package.json:30` `vp run -r --cache --concurrency-limit 4 typecheck` | 每包 `effect-tsgo tsrs --noEmit`（`scripts/package.json` scripts.typecheck），带缓存、并行 |
| knip | `package.json:38` → `scripts/knip-check.ts` | 全仓文件+依赖，指定 workspace 查未使用导出；缓存指纹含文件清单/manifest/tsconfig/lock/已装包（:59-118） |
| fmt | `package.json:52` `vp fmt --check` | 无独立配置，随 Vite+ |
| 自定义 lint | `oxlint-plugin-t3code/index.ts:40-80` | 28 条业务不变量规则（见 A3） |
| 提交前 | `vite.config.ts:188-196` `staged` | 先 fmt 再 lint；代码/manifest 改动触发 `knip:check` |

### A3. 测试体系

- 单测：`vp test run <files>`，Vitest project 化，`retry: 0`、`allowOnly: !CI`、fake timers 白名单（`vite.config.ts:126-160`）。
- `test-cached.ts`（142 行）：
  - 从 git 列出候选测试文件，按 package 分组成 `vp` 任务（`scripts/lib/cached-tests.ts:92-120`）
  - 通过 `T3_CACHED_TESTS` 环境变量注入 `vite.config.ts:115-119` 的 `run.tasks`
  - 跑 `vp run ... test-cache`（`test-cached.ts:80-88`），用 Vite+ 任务缓存
  - `--shard` 用 `createVitest` 从 `vite-plus/test/node` 发现文件（`scripts/lib/sharded-tests.ts:5-19`）
  - `--verify-hits N`：把 N 个缓存命中**关缓存重跑**，防假阳性（`test-cached.ts:92-128`）
  - 写 `GITHUB_STEP_SUMMARY`（:129-141）
- 测试哲学 `docs/internals/15_testing.md`：
  - 只测会坏的（编排/协议/鉴权/持久化/解析/竞态）；不测类型保证、静态文案、mock 镜像（:5-13）
  - bug 修复证明：逻辑/数据/状态/协议 → 先写失败测试；纯视觉 → before/after 截图，不写测试；服务端修复 → 测试 + 运行 transcript（:13）
  - **不用 sleep/轮询**：`drain` worker、await `Deferred`/持久化事件；`it.effect` 用 `TestClock`；不传 per-test timeout、不 retry；不断言 `performance.now()` 差值（:15-25）
  - 上述由 5 条自定义规则强制：`no-test-timeout-or-unreasoned-skip`、`no-frame-waits-in-browser-tests`、`no-wall-clock-in-tests`、`no-real-time-wait-in-tests`、`no-polling-loop-in-tests`（:25）
  - `require-disposable-render` 强制 `await using screen = await render(...)`（:29-44）
  - skip 必须带 `// quarantine: #1234 <why>`（:24）

### A4. Scenarios 与 Evals

- Scenarios：`scripts/scenarios/*.e2e.ts` 驱动真实 app；`scenarios:prove <file> --base main` 要求**在 base 失败、在 head 通过**，退出码 0/1/2/3 区分（`15_testing.md:46-60`；`scripts/prove-scenario.ts:1-16`）。
- Evals：`evals/README.md`，真实模型回归，**CI 不跑**（付费），case 必须先失败后通过、要有 control、多样本多数失败判定。

### A5. 性能度量

- `package.json:33,47` + `scripts/metrics/{core,server,web,mobile}`：
  - `core` 提供交替 A/B 轮次、机器干扰监视、bootstrap 对比、**A/A 噪声地板**、fake GitHub、40 文件种子分支（`16_performance-regressions.md:17-20`）
  - 每个 benchmark 统一 `run / ab A B / compare`，`noise` 产 `floors.json`（:13-15, :116-118）
- 线上护栏：`TransferBudget*` 集成测试做 wire 字节/行数预算（:22-52）；`thread-transfer-report.yml` 用 `workflow_run` 回 PR 评论。
- `agent-context-budget.yml`：PR 抬高 `agentContextBudget.json` 数值即失败，加标签可豁免（:1-56）——**数字 ratchet**。
- `native/resource-monitor` 为 Rust crate，`cargo fmt --check` + `cargo test`（`ci.yml` Rust job）。

### A6. CI

- `.github/workflows/ci.yml:3-7`：`pull_request` + `push main`；PR 并发取消（:12-14）。
- job：`changes`（稀疏 checkout，只取映射所需 manifest）→ `lint` / `build+typecheck` / `test` / `test_web`（分片）/ `test_server`（8 分片）/ `rust` / `mobile_native` / `release_smoke` → 末尾 `Check` 汇总门（:678-710）。
- 缓存：Vite+ 工具链（`setup-ci-deps` action）、pnpm store、Electron、Playwright Chromium、**Vitest 模块缓存**（PR 只 restore、只有 push main 才 save，:508-535）、远程任务缓存。
- `test_server` 用 8 分片 + `test:cached --shard --concurrency 4 --verify-hits 1`（:518-528）。
- `pr-size.yml`：`pull_request_target`，按**有效行数**（排除测试）打 `size:XS..XXL`，并用 `test-delta.cjs` 统计测试用例净增（:1-6, :153-162, :287-340）。

### A7. CloudCLI 对应现状

| 项 | 证据 |
|---|---|
| **无 `pull_request` CI** | `.github/workflows/` 7 个文件：`desktop-*-branch-build.yml` 只 `push`，`desktop-release.yml`/`docker.yml`/`release.yml` 只 `workflow_dispatch`/`release` |
| 服务端测试 | `package.json:57` `tsx ... --test "server/**/*.test.ts"`，222 个测试文件 |
| 客户端测试 | `package.json:58` `vitest run`，`vitest.config.ts:26` 只含 `src/**/*.test.ts(x)`，340 个测试文件 |
| typecheck | `package.json:56` 两个 `tsc --noEmit` |
| lint | `package.json:67` `check-locale-json.mjs && oxlint src/ server/` |
| 提交前 | `.husky/pre-commit` = `npx lint-staged`；`package.json:308-312` 裸 `oxlint` 单文件 |
| lint 基建 | `.oxlintrc.json:11-16` 已用 JS 插件桥（import-x/tailwind/boundaries）；`:153-163` React Compiler 规则停在 warn 并注释「逐条清零后升级为 error」——**已有手工 ratchet 的意图，但没有强制** |
| 架构边界 | `.oxlintrc.json:259-284` `boundaries/dependencies` 为 error |
| 无 formatter | 根目录无 prettier/oxfmt/biome/dprint 配置 |
| 无未使用代码检测 | 无 knip 配置/依赖 |
| 无改动范围闸门 | `scripts/` 只有 `check-locale-json.mjs`，无 diff → 检查脚本 |
| 无行数预算 | `src/modules/chat/hooks/useChatSessionState.ts:2902`、`src/shared/types.ts:2894` |
| E2E 仅 fixture 级 | `tests/` 只有 `theme-tokens`、`transcript-layout` 两套 Playwright |
| 已有 bench 雏形 | `scripts/harness-bench/`（probe/summarize，非 CI 化） |

---

## B. 与 CloudCLI 的差异（按可移植性分层）

### B1. 直接可移植（纯 git + Node，无 vp）

1. **merge-base 基线 + 改动集合**：逻辑在 `check-changed.ts:184-211, 278-281`，只依赖 git。
2. **路径 → 检查的映射**：`ci-changes.cjs:110-190` 的 `ownersOf/decide`，单包项目可裁成 `server/** | src/** | shared/** | tests/** | package.json` 五个桶，不需要传递依赖闭包。
3. **「改动文件旁的测试」选取**：`check-changed.ts:344-357`，只需 `fs.readdirSync(dirname)` + basename 前缀匹配。
4. **通过缓存 key**：`check-changed.ts:293-337`，Node `crypto` 即可。
5. **`pr-size` 有效行数**、**`test-delta` 用例计数**：纯 `git diff --numstat` / `-U0` 解析（`.github/scripts/test-delta.cjs:17-53`）。
6. **`agent-context-budget` 数字 ratchet**：纯 `git show HEAD^1:<json>` + `jq` 比较（`agent-context-budget.yml:32-56`）。
7. **`knip`**：与构建工具无关，npm 下 `npx knip` 可用。
8. **`--report-unused-disable-directives`**：oxlint 原生支持，CloudCLI 已在用 oxlint。

### B2. 部分可移植（思想可搬，实现绑 vp/Effect）

1. **`test-cached`**：
   - 绑定点：`vp run ... test-cache`、`T3_CACHED_TESTS` → `vite.config.ts` 的 `run.tasks`、`createVitest` from `vite-plus/test/node`、每包 `package.json` 的 test 脚本必须以 `vp test run` 开头（`scripts/lib/cached-tests.ts:104-120`）、Vite+ 远程缓存。
   - CloudCLI 是 npm + vitest + `node --test`，**没有任务级缓存**，搬不了。
   - 可搬的子思想：分片、按文件分组、**命中校验**、选择文件跑。
2. **`check:changed` 的 Effect 实现**：`Effect.fn`/`Semaphore`/`Spawner` 可读性高但依赖 `@effect/platform-node`；CloudCLI 用普通 Node 脚本更合适，且步骤少得多。
3. **`oxlint-plugin-t3code` 规则**：写规则的模式可搬（CloudCLI 已桥接 JS 插件），但 28 条规则各自绑定 T3 的领域概念（RPC 权限、Effect 命名空间导入、移动端 uniwind），要按 CloudCLI 的不变量重写。
4. **`typecheck` 用 `effect-tsgo`**：CloudCLI 无 Effect，保持 `tsc --noEmit` 即可。

### B3. 不可移植

- `scenarios:prove`：需要稳定全应用 e2e harness + replay provider；CloudCLI 只有 fixture 级 Playwright。
- `evals/`：CloudCLI 的「模型可见文本」主要在 provider CLI 侧，且付费/高成本。
- `mobile-eas-*`、`release-desktop.yml`、Rust jobs、`pr-vouch`/`issue-vouch`/`pr-limits`：项目形态与社区治理不同。
- `thread-transfer-report`：T3 自有 wire 协议。

---

## C. 可借鉴项（优先级 / 成本 / 风险 / 验收）

> 顺序即建议落地顺序；P0 前三项可在一周内独立完成，互不阻塞。

### C1（P0，成本低）最小 PR CI —— 与 Orca A4 第一步重合

- **做法**：新增 `.github/workflows/ci.yml`，`on: pull_request` + `push: main`；4 个 job：`typecheck`（`npm run typecheck`）、`lint`（`npm run lint`）、`test-server`（`npm test`）、`test-client`（`npm run test:client`）；`concurrency` cancel-in-progress。
- **证据参照**：`ci.yml:3-14`；Orca 方案 §5-A4 已列，此处不重复论证。
- **风险**：首次全量约 560 文件，可能超过 10 分钟；先只对 `pull_request` 跑，`push main` 可后加。
- **验收**：任意 PR 未跑绿不能合；`npm run lint` 与 `test:client` 在 CI 有结果页。

### C2（P0，成本低）单文件改动范围闸门 —— **最值得借鉴**

- **做法**：新增 `scripts/check-changed.mjs`（普通 Node，约 150 行），实现：
  1. 基线：`git merge-base HEAD origin/main`（无 remote 时用 `HEAD~1`）。
  2. 改动集合：`git diff --name-only --no-renames` + `git ls-files --others --exclude-standard`。
  3. 映射（单包，无需依赖图）：
     - `server/**` → `npm test -- <改动旁测试>` + `tsc -p server`
     - `src/**` / `shared/**` → `vitest run <改动旁测试>` + `tsc -p .`
     - 任意代码 → `oxlint --no-error-on-unmatched-pattern <改动文件>`
     - `package.json`/lock → 可选 `knip`
  4. 「改动文件旁的测试」：同目录 + basename 前缀匹配（照 `check-changed.ts:344-357`），**不要**用 vitest `--related`（T3 实测扩散到 252/406 文件、7 分钟，:344-347）。
  5. 通过缓存：diff 的 sha256 → `node_modules/.cache/check-changed.json`，重跑只打印摘要。
- **与 Orca A4 的关系**：Orca 的 changed-checks 是通用 preflight 框架；T3 的「一个共享映射 + 一个脚本 + 固定步骤」**更轻**，且本地与 CI 用同一份映射，避免两边漂移。建议以本条替换 Orca §5-A4 的第二步描述。
- **风险**：映射漏项导致「本地绿、CI 红」；对策：CI 仍跑全量作为兜底（`push main` 全量），本地脚本只做快速反馈。
- **验收**：只改 `server/foo.ts` 时**不跑** 340 个客户端测试；无改动重跑 <2s；改动 `server/foo.ts` 会跑 `server/foo.test.ts`。

### C3（P0，成本低）补 `knip` 未使用代码检测

- **做法**：`npm i -D knip`，加 `knip.jsonc`（entry 指向 `server/index.ts`、`src/main.tsx`、`vitest.setup.ts`），CI 加 `npx knip`；先只查 files+deps，不查未使用导出，避免首日大量存量。
- **证据参照**：`package.json:38`、`scripts/knip-check.ts:20-55`（EXPORT_WORKSPACES 是渐进式启用名单）。
- **风险**：存量未使用导出可能很多；用「只查 files/deps」渐进。
- **验收**：故意留一个未使用的 import/文件，`knip` 退出非 0。

### C4（P1，成本低）测试文件选择 + 分片

- **做法**：
  - CI 的 `test-client`：`npx vitest run --shard=${{matrix.shard}}/4`，`test-server`：`node --test --test-shard=${{matrix.shard}}/4 <file list>`（Node ≥22 支持，CloudCLI `engines: >=26`）。
  - 本地沿用 C2 的文件选择。
- **证据参照**：`ci.yml:382-389`（test_web 分片）、`:446-455`（test_server 8 分片）、`test-cached.ts:41-49`（从 git 选候选文件）。
- **风险**：`node --test` 的分片发现方式与 glob 参数需实测；先做客户端分片（340 文件）收益更直接。
- **验收**：CI 墙钟时间下降 ≥40%；分片间用例数大致均衡。

### C5（P1，成本低）把「测试不得睡眠/轮询」变成 lint

- **做法**：CloudCLI 已是 oxlint + JS 插件桥（`.oxlintrc.json:11-16`），新增 1–2 条本地规则：
  - 禁止 `*.test.*` 中的 `setTimeout(...)` 等待、`while`/`for` + `await sleep` 轮询（参照 `oxlint-plugin-t3code/rules/no-polling-loop-in-tests.ts`、`no-real-time-wait-in-tests.ts`）。
  - 禁止测试文件传 timeout 或 `retry`（参照 `no-test-timeout-or-unreasoned-skip.ts`）。
- **风险**：存量测试可能已有 sleep；先设 warn，存量清零后升 error（复用 CloudCLI 已有的逐条升级做法，`.oxlintrc.json:153-157`）。
- **验收**：种一个 `await new Promise(r => setTimeout(r, 100))` 用例，lint 报错。

### C6（P1，成本低）`--report-unused-disable-directives` + 抑制必须带理由 —— **最值得借鉴的 ratchet 形态**

- **做法**：
  1. `lint` 脚本改 `oxlint --report-unused-disable-directives src/ server/`。
  2. 新增一条轻量规则：`oxlint-disable*` 后必须跟 `-- <reason>`（参照 `oxlint-plugin-t3code/rules/require-suppression-reason.ts`）。
- **为什么优于行数预算**：CloudCLI 真正的问题是「大文件 + 越积越多的豁免」。行数阈值会逼出「拆文件」的表面动作；而「每个 disable 有理由、过期 disable 报错」直接压住豁免债务，且零存量冲击（只对新写的注释生效）。
- **与 Orca 附录 ratchet 的关系**：Orca 是 39 个业务 ratchet（每个绑定历史 bug）；T3 这条是**元 ratchet**——让所有后续 ratchet 与豁免都可审计。建议在 Orca 附录里把它列为 ratchet 的**前置**，而不是第 40 个。
- **验收**：删掉一处仍被引用的 disable，lint 报 unused；写一个无理由 disable，lint 报错。

### C7（P2，成本中）数字 ratchet（可选）

- **做法**：照 `agent-context-budget.yml` 做一个通用 `budgets.json`（如单文件行数上限、`shared/types.ts` 行数），PR 抬高即失败，加 `budget-increase` 标签豁免。
- **证据参照**：`agent-context-budget.yml:19-56`。
- **建议**：只对 1–2 个文件设预算，不要一次给全仓设。理由：Orca 方案 §6 已明确「不要一次搬 39 个 ratchet」。
- **验收**：PR 把 `useChatSessionState.ts` 改到 2903 行时 CI 失败并给出超出行数。

### C8（P2，成本中高）性能度量 harness（暂缓）

- **可先做的**：只把 A/B 交替与 A/A 噪声地板写成一份方法论文档，避免以后用「单次跑」的假回归。
- **不建议现在做**：`report:server/client` 那套 harness 依赖 fake Anthropic、replay thread、Playwright 驱动，CloudCLI 的会话路径不同，重写成本高。
- **替代**：`scripts/harness-bench` 已有雏形，可先加一个 `npm run bench:compare` 做单机 A/B，不做 CI 门禁。

---

## D. 不适用项及理由

| 项 | 理由 |
|---|---|
| `test-cached.ts` 原样移植 | 依赖 Vite+ 任务缓存、`vite-plus/test/node`、每包 `vp test run` 约定；CloudCLI 无任务缓存层 |
| `scenarios:prove` | 需要可复现的全应用 e2e 与 replay provider；CloudCLI 只有 fixture 级 Playwright，先有真实 e2e 再谈「证明」 |
| `evals/` | 付费模型回归；CloudCLI 的模型可见文本主要来自 provider CLI，自有的 prompt 面小 |
| `pr-size` / `test-delta` | 对单人/小团队是噪声；等 PR 量上来再开 |
| `pr-limits` / `pr-vouch` / `issue-vouch` | 开源社区治理，与 CloudCLI 形态不符 |
| `mobile-eas-*` / `release-desktop.yml` / Rust jobs | CloudCLI 的构建发布链不同，已有自己的 desktop workflow |
| `graphql generate --check` | CloudCLI 无 GraphQL codegen |
| `i18n:check` | CloudCLI 已有 `scripts/check-locale-json.mjs`，等价能力已在 |
| 稀疏 checkout / Blacksmith runner | 与仓库规模、CI 供应商绑定，非机制 |

---

## E. 直接回答调研问题

### E1. 560+ 测试文件全量跑太慢，`check:changed` / `test-cached` 能直接移植吗？

- **`check:changed` 的判定逻辑：能，而且应该移植。** 它本质是「git diff → 路径桶 → 检查清单 → 通过缓存」，与 monorepo 工具链无关（`check-changed.ts:184-211, 278-281, 344-357, 487-555`）。CloudCLI 单包，映射可从「传递依赖闭包」裁成 5 个路径前缀，脚本约 150 行。
- **`test-cached` 的实现：不能。** 它把「哪些测试文件 → 哪些 `vp` 任务」写进 `vite.config.ts` 的 `run.tasks`（`vite.config.ts:115-119`），并用 `vp run test-cache` 的任务缓存去重（`test-cached.ts:80-88`）；shard 发现还 import 了 `vite-plus/test/node`（`sharded-tests.ts:3`）。CloudCLI 换 npm/vitest 后这一层不存在。
- **能落地的是三个子思想**：
  1. **只跑改动旁的同名测试**（最大收益，零依赖）。
  2. **分片**（vitest `--shard`、`node --test --test-shard`）。
  3. **命中校验**（若将来引入任何结果缓存，抽 1 个命中关缓存重跑，照 `test-cached.ts:92-128`）。
- **不要照搬 `--related`**：T3 明确因为扩散过大而放弃（`check-changed.ts:344-347`），CloudCLI 若用 vitest `--changed` 会遇到同样问题。

### E2. 哪些机制受 monorepo 工具链（vp）绑定？

- **绑 vp**：`vp lint`、`vp fmt`、`vp test run`、`vp run -r`、任务缓存/远程缓存、`vite-plus/test/node`、`vp install --lockfile-only`（unused patch 检查，`check-changed.ts:439-474`）。
- **不绑 vp**：merge-base 与 diff、同目录测试选取、通过缓存 key、路径→包映射、`pr-size` 行数、`test-delta` 计数、`agent-context-budget` 比较。
- **半绑**：`effect-tsgo`（Effect 专用，CloudCLI 不需要）；`oxlint`、`knip` 在 npm 下均可用。

### E3. 与 Orca 方案 A4 / 附录 ratchet 的重叠与更优实现

- **A4 第一步（最小 PR CI）**：完全重叠，T3 的 `ci.yml` 可作为 job 划分与缓存策略的参考（`ci.yml:66-280, 284-380, 440-535`）。
- **A4 第二步（改动范围闸门）**：T3 的实现**更轻更直接**——Orca 是通用 preflight 框架，T3 是「共享映射 + 固定步骤 + 通过缓存」的单脚本（`check-changed.ts` + `ci-changes.cjs`）。建议 CloudCLI 采用 T3 形态，并把「本地与 CI 共用一份映射」写进验收（`check-changed.ts:41` 与 `ci.yml:54` 同源）。
- **附录 ratchet**：T3 提供了三种比「39 个业务 ratchet」更先落地的元机制：
  1. `--report-unused-disable-directives`（`package.json:35`）——过期豁免自动报错；
  2. `require-suppression-reason`（`oxlint-plugin-t3code/index.ts:38`）——豁免必须写理由；
  3. `agent-context-budget.yml`——数值型 ratchet 的最小模板。
  建议先做 1+2，再做 3，最后才考虑业务 ratchet。

---

## F. 建议的最小落地组合（不一次搬全）

```text title=T3-CloudCLI 最小落地顺序
第 1 周（全部低风险）
  1. .github/workflows/ci.yml：pull_request → typecheck / lint / test-server / test-client
  2. scripts/check-changed.mjs：git diff → 5 个路径桶 → 改动旁测试 + 通过缓存
  3. lint 加 --report-unused-disable-directives

第 2–3 周（低风险）
  4. knip（先只查 files/deps）
  5. CI 分片（先客户端 4 片）
  6. oxlint 本地规则 2 条：测试禁 sleep/轮询、禁 per-test timeout/retry

按需（有明确收益再做）
  7. 数字 ratchet（只给 1–2 个文件）
  8. bench:compare（单机 A/B，不进 CI 门禁）
```

**不做**：`test-cached` 原样移植、`scenarios:prove`、`evals`、`pr-size`、社区治理 workflows。

---

## 附录：关键文件索引

T3 Code：

- `scripts/check-changed.ts`（闸门实现，:184-211 基线、:278-281 改动集、:344-357 测试选取、:487-555 步骤、:293-337 缓存）
- `scripts/check-changed-command.ts`（vp 命令入口，Windows 处理）
- `.github/scripts/ci-changes.cjs`（本地/CI 共用映射，:110-190）
- `.github/actions/ci-changes/action.yml`（失败开放）
- `scripts/test-cached.ts`、`scripts/lib/cached-tests.ts`、`scripts/lib/sharded-tests.ts`
- `vite.config.ts:100-160`（任务缓存与 test 配置）
- `docs/internals/15_testing.md`、`docs/internals/16_performance-regressions.md`、`docs/internals/17_scripts.md`
- `oxlint-plugin-t3code/index.ts:40-80`（28 条规则）
- `scripts/knip-check.ts`
- `.github/workflows/ci.yml`、`agent-context-budget.yml`、`pr-size.yml`、`thread-transfer-report.yml`
- `.github/scripts/test-delta.cjs`
- `evals/README.md`
- `scripts/prove-scenario.ts`

CloudCLI：

- `package.json:56-67`（typecheck/test/lint）、`:308-312`（lint-staged）
- `.oxlintrc.json:11-18`（JS 插件桥）、`:145-164`（React Compiler 逐条升级意图）、`:259-284`（架构边界）
- `vitest.config.ts:16-40`
- `.husky/pre-commit`
- `.github/workflows/*.yml`（无 pull_request）
- `scripts/check-locale-json.mjs`
- `src/modules/chat/hooks/useChatSessionState.ts`（2902 行）、`src/shared/types.ts`（2894 行）
