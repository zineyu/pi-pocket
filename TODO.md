# TODO

## Pre-existing Test Failures

- Fix `test/watch-tree.test.ts` timing out on the removal event on Node 22/Linux (pre-existing failure).
- Fix `test/limit-gate.test.ts` "unknown-reset OpenAI subscription limits..." failing on Node 22 with model errors instead of stops (pre-existing failure).

---

## Architecture Refactoring Prompts (Sharpened)

> 使用说明：每条 prompt 均按 `/pstack:sharpen` 标准编写，互相独立、可直接投喂执行。每条均强制要求：从原始代码/数据/测试出发重新核实而非轻信摘要；对可实验裁决的工程方案先做小原型并凭观测数据推荐；把不可实验裁决的产品/兼容偏好留给人拍板；以可机检的外部验收标准收口。
> 通用硬约束（来自 `AGENTS.md`）：不得重命名 `src/server/docs.ts` 中已持久化文档的 `kind` 或更改其 `scope`/`history`/`fork`；不得在生产数据上测试（使用 `node test/serve.ts` 独立数据目录）；改动 `web/**` 后用 `node --check web/<file>.js` 检查；最终必须通过 `npm run build && npm run check && npm run lint && npm test`（或明确的增量验证范围）。

> 执行顺序：`A1 → B2 → B1 → B3 → A3 → C1 → C2 → R1 → R2 → C3 → A2 → C4`（按依赖关系与“先减虚假复杂、再划边界、后收口管道与边缘”排序）。

---

### Phase 1：先清退幽灵复杂度

#### 1. [A1 · 抽象尺度] 拆除单人化后的「多人权限 / 归属 / 分账」幽灵抽象层

```text
目标：系统清理单人化之后残留在服务端与前端的多人权限、分享策略、僵尸分账与多账号切换代码，让权限和状态模型回归单人（single-owner）的真实复杂度。

1. 从最原始材料出发：
   - 用 `git show 538c2c60 15d92ae7 ca871f8c` 还原单人化收拢的完整历史上下文，确认哪些代码是刻意保留的兼容壳，哪些是漏删的死逻辑。
   - 全量检索并分类每一个出现点：
     - `canSee`、`requireSee`、`steeringUser`、`canSteer`、`ownerOnly`、`roleOf`、`userById`、`requestedBy`、`createdBy`
     - `src/server/workspace/file-policy.ts` 与 `workspace.ts` 中的 `#requestPolicy` / `onlyHere`
     - `src/server/models/spend.ts` 中的 `SpendDoc`（`pocket.spend`）与 `#owed`/`#count`/`payer`
     - `src/server/kernel/config.ts` 中的 `StoredInvite` / `addInvite` / `removeInvite` 与 `http/sign-in.ts`
     - `src/server/conversation/attribution.ts` 与 `AuthorsDoc`
     - `web/core/store.js`、`web/core/person-storage.js`、`web/core/auth-flow.js` 中的多账号切换逻辑（`PERSON_KEY`、`pocket.account`、`accountChanged`）及 `src/launcher/options.ts` 过期文案
   - 核查哪些测试（如 `test/server/queued-access.test.ts`、`test/server/deferred-requester.test.ts`、`test/server/spend.test.ts`、`test/server/readable-file.test.ts`、`test/web/person-storage.test.ts`、`test/web/account-cover-ui.test.ts`）测试的是真正仍有效的「已删除会话/隔离工作区/防未认证访问」不变量，哪些测试的只是已不存在的多人权限分支。

2. 方法与工具：
   - 逐项区分三类逻辑：(1) **真正的安全不变量**（已删除会话不可访问、sandbox/isolated 工作区边界、上传文件签发校验 `uploadGrant`、CSRF 与登出清理）；(2) **纯多人空转死代码**（恒为 `undefined` 的 `#requestPolicy`、只写不读的 `SpendDoc` 循环、死 `StoredInvite`）；(3) **公开 API 兼容外壳**（`types/pocket.d.ts` 上的 `Role`、`Person`、`roleOf`、`requesterOf`）。
   - 用 SQLite 事务计数探针在 `node test/serve.ts` 或集成测试中观测去掉 `SpendDoc` 250ms 写入前后的单轮对话 commit 次数变化。

3. 先做原型/实验以裁决工程方案，并基于观测结果推荐：
   - 针对 `canSee`/`steeringUser` 的语义收敛做原型：把「会话是否存活（未移除）」与「是否已认证 owner」清晰分开（如 `isActiveSession(id)`），对比保留空壳 `canSee(_user, id)` vs 显式替换调用点的改动量、可读性与错误文案准确度（消除 `"This session is not shared with you."` 等误导提示）。
   - 实测停止写入 `SpendDoc`（仅保留只读兼容定义）对 `test/server/spend.test.ts`、启动恢复耗时和 SQLite 写放大（commits/turn）的实际影响，并给出推荐。

4. 留给我拍板的产品/兼容性决策：
   - Pi Pocket 未来 12 个月内是否明确不再恢复多人协作/访客分享？如果确认单人长期不变，是否允许简化 `attribution.ts` / `AuthorsDoc` 仅保留必要记录？
   - 公开扩展 API（`types/pocket.d.ts`）里的 `Person.role: "owner"`、`host.roleOf`、`host.requesterOf`、`web.command({ scope: "conversation" | "global" })` 是否保留为只读兼容字段不破坏现有 drop-in？
   - `web/core/person-storage.js` 在单人模式下是否仍需区分「token 轮换/换部署实例时的本地缓存隔离」（若需要，应改按 `server/profile` 标识而非多账号切换模型）。

5. 外部客观验收标准：
   - `workspace/file-policy.ts` 死策略代码与 `config.ts` 死邀请代码清零；`SpendDoc` 在正常对话与重启恢复期间写入事务数降为 **0**（实测可验证）。
   - 服务端与前端不再出现误导性的多人分享错误文案（如 `"not shared with you"`、`"multiplayer"`）。
   - 所有安全边界测试（`isolated-workspaces.test.ts`、`upload-receipts.test.ts`、`signins.test.ts`、`session-cache-signout-ui.test.ts`）与 `npm run check && npm run lint && npm test` 全绿。
```

---

### Phase 2：重划目录与扩展边界

#### 2. [B2 · 边界划分] 消除后端 `kernel/` 顶底折叠与前端 `web/` 目录完全图互环，建立共享层终结服务端倒引 `web/`

```text
目标：消除 `src/server/kernel/` 与业务域的目录级双向环、打破 `web/` 7 个目录的完全图互环，并消除 `src/server/` 反向导入 `web/` 的跨边界穿透。

