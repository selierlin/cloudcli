# 调研证据 06：前端架构与工程护栏

> 来源：Orca 只读调研（2026-12-05）。路径前缀 `orca/` = `/Users/selier/Projects/open_projects/orca`，`cloudcli/` = `/Users/selier/Projects/open_projects/cloudcli`。

## Orca 的实现

**前端架构（产品/架构）**

- `orca/src/renderer/src/store/index.ts`：单一 zustand store，29 个 slice（`store/slices/`）用 `StateCreator` 组合；983 个 store 文件、3 万+ 行，是「重」的根源。
- `orca/src/renderer/src/store/store-observer-installers.ts`：观察者在 store 创建时一次性安装，显式规定「不得包装 `set`」，把副作用与状态写入解耦。
- `orca/src/renderer/src/store/retained-views/app-state-view.ts`：`useSyncExternalStore` + Context 提供「保留视图快照」，让 popout/多窗口复用同一 store 而命令归属不变。
- `orca/src/renderer/src/store/keyed-subscriptions/use-keyed-store-hooks.ts`：按 key（tabId）订阅，`subscribeKey` 只唤醒关心该 key 的组件，避免整表订阅。
- `orca/src/renderer/src/lazy-modal-mount-state.ts`：模态首次打开后留在 DOM（`resolveMountedLazyModalIds` 只增不减），换取二次打开零延迟，是小而清晰的取舍点。
- `orca/src/renderer/src/attention/unread/*`：未读/自动已读/通知投递，属**产品功能**，不是护栏。

**工程护栏（真正值得看的部分）**

- `orca/config/scripts/preflight/changed-checks/check-changed.mjs`：`pnpm check:changed` 按改动路径选检查、并行跑、带 pass 缓存、只打印失败，且只跑「导入了改动文件的测试」；这是 agent 友好的单入口闸门。
- `orca/config/scripts/static-analysis/ratchet-runner/run-ratchets.mjs` + `orca/config/*-baseline.txt`（38 个基线）：39 个 ratchet 脚本，「基线只许缩小」，新增违规即红。
- `orca/config/scripts/static-analysis/ratchets/source-budget/check-max-lines-ratchet.mjs`：tsx 400 / ts 300 行预算，只冻结「已有的 disable 豁免」。
- `orca/config/oxlint-plugins/app-store-performance.mjs` + `orca/config/oxlint-js-plugins.json`：`require-selector`、`no-identity-selector`、`no-fresh-selector-result`、`no-whole-hot-map-selector`，把渲染性能写成 lint 规则。
- `orca/config/oxlint-performance-audit.json`：`react-perf/jsx-no-new-*-as-prop`、`no-await-in-loop`、`oxc/no-barrel-file` 等，`pnpm audit:perf` 输出 JSON。
- `orca/config/vitest.performance.config.ts` + 259 个 `*.performance.test.*`：只允许 perf 测试「数操作次数/保留量」，不做墙钟预算。
- `orca/config/sgconfig.yml` + `orca/config/ast-grep/rules/`：结构性规则（禁 `taskkill`、禁 eager qrcode import、native-chat 字号/焦点环、flaky-test 模式）。
- `orca/config/oxlint-design-system.json`：`@shadcn/lint` 的 `no-restyle`/`no-raw-colors`/`require-static-classes` 落成 lint，配合 `orca/docs/STYLEGUIDE.md` 的 token 口径。
- `orca/docs/agents-md-refs/component-fixtures.md` + `defineFixture`：不启 Electron，1 秒截图单个组件，`pnpm fixtures:shot`。
- `orca/tests/e2e/golden-journeys/*.spec.ts`（11 条）+ `tests/e2e/AGENTS.md`：真实 Electron，`window.__store` 只做布置，断言走 DOM。
- `orca/.github/workflows/pr.yml`（code_paths / static analysis / code quality / unit selection 多 job）、`main-push-lint.yml`（每次推 main 都 lint 该次改动）、`performance-contracts.yml`（三平台矩阵）。
- `orca/AGENTS.md` + `docs/agents-md-refs/test-antipatterns.md`：明确「测试是例外，UI 行为不写单测、关键流程进 golden」，以及文件名禁 `helpers/utils/common`、先复用再新增。

## CloudCLI 的现状

**已做得不错（避免无效建议）**

- 模块化与边界已落地：26 个 `src/modules/*`，每个有 `index.ts`；`.oxlintrc.json` 用 `eslint-plugin-boundaries` 强制「跨模块只能走 barrel」、「只准 `import type` 引 shared 类型」、禁相对路径——和 Orca 思路一致。
- 规则文档化：`.agents/skills/frontend-module-standards/SKILL.md`（type 不用 interface、类型/工具/常量按使用位置收口、状态必须写注释）与 backend 版，`AGENTS.md` 按 `server/`、`src/` 分流加载。
- 状态设计已对：`src/modules/chat/hooks/useSessionStore.ts` 用 `useRef(new Map)` + `notify(sessionId)` 递增 tick，只唤醒活动会话——与 Orca `app-state-view` 的核心思想相同，不必再上 zustand。
- 长会话文档极好：`docs/architecture/README.md` + 01–06 六篇，含一页流程图、invariants、症状索引，是 Orca 都没有的强项。
- 已有 fixture 级 E2E：`tests/theme-tokens/*.spec.ts`（token-contract、contrast、first-paint）、`tests/transcript-layout/*.spec.ts`，Playwright + vite fixture，已覆盖设计 token 与转写布局。
- 测试体量：`src/**/*.test.*` 340 个、`server/**/*.test.*` 222 个；`husky` + `lint-staged`(oxlint) + `commitlint` 已接。