1. 从最原始材料出发：
   - 直接对 `src/server/**/*.ts` 和 `web/**/*.js` 运行静态导入分析脚本，生成**当前 HEAD** 的精确文件级 SCC 与目录级有向边矩阵（区分 value import 与 `import type`）。
   - 逐一核实：(a) `src/server/kernel/app/*` 与 `kernel/owner-settings.ts` 的全部入边和出边；(b) `web/core/*` 指向 6 个业务目录的每一条静态导入及其原因（重点核查 `status-line.js`、`store.js`、`store-state.js`、`markdown.js`、`embedder.js`）；(c) `src/server/` 中所有 `../../../web/...` 导入及其对应手写 `.d.ts` 文件；(d) `scripts/build.mjs`、`src/server/http/assets.ts`、`tsconfig.json`、`scripts/test.mjs` 对目录路径和浏览器 ESM 静态服务的依赖。

2. 方法与工具：
   - 用 Node ESM 导入解析脚本计算目录级 SCC 与层级拓扑序，作为重构前后的基线与守卫。
   - 核对 `scripts/build.mjs`（esbuild 对 `web/app.js` 的打包）、`src/server/http/assets.ts`（静态文件映射）以及 `web/index.html` 的 importmap，确保抽出的共享模块既能被 Node TS 直接导入又能被浏览器原样加载。
   - 每次修改 `web/**` 后执行 `node --check` 与 `npm run build`。

3. 先做原型/实验以裁决工程方案，并基于观测结果推荐：
   - 针对「前后端共享代码（`surfaces-expr`、`text-hash`、`viewport-sizes`、`theme-surface` 及 `BUILT_IN_COMMANDS` 等）」做原型对比：(A) 建立 `src/shared/` 并在 `http/assets.ts` 暴露 `/shared/*` 给浏览器 + importmap 映射；vs (B) 构建期由 `scripts/build.mjs` 同步或单向生成。实测零构建开发热重载（`web/**` 即改即生效）和 `tsc --noEmit` 表现后推荐最优方案。
   - 针对前端目录分层（如拆出纯叶子 `web/lib/` 或 `web/core/` + 独立 `web/ext-host/`，并将 `status-line.js`、`model-confirm.js`、`paths.js` 归位）先在草稿分支试算迁移后的目录 DAG，给出最小改动步进方案。

4. 留给我拍板的偏好/命名决策：
   - 顶层装配层命名偏好（如 `src/server/app/` vs `src/server/runtime/`）以及前后端共享目录位置（`src/shared/` vs `web/shared/`）的最终定名。
   - 是否允许前端业务目录之间保留单向层次（如 `sheets -> panels -> sessions -> transcript -> core`），还是采用严格 feature-slice（同级目录禁止互引、仅经 `core/shared` 通信）。

5. 外部客观验收标准：
   - 自动化目录依赖守卫脚本/测试通过：`src/server/kernel`（仅留底层原语）出边不指向任何上层业务域；`src/server/` 对 `web/` 的直接相对导入数降为 0；`web/core/` 指向业务目录的导入数降为 0；`web/` 目录级互环对数从 21 降至明确声明的 DAG（0 环）。
   - `npm run build && npm run check && npm run lint` 全绿，`node scripts/test.mjs changed` 与 `test/web/*.test.ts`、`test/launcher/npm-package.test.ts` 全绿。
```

#### 3. [B1 · 边界划分] 拆分「核心内置能力」与「drop-in 扩展 SDK」边界，收敛双向穿透

```text
目标：重构 Pi Pocket 的内置扩展与 drop-in 扩展边界，消除核心与内置模块之间的双向穿透，让 `PocketHost` / `ExtensionWeb` / `types/pocket.d.ts` 与其真实承载的扩展复杂度对齐。

1. 从最原始材料出发（不要依赖二手审计结论）：
   - 直接解析 `src/server/extension-host/{host.ts,host-factory.ts,web.ts,reload.ts}`、`types/pocket.d.ts`、`src/server/kernel/owner-settings.ts`、`src/server/extensions/*.ts`（含子目录）与 `docs/examples/*` 的真实 AST/导入图。
   - 用脚本统计：(a) 每个内置模块对非 `extension-host` 内部模块的运行期值导入；(b) `PocketHost` 每个成员在内置扩展、drop-in 示例与测试（`test/extensions/*.test.ts`、`test/types-file.ts`）中的实际调用点；(c) 核心服务端与 `web/` 中硬编码扩展文件名、扩展 ID（`pocket-*`）与 `/api/x/<module>` 路由的每一处位置；(d) 核实 `src/server/extensions/stall-classifier.ts` 是否真的被 `ExtensionLoader` 误加载报错。
   - 查看 `git log` 确认 `pocketApi`（1/2）稳定承诺与 `@experimental` 标记的演进意图。

2. 方法与工具：
   - 编写一次性 Node/TS AST 或正则静态分析脚本导出「内置模块 × 依赖方式」矩阵与「扩展关闭后各路由/UI 行为」对照表。
   - 使用 `tsc --noEmit -p .`、`node test/types-file.ts`、`node scripts/test.mjs ci -- test/extensions/` 验证扩展契约与热重载语义。
   - 核查将 `web.provide`/`use`/`settings`（模块热重载作用域能力）与纯 Web 路由/前端能力在内部实现和接口上解耦的可行性。

3. 先做原型/实验以裁决工程方案，并基于观测结果推荐：
   - 针对「核心内置特性的挂载机制」做最小原型对比（例如：(A) 内置核心模块改用内部 `CoreFeature` 注册钩子直接接管工具/生命周期，不再伪装成 drop-in；vs (B) 保留统一 loader，但拆分内部 `InternalHost` 适配器并让模块通过 `onEnable/onDisable` 自管理生命周期、消灭 `owner-settings.ts` 里的文件名 switchboard）。
   - 用实际改动面、热重载延迟（`reload.ts`）、以及 `PocketHost` 成员缩减数与 `owner-settings.ts` 硬编码清零数来量化对比并给出推荐。

4. 留给我拍板的产品/兼容性决策（不要擅自决定）：
   - 对 `types/pocket.d.ts` 中当前零调用的公开成员（`Host`/`ExtensionWeb`/`Pocket`）是保持稳定兼容、标记 `@deprecated`，还是推进 `POCKET_API` 主版本移除？
   - 关闭 `artifacts`、`surfaces`、`memory`、`background` 等内置开关时，产品预期是「仅移除 LLM 工具，保留已有历史内容与 UI 查看/交互」，还是「连同 HTTP 路由与前端入口彻底关闭」？
   - `gondolin`、`antigravity`、`hush`、`pippen-voice` 是定位为一等核心集成，还是严格按 drop-in 契约移除核心硬编码？

5. 外部客观验收标准：
   - 新增可运行的边界守卫测试（或检查脚本）：`owner-settings.ts` 不再硬编码单个内置扩展文件名触发核心服务副作用；`src/server/extensions/` 下不存在会被 loader 误报的辅助文件；新增/修改后的内部与公开边界矩阵可机检复现。
   - `npm run check`（含 `node test/types-file.ts`）、`npm run lint`、`test/extensions/*.test.ts` 与 `test/server/app.test.ts` 全绿；在 `node test/serve.ts` 独立数据目录实测开关各内置扩展与热重载无报错、无残留资源。
```

#### 4. [B3 · 边界划分] 归位名实不符的领域目录并去中心化 `src/server/docs.ts` 单模块私有文档

```text
目标：清理 `models/`、`assistant/`、`artifacts/` 的异质混装，并将 `src/server/docs.ts` 瘦身为真正跨领域共享的持久化文档定义表，消除无意义的域间反向依赖。

1. 从最原始材料出发：
   - 扫描 `src/server/docs.ts` 中全部 41 个 `defineDoc`/`defineDocFamily` 的引用者分布（哪些只被 1 个模块读写，哪些是跨领域共享，哪些零写入方），并核查 Pi Durable 的文档注册机制（对比已就近定义的 `AskRequester`、`Stalls`、`Tags` 以及 `test/server/docs.test.ts`）。
   - 核实 `src/server/models/` 下全部 22 个文件的入边/出边，区分「模型运行时与 Provider 适配」「限流与配额」「安全护栏 `lancet.ts`」「Agent 提示/技能/图片」「消费账本 `spend.ts`」。
   - 核实 `src/server/assistant/transcript-recall*.ts` 与 `src/server/conversation/*`、`src/server/artifacts/upload-*.ts` 与 `src/server/conversation/*` 的双向依赖链路。

2. 方法与工具：
   - 严守 `AGENTS.md` 硬约束：**绝对不可更改任何现有文档的 `kind` 字符串、`version`、`scope`、`history` 或 `fork` 配置**；仅做定义位置迁移与 re-export 兼容检查。
   - 用静态引用图验证：迁出单模块私有 Doc（如 `CodemodeStoreDoc`、`BrowserDoc`、`BackgroundCallDoc`、`CommandRequestsDoc`、`ShellRequestsDoc`、`PipAskedDoc`、`PipCompactionDoc`、`ArtifactSweepDoc`）后，`docs.ts` 是否仍需导入 `surfaces/`、`execution/`、`workspace/`。
   - 运行 `test/server/docs.test.ts`、`test/server/session-cleanup.test.ts`、`test/server/upload-receipts.test.ts`、`test/server/transcript-recall*.test.ts`。

3. 先做原型/实验以裁决工程方案，并基于观测结果推荐：
   - 用一版最小迁移原型实测：(a) `transcript-recall*` 迁回 `conversation/`、(b) `upload-*` 从 `artifacts/` 剥离至 `conversation/` 或独立 `uploads/`、(c) `lancet.ts`/`skills*`/`prompts.ts`/`images.ts`/`spend.ts` 从 `models/` 拆出后，整个 `src/server/` 域级互环对数和 `docs.ts` 入边/出边各自下降多少；给出按收益排序的分批迁移计划。
   - 实测 Pi Durable 在已有旧 `pocket.sqlite` 数据库文件上打开时，对「保留定义但迁出 `docs.ts`」与「移入 `legacy-docs.ts`」的兼容性行为。

4. 留给我拍板的产品/数据保留决策：
   - 对 4 个零写入方的历史文档（`LinkedSessionRelayDoc`、`PublicLinksDoc`、`ArtifactSharesDoc`、`DesignCommentsDoc`）：是保留在单独的 `legacy-docs.ts` 仅作旧库兼容与清理，还是有明确的版本窗口彻底下线？
   - `models/` 拆分后的目标目录划分偏好（例如 `lancet` 归 `security/` 还是 `execution/`，`uploads` 归 `conversation/` 还是顶层 `uploads/`）。

5. 外部客观验收标准：
   - `test/server/docs.test.ts` 验证所有历史 `kind`/`version`/`scope`/`history`/`fork` 元数据与改动前完全一致（零破坏性 schema 变更）。
   - `docs.ts` 不再反向导入上层业务域类型；`assistant <-> conversation` 与 `artifacts <-> conversation` 的目录级循环依赖归零。
   - `npm run build && npm run check && npm run lint && npm test` 全绿。
```

---

### Phase 3：收敛核心管道与原语复用

#### 5. [A3 · 抽象尺度] 收敛过度工程子系统（Total Recall、Worktree）并用显式中间件替换 5 层模型调用猴子补丁

```text
目标：校准三处最明显的「抽象尺度与真实复杂度失配」：(1) 用显式中间件管线替换 5 层 `models.streamSimple`/`completeSimple` 原地猴子补丁；(2) 重评估并收敛 2,876 行的 Total Recall；(3) 瘦身并解耦 4,812 行的 Worktree 清理/盘点子系统。

1. 从最原始材料出发：
   - 精读 5 处模型调用补丁：`src/server/kernel/timing.ts:29`、`src/server/kernel/app/types.ts:265`、`src/server/models/cache-keeper.ts:248-272`、`src/server/models/limit-gate.ts:118`、`src/server/conversation/session-compact.ts:138-197`，以及其中跨层传递的私有 `Symbol`（`NO_WAIT`、`FINAL_PAYLOAD`）和 `UsageStore` 对 `LimitGate` 的寄生点。
   - 精读 `src/server/assistant/transcript-recall.ts`（1,489 行）与 `transcript-recall-core.ts`（1,387 行）及 `test/server/transcript-recall*.test.ts`：逐项核实 `RecallIndexDoc` 存了什么、为什么没存文本、哪些复杂性来自 Pi Durable 的 `edits`/reset/provider 切分边界、哪些是过度设计的缓存/步进状态机。
   - 精读 `src/server/workspace/worktrees/*.ts`（4,812 行）与 `test/server/worktree*.test.ts`：核实哪些复杂度是 git worktree/共享分支/崩溃恢复的真实硬问题，哪些是跨界读取 `execution/background` 和 `worktree-pending` 带来的耦合及测试后门方法（`setBeforeRevalidateHookForTest` 等）。

2. 方法与工具：
   - 为模型调用链编写显式 `ModelMiddleware` 组合器（显式声明执行序：`timing -> limit-gate -> usage-observer -> cache-keeper -> request-shaping`，并用强类型选项替代私有 `Symbol`）；核查 `@earendil-works/pi-durable` 的 `CompactionTask` / `beforeCompact` 源码或类型，看是否已有原生扩展点可替代 `SessionCompaction` 的假 `TelemetryContext` + `WeakMap` 嗅探。
   - 用基准脚本在合成的大会话 SQLite 库（如 500 / 2,000 / 10,000 条 entry）上实测 Total Recall 当前实现的搜索延迟、内存占用与索引写入开销，并与简化实现 / SQLite FTS5 原型做定量对比。