**缺口（有证据）**

- **没有 PR CI**：`.github/workflows/` 7 个文件全部是 `workflow_dispatch`/`push: electron-app`/`release`，`grep pull_request` 为空；`typecheck` 只在桌面打包流程里跑，`test`/`lint` 从不进 CI。
- **无改动选择闸门**：只有 `lint-staged` 的裸 `oxlint`，没有 changed→checks 映射，也没有 pass 缓存。
- **无行数预算**：`src/modules/chat/hooks/useChatSessionState.ts` 2902 行、`useChatComposerState.ts` 2112 行、`src/shared/types.ts` 2894 行、`server/shared/utils.ts` 2020 行，均无 ratchet。
- **无渲染/性能护栏**：无 selector 类 lint、无 `*.performance.test.*`、无 react-perf 规则。
- **无 ast-grep / 无设计系统 lint**：`.oxlintrc.json` 只有 tailwind 的 `classnames-order` 等 warn，没有禁止硬编码颜色/重写 primitives 的规则（token 只靠 `tests/theme-tokens` 兜底）。
- **无 golden journey**：没有真实服务器/CLI 全链路 E2E，只有 fixture 级。
- **无测试反模式文档**：AGENTS 未规定「哪些不写单测」，agent 容易为 UI 行为灌测试。
- 小项：`devDependencies` 残留 `eslint`/`eslint-plugin-*`，仓库无 `eslint.config.*`（未使用）。

## 可借鉴清单

| 功能点/实践 | Orca 做法 | CloudCLI 价值 | 落地成本 | 优先级 |
|---|---|---|---|---|
| PR CI 基础闸门 | `pr.yml` 多 job，改动分类再选区跑 | 目前零 PR CI，agent 改坏只能靠人工发现 | 低 | P0 |
| 改动范围闸门 | `check-changed.mjs` 路径→检查+pass 缓存+只跑受影响测试 | 直接解决「每次全量太慢→干脆不跑」 | 中 | P0 |
| max-lines ratchet | 基线只缩，tsx 400/ts 300 | 2902 行 hook 已出现，先冻结基线再拆 | 低 | P0 |
| 测试反模式口径 | `test-antipatterns.md` + 「测试是例外」 | 防止 agent 灌冗余 UI 单测 | 低 | P1 |
| 设计系统 lint | `@shadcn/lint` no-raw-colors/no-restyle | 已有 token 契约测试，缺静态拦截 | 低 | P1 |
| selector/渲染 lint | `app-store-performance` 自定义 oxlint 插件 | 保护现有 Map+notify 设计不被写成整表订阅 | 中 | P1 |
| golden E2E 关键流程 | 真实进程 + `window.__store` 布置 + DOM 断言 | 补 2–3 条核心流（发消息→流式→工具卡→刷新恢复） | 中 | P1 |
| 组件 fixture 截图 | `defineFixture` + `fixtures:shot` | 已有 theme-tokens 同类基建，扩展即可 | 低 | P2 |
| perf 契约 | `*.performance.test.*` 数操作数 | 流式/合并/分页已有明确不变量可测 | 中 | P2 |
| ast-grep 结构规则 | `sgconfig.yml` 按规则文件 | 可针对 IME Enter、滚动条、flaky 模式 | 中 | P2 |
| React Compiler | 构建+vitest 都挂 | React 18 现状，收益不确定 | 高 | P2（暂不） |
| 29 个 store slice 重构 | zustand slice 组合 | 现有 Context+hook 在 926 文件规模下够用 | 高 | 不建议 |

## 落地前提与风险（别把 4 万文件的重量级工程套到小项目上）

1. **顺序不可跳**：Orca 的 ratchet 是建立在「已有 PR CI + 全量测试能跑」之上的。CloudCLI 连 `pull_request` 触发都没有，先做 CI + typecheck + 双端测试，再谈基线冻结，否则 ratchet 只是本地玩具。
2. **39 个 ratchet / 38 个基线是多年债务产物**，每个都绑定了具体历史 bug（如 `id-only-store-write` 对应本地/SSH 双胞胎）、有豁免白名单。CloudCLI 抄结构可以，抄数量不行——先 2–3 个（max-lines、selector、token），每个配套「为什么」。
3. **`check:changed` 依赖精确的路径→检查映射与 pass 缓存**，约 465 行 + 多个辅助模块。CloudCLI 可先用 `git diff --name-only` + 简单 glob 规则实现 100 行版本。
4. **golden E2E 需要可控的进程夹具**（Orca 有专门 Electron fixtures、隔离 profile、隐藏渲染器 CDP）。CloudCLI 的 MCP 浏览器已验证「token 注入 + `getBoundingClientRect` 断言」路径，但服务器/CLI 子进程隔离尚未成型，成本高于表面。
5. **不要引入 zustand 重写**：`useSessionStore` 的 ref+notify 已实现 Orca 想要的「非 React state 持有大数组」，重写会丢掉 `04-message-store` 文档里的既有不变量。
6. **CI 跑全量测试的成本要算**：CloudCLI 562 个测试文件，先分 client/server 两 job + 缓存 node_modules，再逐步加「只跑受影响测试」。

## 一句话结论

Orca 的前端架构 CloudCLI 已经学到了核心（Map+notify、模块边界、文档化），真正该搬的是**工程护栏的「入口 + 只缩基线」机制**：先把 PR CI 和改动范围闸门补齐，再用 2–3 个 ratchet（行数、selector、设计 token）冻结现状，其余重量级实践（29 slice、39 ratchet、React Compiler、golden 全家桶）按需再上，别一次搬完。