3. 先做原型/实验以裁决工程方案，并基于观测结果推荐：
   - **实验 1（模型管线）**：原型化显式中间件链，实测能否完全解耦 `UsageStore` 与 `LimitGate`（确保关闭 limit-gate 时配额观测仍独立工作），并验证 Pi Durable 是否允许无猴子补丁实现 `SessionCompaction`（若上游限制确实需要包装 `completeSimple`，则将其纳入显式中间件上下文传递而非 `TelemetryContext` 嗅探）。
   - **实验 2（Total Recall）**：对比三种方案在大/中/小会话下的延迟、代码量与崩溃恢复复杂度：(A) 移除持久化 `RecallIndexDoc` 缓存状态机、改为纯按需倒序流式扫描 + 轻量内存边界缓存；(B) 真正引入 SQLite FTS5 全文索引替代扫描；(C) 仅精简冗余状态机保留现有契约。用实测 p50/p95 延迟与 LOC 对比推荐最优方案。
   - **实验 3（Worktree 解耦）**：将 `worktrees/` 对 `background` 与 `worktree-pending` 的直接依赖抽象为注入的只读探针（同时移除生产类上的 `*ForTest` 方法，改用构造注入），实测代码精简度与测试隔离性。

4. 留给我拍板的产品/取舍决策：
   - Total Recall 的产品定位：是否需要支持万条以上超长历史毫秒级全文检索（倾向 FTS5），还是只需覆蓋近期数千条的轻量可靠回查（倾向大幅瘦身）？
   - Worktree 自动清理的策略范围：当前多阶段重校验 + 预算限制 + 共享 worktree 转移逻辑哪些是不可妥协的数据安全要求，哪些可简化？

5. 外部客观验收标准：
   - 全仓库不再存在对 `models.streamSimple` / `models.completeSimple` 的原地覆盖赋值（`models.streamSimple =` 计数归零），`NO_WAIT`/`FINAL_PAYLOAD` 隐式 `Symbol` 与伪造 `TelemetryContext` 嗅探被消除（或上游限制有精确源码证据并收敛至显式上下文）。
   - `worktrees/` 生产代码中 `*ForTest` 后门方法清零，不再直接读取其他领域目录的临时文件。
   - `test/server/{timing,limit-gate,cache-keeper,usage,compaction-budget,compaction-evidence,transcript-recall,transcript-recall-depth,worktrees,worktree-management}.test.ts` 与 `npm run check && npm run lint` 全绿（注：如遇既有 `test/limit-gate.test.ts` 已知失败，需明确基线对照不引入新回归）。
```

#### 6. [C1 · 表达一致性] 统一外部事件与自动化任务入站投递通路，解耦 `running.ts` 硬编码任务图

```text
目标：将分散在 `inbox`、`watches`、`repo-watches`、`schedules`、`background/tell` 的 4 条互不兼容入站投递通路收敛到统一的分层抽象，并用声明式任务描述符替代 `execution/running.ts` 的 13 分支硬编码 `switch`。

1. 从最原始材料出发：
   - 逐行比对 4 条投递通路的真实语义差异（不要假设它们完全相同）：
     1. `src/server/conversation/inbox.ts` + `src/server/execution/hooks.ts`
     2. `src/server/execution/watches.ts`（`commands.submit`）
     3. `src/server/execution/repo-watches.ts`（`commands.submit` + 自建小时限流 + `pip.available`）
     4. `src/server/execution/schedules.ts` 与 `src/server/execution/background/tell.ts`（`afterStops` + `commands.gate` + `conversation.admit`）
   - 逐行审查 `src/server/execution/running.ts:199-330`（`describeTask`）读取的 6 个文档与全部 13 个 `node.kind` 分支，确认每个任务种类在 Running Board 上所需的最小数据契约。

2. 方法与工具：
   - 制作「投递通路语义对比矩阵」（字段：是否需 `afterStops`/`commands.gate`、是否需外部数据 `<tag>` fence/defang、幂等键策略、队列去重/跳过语义、限流策略、PiP 暂停/等待语义、预算 `heldBack` 检查）。
   - 验证涉及的核心测试：`test/server/{hooks,repo-watches,schedules,schedules-queue,schedules-stop,background,running,source-admission}.test.ts` 与 `test/extensions/triggers.test.ts`。

3. 先做原型/实验以裁决工程方案，并基于观测结果推荐：
   - 对比两套统一模型并原型验证：
     - 方案 A：**两层统一投递原语**——底层 `TurnAdmission`（统一处理 `afterStops`、`commands.gate`、`submissionByRequest` 幂等、PiP/活跃性检查、队列模式），上层 `ExternalInbox`（叠加外部不可信数据 fencing、defang、payload 截断、滑动窗口限流），让 `schedules`/`background` 走 `TurnAdmission`，`hooks`/`watches`/`repo-watches` 全部走 `ExternalInbox`；
     - 方案 B：**单一 `Inbox.deliver(target, envelope)`** 靠 `trust: "internal" | "external"` 参数分流。
   - 针对 `running.ts`，原型化「任务描述符注册表（每个任务定义旁注册 `describe(node, ctx)`）」，实测能否把 `running.ts` 从直接导入 6 个文档与 `projection.ts`/`when.ts` 解耦。
   - 基于边界清晰度、并发/重启幂等测试通过率给出推荐。

4. 留给我拍板的产品/策略决策：
   - `watches.ts`（连续 12 次错停 + 14 天静默过期）与 `repo-watches.ts`（指数退避永不过期 + 每小时 12 条上限）的行为差异是刻意的产品设计，还是应当统一成同一套策略？
   - 重复定时任务遇到上次消息仍在队列中时的「跳过并计数」语义，是否只属于 `schedules` 还是也适用于其他周期触发器？

5. 外部客观验收标准：
   - `watches.ts` 与 `repo-watches.ts` 不再手写重复的 fence/defang/小时限流/`submissionByRequest` 逻辑，统一经共享投递管道入站；`schedules.ts` 与 `background/tell.ts` 不再各自手工拼装 `afterStops + commands.gate + admit`。
   - `execution/running.ts` 中硬编码的 13 分支 `switch (node.kind)` 被描述符注册机制替换，新增任务类型无需修改 `running.ts`。
   - 上述 9 个相关测试文件及 `npm run check && npm run lint` 全绿。
```

#### 7. [C2 · 表达一致性] 统一 4 套会话压缩机制与单源外部数据 Fence 标签清单

```text
目标：消除 3 处已漂移的外部数据 Fence 标签清单（尤其修复 `assistant/pip/compact.ts` 仅含 3 个标签的安全漏网风险），并将 4 套独立会话压缩机制收敛到清晰、共享的抽象与单源策略之上。

1. 从最原始材料出发：
   - 收集全仓库所有生成外部/不可信数据 XML/尖括号标签的站点（如 `<ci-log>`、`<github-event>`、`<outside-data>`、`<relay-message>`、`<linked-session-message>`、`<subagent-report>`、`<background-output>`、`<session-output>`、`<webhook-payload>`、`<antigravity-output>`、`<sandbox-diff>` 等），对比三处现有清单：
     - `src/server/conversation/session-compact-serialize.ts:55-70`
     - `src/server/assistant/transcript-recall-core.ts:204-205`
     - `src/server/assistant/pip/compact.ts:128`
   - 逐一精读 4 套压缩路径：`src/server/conversation/session-compact*.ts`、`src/server/assistant/pip/compact.ts`、`src/server/execution/schedules.ts:408-563`、`src/server/orchestration/extension-compaction.ts`，梳理各自的触发条件、token 估算（`estimateMessageTokens` 重复 3 处）、摘要前缀字符串（重复 2 处）、以及 `UsageDoc` 记账方式。

2. 方法与工具：
   - 建立单一权威源 `FENCED_EXTERNAL_TAGS`（可与 `src/server/infra/fence.ts` 协同，并提供强类型 tag 构造器，让生产者与消费者共用同一常量集合而非手写字符串）。
   - 用测试驱动验证（`test/server/{context-integrity,compaction-budget,compaction-evidence,pip-compact,model-auto-compact,schedules}.test.ts`、`test/extensions/extension-compaction.test.ts`）确保所有已知不可信标签在普通压缩、PiP 压缩与 recall 归一化中被一致隔离/剥离。

3. 先做原型/实验以裁决工程方案，并基于观测结果推荐：
   - 原型对比「统一压缩编排器（`CompactionService`）」能吸收 4 套路径中的多少共性：实测 `schedules.ts` 的 `compactBefore`（目前靠临时修改 `AgentDoc.compaction` 再还原，存在并发/崩溃窗口风险）和 `extension-compaction.ts` 能否统一走同一 `CompactionService.run(id, options)` 入口，消除 `AgentDoc` 临时覆写与 `LinkedSessionCallsDoc` 借壳。
   - 实测共享 token 估算函数与统一 fence 注册表后，能否删掉重复代码且完全通过现有压缩与上下文完整性测试。

4. 留给我拍板的产品/安全决策：
   - 在 PiP 压缩中，过去漏掉的 6+ 个外部数据标签（如 `outside-data`、`relay-message`、`ci-log`、`linked-session-message`、`subagent-report`、`background-output`）是全部纳入「压缩时剥离/降级」，还是对某些标签（如 `subagent-report`）保留摘要？
   - 已废弃的历史标签（如 `project_design_system`、`design_system_data`）是否为了兼容旧历史转录文本继续保留在只读识别列表中？

5. 外部客观验收标准：
   - 全仓库只存在 **1 份** 外部数据 fence 标签权威定义；新增单元测试验证所有生产 `<tag>` 的代码（通过正则/静态扫描校验）均已登记在该单源注册表中，且在普通压缩、PiP 压缩和 recall 中行为一致。
   - 重复的 `SUMMARY_PREFIX`/`NOTES_HEAD` 与 3 处重复 `estimateMessageTokens` 归并为一处；`schedules.ts` 不再通过临时篡改 `AgentDoc.compaction` 触发压缩（若原型可行）。
   - 所有压缩、安全上下文与 PiP 测试及 `npm run check && npm run lint` 全绿。
```

#### 8. [R1 · 复用方式] 沉淀高频复制的基础原语，消除口径漂移与手同步常量

```text
目标：收拢代码库中反复复制且已出现行为漂移的基础原语（原子写文件、限流头解析、Transcript 序列化/分页、同构 GitHub 轮询 FSM、高频前端工具与双端手同步常量），让每份真实逻辑只有单一权威实现。

1. 从最原始材料出发：
   - 逐一比对以下每一组重复实现，列出它们之间的**细微语义差异**（防止盲目合并引入回归）：
     1. **13 处原子写 JSON**（`sqlite-purge.ts:552`、`auto-cleanup-state.ts:121`、`gondolin/manager.ts:117` 及 10 处内联 tmp+rename，外加 `icon-store.ts`/`launcher/main.ts` 的非原子写）——比对 `mode: 0o600`、`flush`、Windows rename 兼容性、临时文件唯一性（PID+随机后缀）。
     2. **2 处限流头解析**（`models/limits.ts:295-398` vs `models/usage.ts:180-401`）——重点核查 `1e11` vs `1e12` 秒/毫秒阈值差异与 4 组 header family 的边界行为。
     3. **5 套 Transcript 遍历/序列化器 + 22 处手工分页循环**（`projection.ts`、`session-compact-serialize.ts`、`transcript-recall-core.ts`、`pip/compact.ts`、`stall-facts.ts`）。
     4. **2 套 GitHub 轮询 FSM**（`execution/watches.ts` 1,156 行 vs `execution/repo-watches.ts` 863 行，及对 `watches.gh` 的尴尬耦合）。
     5. **双份逐字拷贝的限流器**（`surfaces/act.ts:43` vs `artifacts/state.ts:28`）。
     6. **前端重复工具**：`serverNow`（3×）、`capital`（3×）、`short`/`clock`/`shortPath`/`elapsed`、4 处手写 1s `setInterval`（已有 `useSecond`）、2 处 15s `setInterval`、以及 `BUILT_IN_COMMANDS` / `BUILT_IN_TOOLS` 手工双端同步常量。

2. 方法与工具：
   - 为每组重复原语先补齐表征测试（characterization tests）锁定现有边界条件，再提取统一原语：
     - `src/server/infra/atomic-file.ts`（统一 `writeJsonAtomic` / `writeFileAtomic`，支持 `mode`、`flush`、唯一 tmp 命名）
     - `src/server/models/rate-limit-headers.ts`（单一 header 解析器供 `limits.ts` 与 `usage.ts` 共用）
     - `src/server/conversation/transcript-walk.ts`（共享分页迭代器 + 基础 content block 规范化器，供 5 个消费者按各自投影规则复用）
     - `src/server/workspace/github-poller.ts`（或统一 `Gh` 注入服务与通用 `wait -> look -> send` Durable 轮询骨架）
     - 统一 `SlidingWindowLimiter` 类（实例级，非模块全局）
   - 用 `npm run check && npm run lint` 及全量相关单测（`limits.test.ts`、`usage.test.ts`、`projection.test.ts`、`repo-watches.test.ts`、`triggers.test.ts`、`artifact-state.test.ts`、`surfaces*.test.ts`、`test/web/*.test.ts`）验证。

3. 先做原型/实验以裁决工程方案，并基于观测结果推荐：
   - 针对 **5 套 Transcript 序列化器**：先对比它们对 `toolCall`/`toolResult`/`thinking`/`image` 的不同截断预算与脱敏需求，原型化「共享底层 `walkEntries` + `extractBlocks` + 可插拔格式化策略」，实测能安全合并多少行而不会把 5 种不同用途硬拧成带 20 个布尔开关的巨无霸函数（避免矫枉过正）。
   - 针对 **`BUILT_IN_COMMANDS` 与 `BUILT_IN_TOOLS`**：原型化「从实际注册表动态派生或由共享模块导出」，实测是否满足 `reload.ts` 需要在扩展关闭时也保留内置名占位的安全要求，并给出推荐。

4. 留给我拍板的取舍决策：
   - `models/limits.ts`（`1e11`）与 `models/usage.ts`（`1e12`）的秒/毫秒时间戳阈值以及前端 `formatBytes`（1024 进制）与 `surfaces-expr.js`（1000 进制）的单位口径，确认各自应统一采用哪种标准。
   - `watches.ts` 与 `repo-watches.ts` 抽象共享轮询骨架的粒度：仅共享底层 `Gh` 服务与轮询/退避助手，还是合并为同一个任务定义？

5. 外部客观验收标准：
   - 全仓库 `writeJsonAtomic` / 手写 tmp+rename 收敛为单一 `infra` 实现（计数从 13 降至 1），非原子写入的配置/图标文件归零；`limits.ts` 与 `usage.ts` 共享同一份限流头解析模块且有边界单测覆盖；`surfaces/act.ts` 与 `artifacts/state.ts` 共享同一限流器原语。
   - 前端 `serverNow`/`capital`/`useSecond` 等已识别重复项清零；`BUILT_IN_COMMANDS`/`BUILT_IN_TOOLS` 拥有自动化一致性测试（无法静默漂移）。
   - `npm run build && npm run check && npm run lint && npm test` 全绿。
```

#### 9. [R2 · 复用方式] 解除跨领域「借壳」幂等收据与模块级全局可变单例

```text
目标：消除 `LinkedSessionCallsDoc` 被 3 个不相关子系统靠前缀硬借壳的问题与另外 9 套私建幂等表的分裂，并将散落在 7 个服务端模块顶层的全局可变状态收回 `PocketApp` 实例生命周期，确保多实例与并发测试彻底隔离。

1. 从最原始材料出发：
   - 逐一审计 `src/server/docs.ts` 及全部子系统中与幂等去重相关的 10 套实现：`LinkedSessionCallsDoc`（被 `linked-sessions`、`extension-sessions`、`extension-compaction` 共用）、`BackgroundCallDoc`、`CommandRequestsDoc`、`ShellRequestsDoc`、`InterruptsDoc`、`FollowsDoc`，以及 `Schedule`/`PrWatch`/`RepoWatch`/`Lesson`/`ArtifactVersion` 上的内联 `.key` 字段——记录各自的保留期限（TTL/条数上限）、修剪策略（注意 `docs.ts:218` 注明「document family 无法修剪」的 Pi Durable 约束）、返回值缓存结构与重启重放语义。
   - 逐一核实全部模块顶层可变全局状态及其对多实例/测试隔离的影响：
     - `src/server/surfaces/components.ts:36`（`setComponentSource`）
     - `src/server/surfaces/act.ts:43` & `src/server/artifacts/state.ts:28`（全局 `recent` 限流 Map）
     - `src/server/artifacts/artifacts.ts:46`（全局 `export let sweeping`）
     - `src/server/infra/icon-store.ts`（全局 `let kept`）
     - `src/server/conversation/usage.ts:52`（只增不删、会话删除不回收的全局 `counted` Map）
     - `src/server/workspace/worktrees/index.ts:16-51`（全局 `let git`、`repoGates`、`sourceSnapshots`）
     - `src/server/browser/page.ts:66`（全局 `let frameCount`）

2. 方法与工具：
   - 严守 `AGENTS.md` 硬约束：**任何已持久化的 Pi Durable Doc 的 `kind`/`scope`/`history`/`fork` 不可原地篡改**；若拆分或引入通用收据机制，必须设计向后兼容的读取回退（读新写新，或平滑兼容旧收据，不导致升级后重启重放二次执行）。
   - 编写专门的「双实例隔离测试」：在同一 Node 进程内并行启动两个独立 `dataDir` 的 `PocketApp` 实例，交叉注册 surface component、触发 rate limit、修改 `app-icon.json`、读写 worktree 与 conversation usage，验证零状态串扰，并在删除会话后验证 `conversation/usage` 内存缓存被正确释放。

3. 先做原型/实验以裁决工程方案，并基于观测结果推荐：
   - **实验 1（幂等收据统一）**：对比两种方案：(A) 设计一个通用的有界剪枝幂等收据助手（统一 key hash、30 天/1000 条裁剪、强类型结果编解码），允许各子系统操作各自独立 Doc 或声明式命名空间，彻底结束 `extension-compaction` 借壳 `LinkedSessionCallsDoc` 的耦合；vs (B) 保留各领域内联 `.key`（对于已有领域实体集合的 `Schedule`/`PrWatch` 反而更自然），仅将「无天然实体可挂靠的动作收据」（`linked-sessions`、`extension-sessions`、`extension-compaction`、`shell`、`background-call`、`command-requests`）收敛到统一原语。对比迁移复杂度与旧库升级兼容性后给出推荐。
   - **实验 2（去全局单例）**：将上述 7 处模块顶层状态全部封装进实例对象并由 `PocketApp` 持有和关闭时清理，实测对 `test/server/` 并行 worker 测试稳定性的改善。

4. 留给我拍板的产品/兼容决策：
   - 对旧版 `pocket.sqlite` 里已写入 `LinkedSessionCallsDoc` 的 `session:` / `compact:` 历史收据，是保留短期双读兼容（安全无重放风险），还是确认重启窗口内无需跨版本回查旧调用键？
   - `conversation/usage.ts` 的缓存策略：改为绑定实例 + 监听删除清理（带 LRU 上限），还是直接基于 `UsageDoc` 增量缓存？

5. 外部客观验收标准：
   - 上述 7 处服务端模块顶层可变状态全部改为实例级状态（并在 `close()` / 会话删除时释放），新增的「同进程双 `PocketApp` 并行隔离测试」稳定通过。
   - `extension-compaction` 与 `extension-sessions` 不再与 `LinkedSessionCallsDoc` 产生隐式前缀耦合；有界剪枝逻辑归并为一处共享实现且通过重启重放幂等测试（`linked-sessions.test.ts`、`extension-sessions.test.ts`、`extension-compaction.test.ts`、`surfaces-idempotency.test.ts`）。
   - `npm run build && npm run check && npm run lint && npm test` 全绿。
```

---

### Phase 4：统一边缘契约、装配根与前端状态/样式

#### 10. [C3 · 表达一致性] 统一 HTTP 路由、错误模型、Schema 校验、CSRF 守卫与配置/持久化策略

```text
目标：收敛服务端 HTTP 边缘层的 4 套路由、4 套错误类型、手写参数校验、不一致的 CSRF 守卫，以及 `<dataDir>` 下分裂的 6 种存储与不一致的配置校验规范。

1. 从最原始材料出发：
   - 审计 `src/server/http/*.ts` 全部 18 个文件与 `src/server/extension-host/web.ts:858-888`：统计每一条路由的认证方式、CSRF 检查（`x-pocket: 1` vs `sec-fetch-site`）、body 读取与超时（对比 `io.ts:readBody` 与 `conversation-routes.ts:/upload`）、压缩路径（`http/compress.ts` vs `conversation-routes.ts:/files` 手写 gzip）、错误抛出类型（108 处 `HttpError` vs 502 处 `AppError` vs `BrowserError` vs `exposedError`）。
   - 审计 `package.json` 中的 `hono`、`typebox`、`@earendil-works/pi-schema` 的实际使用面（注意 `typebox` 目前仅 3 个测试文件使用）。
   - 审计 `<dataDir>` 下全部持久化文件与读取器（`config.json`、`push.json`、`app-icon.json`、`provider-usage.json`、`provider-limits.json`、`worktree-auto-cleanup.json`、`pending-purge.json`、`launcher*.json`、`FolderFavoritesDoc`），记录各自的原子性、权限 `0o600`、schema 版本与读写校验差异。

2. 方法与工具：
   - 对 HTTP 路由与错误模型做完整端点清单（Method + Path + Auth + CSRF + Status on method mismatch 404/405 + Error mapping）。
   - 核查 `test/server/{errors,compression,read-body,app,signins,push,folder-favorites}.test.ts` 与 `test/extensions/extension-web.test.ts`、`test/launcher/*.test.ts`。

3. 先做原型/实验以裁决工程方案，并基于观测结果推荐：
   - **实验 1（HTTP 框架取舍）**：在 2–3 个典型路由文件（`index.ts`、`browser-routes.ts`、`conversation-routes.ts`）做原型对比：(A) 全面采用 `hono` App + 中间件（统一路由、405 `Allow`、CSRF 中间件、`onError` 映射 `AppError`、流式响应）；vs (B) 移除 `hono` 运行期依赖（或仅保留轻量 `ApiRouter`），让全站路由（含 `index.ts`、`browser-routes.ts`、`artifact-routes.ts`）统一收敛到增强版 `ApiRouter`（支持 405 与统一中间件）。对比代码量、包体积、SSE/长轮询流背压兼容性（`http/events.ts`）与测试通过率后推荐。
   - **实验 2（边界校验与错误收敛）**：用 `@earendil-works/pi-schema`（已在运行期广泛使用）为 `api.ts`/`conversation-routes.ts` 原型化声明式参数/body 校验辅助函数，并实测将 `HttpError`/`BrowserError` 全部收敛为 `AppError` + 单一 HTTP 映射表后的代码精简度与安全性（消除裸 `Number(...)` 漏洞）。

4. 留给我拍板的产品/依赖决策：
   - `hono` 是决定全面用起来还是彻底移除？`typebox` 是保留供外部 drop-in 生态兼容（需核实 `AGENTS.md` 中的 drop-in import 承诺），还是迁移测试并从生产依赖移除？
   - `extension-routes.ts` 对 GET 要求 `x-pocket: 1` 而 `api.ts` 仅对非 GET 要求——是否统一为一套 CSRF 规则（注意浏览器直接导航与 `<img>`/`EventSource` 请求不能带自定义头）？
   - `<dataDir>` 里的轻量偏好（`app-icon.json`、`FolderFavoritesDoc`、`config.json`）是否保持现状文件布局以兼容老用户数据目录，仅统一底层读写工具与校验规范？

5. 外部客观验收标准：
   - `src/server/http/` 内不再手写多套分段路由、`HttpError` 与 `BrowserError` 归零（统一映射 `AppError` 与扩展 `exposedError`）；`/files` 复用 `http/compress.ts`；`/upload` 具备明确超时保护；冗余的二次 `requireSee` 调用清理完毕；HTTP 参数解析不再存在无校验的裸 `Number(params.*)`。
   - `config.json` 与独立状态文件全部通过统一校验规范与原子写入（见 R1），`app-icon.json` 与 `launcher.json` 消除非原子 `writeFileSync`。
   - `npm run build && npm run check && npm run lint && npm test` 全绿。
```

#### 11. [A2 · 抽象尺度] 用真实模块边界替换 70 个形式主义 `*Deps` 接口与 `PocketApp` + `AppState` 上帝对象

```text
目标：终结「70 个手写 `*Deps` 结构接口 + 运行期向 32 个子服务传 `this` + 53 字段共享可变 `AppState` 巨袋」的形式主义解耦，建立真正低耦合、构造期类型安全的服务端装配与状态归属。

1. 从最原始材料出发：
   - 逐个盘点 `src/server/` 下全部 ~70 个 `*Deps` 接口与 `src/server/kernel/app/{index.ts,types.ts,deps.ts,open.ts,wiring.ts,commits.ts,clients.ts,sessions.ts,close.ts}`（5,578 行）。
   - 分析 `AppState`（53 个可变字段）里每个字段的真实读写者：哪些字段本质是单一领域私有状态（如 `subagents`/`subagentMeta`/`linkedChildren`、`clients`/`peeks`、`rooms`、`busy`/`runAt`/`failed`/`stopped`、`modelCache`/`shapers`），却被塞进全局 `AppState` 供所有文件直接读写？
   - 梳理 `PocketApp` 构造阶段的 4 个非空断言（`harness!`、`models!`、`settings!`、`loader!`）以及 `open.ts`/`wiring.ts` 的真实初始化依赖拓扑（DAG 顺序）。
   - 找出所有遗留的「`export interface *Deps` 插在 `import` 块中间」的语法污染文件。

2. 方法与工具：
   - 编写脚本统计每个 `*Deps` 接口的成员重叠度（找出高频公共依赖簇，如 `SessionStore`、`RuntimeClock`、`HarnessAccess`、`EventBus`），并用读写矩阵给 `AppState` 53 个字段做聚类归属。
   - 用 `tsc --noEmit -p .` 校验消除 `!` 非空断言后的严格空安全。

3. 先做原型/实验以裁决工程方案，并基于观测结果推荐：
   - 选取 2–3 个高耦合子系统（如 `commits.ts` + `sessions.ts` + `Spend`/`Alerts`）做两套装配原型对比：
     - 方案 A：**按生命周期分阶段显式构造 + 少量高内聚领域 Port（5–8 个共享只读/写契约接口，如 `SessionIndex`、`RunTracker`、`ClientHub`）**，彻底消除 `new Foo(this)` 与 `harness!` 延迟赋值；
     - 方案 B：**轻量不可变 `AppContext`（底层基础设施）+ 领域独立状态类**，每个领域只收它真正依赖的 2–4 个协作者实例，用事件总线/订阅替代双向引用。
   - 量化对比两套方案删掉的 `*Deps` 样板行数、`AppState` 剩余字段数、单元测试 mock 构造复杂度（对照 `test/server/*.test.ts`）以及类型检查耗时，基于实测给出推荐。

4. 留给我拍板的架构偏好决策：
   - 单元测试更偏好「传入真实轻量领域对象（如内存 `SessionIndex`）」，还是「保留最小可 mock 接口」？
   - 是否允许在重构过程中一步到位拆分 `AppState`（多文件同步变动），还是要求按子域分 PR 渐进收敛（先拆 `ClientHub` / `RunTracker` / `SessionCatalog`）？

5. 外部客观验收标准：
   - `PocketApp`（或其继任组合根）中 `!` 非空断言数量降为 **0**，不再存在向子服务构造函数直接传递 `this` 的 service-locator 模式。
   - 53 字段的全局 `AppState` 拆解为各自拥有明确读写边界的领域状态对象；手写 `*Deps` 样板接口总量显著下降（给出前后精确行数与接口数对比），且全仓库不再存在 `interface` 插在 `import` 块中间的文件。
   - `npm run check && npm run lint && npm test` 全绿，且不引入新的文件级或目录级循环依赖。
```

#### 12. [C4 · 表达一致性] 治理前端状态机制、UI 范式与 2.77 万行 `web/style.css` 的断点/层叠断层

```text
目标：收敛前端 `web/` 的 5 套并行状态源、淘汰 `store.set({})`/`drawnFor`/未声明 key 等脆弱补丁、补齐基础 UI 原语，并治理 27,733 行 `web/style.css` 与 `web/styles/*.css`、`pocket/theme.css` 的重复选择器与断点碰撞。

1. 从最原始材料出发：
   - 审计 `web/core/store-state.js` 与全 `web/**/*.js` 中所有 `store.set(...)`、`store.note(...)`、`store.subscribe(...)`、`new Set()` 局部观察者、`window`/`document` CustomEvent、`dataset`/`querySelector` 状态回读站点，输出精确清单（确认当前 50 个已声明 key + 13 个未声明 key + 11 处 `store.set({})` + 15+ 私有 pub-sub）。
   - 解析 `web/style.css`（27,733 行）、`web/styles/*.css`（6 文件）、`web/themes/pocket/theme.css`（1,576 行）和 `web/**/*.js` 中的 `matchMedia(...)`（60 处）：用 AST/CSS tokenizer（仓库已有 `@csstools/css-tokenizer`！）统计重复选择器、重复覆盖、18 个宽度断点及 `700px`/`699px` 碰撞点。
   - 核实 `web/core/primitives.js`、3 套确认框实现（`model-confirm.js`、`extension-inspector.js`、`surfaces.js`）以及 42 处 `Escape` 监听器的真实行为差异。

2. 方法与工具：
   - 利用仓库已有依赖 `@csstools/css-tokenizer` 编写 CSS 静态分析脚本（检查重复选择器、非法/离散断点、`!important`、以及 `web/styles/*.css` 与 `style.css` 的重叠覆盖）。
   - 使用 `npm run build`（esbuild bundle `web/app.js`）、`node --check web/<file>.js`、以及 `test/web/*.test.ts`（含 Chromium 浏览器 UI 测试）进行回归验证。
   - 在 `node test/serve.ts` 上实测移动端（<700px）与桌面端（>=700px / >=1000px）在 Pocket 与 Lantern 主题下的渲染与重绘频率。

3. 先做原型/实验以裁决工程方案，并基于观测结果推荐：
   - **实验 1（状态与重绘模型）**：对比两种无需引入新重型框架的方案并在高频场景（流式输出 + 会话列表 + PiP + 扩展刷新）测量 Preact commit 次数与帧时间：(A) 极简可订阅 slice / signal 原语（支持按 slice 订阅的 `useStore(selector)`，淘汰根 `<App />` 全量重绘、`drawnFor`、`store.set({})` 与 `store.note()`，并统一替代 15+ 手写 `new Set()`）；vs (B) 引入 `@preact/signals`（若允许新依赖）。基于实测渲染开销与迁移成本给出推荐。
   - **实验 2（CSS 收敛路径）**：先挑一个重叠最严重的区域（如 `places-rail.css` 与 `style.css` 的 rail/sidebar 规则，及 `700px`/`699px` 断点碰撞）做拆分与去重原型，用视觉/计算样式对比验证零 UI 漂移，从而确定分块拆解 `style.css` 的安全节奏与标准断点集。
   - **实验 3（共享交互原语）**：原型化统一 `Confirm`、响应式 `useMedia`（替代 60 处裸 `matchMedia`）与栈式 `useEscape`（统一 IME 保护与顶层弹层优先顺序，替代 42 处手写 `Escape`），验证对 `test/web/picker-keys-ui.test.ts`、`model-remove-confirm-ui.test.ts`、`extension-ui.test.ts` 的兼容性。

4. 留给我拍板的产品/视觉/依赖决策：
   - 前端是否严格保持「零额外第三方状态库、原生 ESM 直接加载」，还是愿意引入轻量依赖（如 `@preact/signals`）？
   - 响应式断点标准集（如统一收敛为 `699px`/`700px` 手机分界、`999px`/`1000px` 窄屏分界，还是保留其他特定断点）以及对 `web/themes/pocket/theme.css` 是否推进纯 token 化（避免破坏用户自定义主题）。
   - 原生 UI 与 A2UI Surfaces（`.surf-*`）是否统一视觉确认条与基础控件样式，还是刻意维持卡片内嵌的独立观感？

5. 外部客观验收标准：
   - `store.state` 未声明 key 数降为 **0**、`store.set({})` 强刷调用降为 **0**、`store.note()` 静默原地修改降为 **0**；状态更新不再依赖 `queueMicrotask` 规避同步重入。
   - `Escape` 栈与响应式媒体查询收敛到统一原语；`max-width: 700px` 与 `min-width: 700px` 的 1px 断点碰撞归零；CSS 分析脚本可机检无新增非法断点或同文件重复选择器。
   - 所有 `web/**` 通过 `node --check`，`npm run build && npm run check && npm run lint` 与全部 `test/web/*.test.ts` 全绿。
```
