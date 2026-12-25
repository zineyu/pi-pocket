# Pi Pocket 架构复杂度审计

本文记录 `pi-pocket` 在边界划分、抽象尺度、表达一致性与复用方式四个维度偏离真实复杂度的位置，并列出分阶段整改路线。结论基于 2026-12-25 对仓库源码的只读核验，未修改业务逻辑。

## 核验范围与基线

使用 `find packages apps -path '*/dist' -prune -o -path '*/node_modules' -prune -o -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.css' \) -print | sort | xargs wc -l` 统计，非测试与非产物代码合计 41,611 行（含测试文件）。基线检查命令 `pnpm check && pnpm lint && pnpm test` 在 `nix develop` 内全部通过，共 22 个测试文件、109 条用例。

本审计保留两项经测试核验的边界说明，整改时不擅自改动行为。

1. `apps/server/src/surfaces/index.ts` 的 `act()` 不递增 `pv` 是有意设计。`pv` 表示卡片结构与投影版本，由 `update()` 递增，该契约由 `apps/server/test/rich-outputs.test.ts` 第 231 行锁定。
2. `OwnerAccessService` 与 `pocket_owner=1` cookie 目前不校验 `/api/*` 与 `/ws`，符合 `TODO.md` 中 Ticket 01 的本机免登录决定，且由 `apps/server/test/cli-and-cutover.test.ts` 第 100 行测试覆盖。该项属于产品决策，需要单独确认是保留免登录还是补齐服务端鉴权。

## 核心偏离

系统同时向两个相反方向偏离真实复杂度。一方面，若干模块为尚未落地的能力或单一调用方保留了重型骨架与大量同义别名。另一方面，高频变化的横切机制（事件推送、HTTP 路由、SQLite savepoint、前端弹窗与查询缓存）缺少最小公共抽象，导致大文件混装职责与跨文件复制漂移。

### 边界划分

1. **`MessageStore`、`PiBridge` 与 `PiRuntime` 形成三向循环并分裂表所有权。** `pi-durable` 到 SQLite 的投影是单向数据流，但 `apps/server/src/agent/messages.ts` 在读存储上挂了写方法 `append()`（生产调用方 0 个）和 `forkSession()`（生产调用方 1 个），被迫在构造后执行 `attach(piRuntime, bridge)`。`session_conversations` 同时被 `pi-runtime.ts` 与 `pi-bridge.ts` 读写，`messages` 被 `pi-runtime.ts` 与 `context/recall.ts` 直接查询。
2. **`PiBridge` 承担五项职责并出现陈旧或错误状态。** `apps/server/src/agent/pi-bridge.ts`（453 行）混装条目投影、流式分片 diff、队列变更感知、活跃运行跟踪与卡死监控遥测，维护 8 个按 `sessionId` 索引且无清理路径的 `Map`。其中 `#livePrev` 只写不读。`runningSessions()` 将 `startedAt` 与 `updatedAt` 都赋值为持续刷新的 `#activity.get(sessionId)`。队列与结束监听采用单槽覆盖回调，后注册者会静默覆盖前者。代码硬编码 `"pocket.input"`，未复用 `agent/input-entry.ts`。
3. **HTTP 路由层承担跨服务清理与动作分发。** `DELETE /sessions/:id` 在 `apps/server/src/http/routes.ts` 调用 `deps.approvals.abortSession(sessionId)`，内部直调 `sessions.remove()` 的 `orchestration/subagents.ts` 绕过了这一步。5 个 git 路由在路由层解析 `session.cwd`，同级的 `workspaceFiles` 与 `worktrees` 在服务内部解析 `sessionId`。`POST /fs` 与 `POST /sessions/:id/worktree` 将不同操作塞进同一端点再按字段分支。
4. **前端 WebSocket 同步与二进制订阅存在两套边界。** `apps/web/src/lib/sync.ts`（45 行，1 个调用方）只保存重连失效用的 11 个 query key，全部 18 种 `ServerEvent` 的 190 行分发逻辑写在 `apps/web/src/App.tsx`。`apps/web/src/lib/ws.ts` 同时维护实例级 `addBinaryListener`（0 个调用方）与模块级单例 `subscribeBinary`（`BrowserPanel.tsx` 调用）。服务端 WS 订阅过滤协议（`SubscriptionTargetSchema`、`subscriptionKey`、`subscribe`/`unsubscribe`）有 0 个生产调用方。
5. **前端根壳透传过深并与审批中心重叠。** `apps/web/src/App.tsx`（714 行）向 `WorkbenchHome` 传递 20 个 props、向 `SessionSidebar` 传递 12 个 props、向 `SessionView` 传递 11 个 props。`SessionView.tsx`（114 行）主要做透传。`App.tsx` 与 `ApprovalCenter.tsx` 各自查询 `["approvals"]`，在查看对应会话时会同时渲染会话内审批卡与右下角悬浮审批卡。

### 抽象尺度

1. **`runtime/` 用 1,742 行代码支撑 4 个占位运行时。** `apps/server/src/runtime/builtins.ts` 的 `voice`、`local-classifier`、`guard`、`sandbox` 全部是桩实现。`voice.ts`（538 行）未对接任何音频引擎。`onnx-runtime.ts` 的 `OnnxRuntimeLoader` 与 `loadSharedOnnxRuntime` 有 0 个调用方。`manager.ts` 的懒加载与空闲驱逐引擎（`acquire`、`use`、`touch`、`isLoaded`、`loadedIds`、`unloadIdle`）在 `apps/server/src/` 中有 0 个调用方。`staged-swap.ts` 的 `swapDirectorySync` 有 0 个调用方。
2. **内部单仓保留大量零调用方别名与死导出。** `apps/server/src/http/routes.ts` 在 128 个路由中包含 16 个零调用方别名路由，其中 `GET /artifacts/:id/versions/:version/download` 复制粘贴时误调用 `requiredQueueId`，会在版本号非法时返回 `"Queue id must be a positive integer"`。`memory`、`pip`、`hooks`、`schedules`、`watches`、`surfaces`、`artifacts`、`runtime/manager`、`browser/service`、`approvals` 合计保留约 30 个零调用方同义方法。`automation/github.ts`（343 行）导出 18 个符号，生产代码仅用 5 个，且含 2 个模块级可变 `WeakMap` 缓存（第 147 行、第 250 行）。`browser/identity.ts` 的 `clientHints()`、`browser/urls.ts` 的 `displayUrl()`、`browser/viewport.ts` 的 `presetOf()` 有 0 个调用方。
3. **单调用方微文件与多职责巨型文件并存。** 透传薄壳包括 `orchestration/running-board.ts`（6 行）、`apps/web/src/components/workspace/WorkspaceDrawer.tsx`（37 行）、`apps/web/src/lib/query.ts`（10 行）。巨型文件包括服务端 `automation/watches.ts`（1,160 行）、`http/routes.ts`（974 行）、`context/compaction.ts`（925 行）、`automation/schedules.ts`（680 行）、`models/providers.ts`（619 行）、`app.ts`（609 行），以及前端 `ProvidersDialog.tsx`（874 行）、`Composer.tsx`（855 行）、`TriggersDialog.tsx`（690 行）、`WorkspacePanel.tsx`（675 行）、`SurfaceCard.tsx`（494 行，内含 372 行内联 `switch` 渲染）。
4. **Surfaces 校验重复且体积偏大。** `apps/server/src/surfaces/validate.ts`（517 行）在项目已使用 Zod 4 的情况下手写递归校验器，并在第 242 行与第 424 行附近两次校验子节点存在性。

### 表达一致性

1. **前端 `createQuery` 的 `enabled` 写法导致真实响应式缺陷。** 8 个组件的 9 处查询传入布尔表达式 `enabled: props.open`。`MemorySheet.tsx`（第 25 行）、`PipDrawer.tsx`（第 33 行）与 `RuntimesPanel.tsx`（第 26 行）传入闭包 `enabled: () => props.open`。核验 `@tanstack/solid-query@5.108.9` 的 `build/index.js` 可知，外层 `createMemo(() => client.defaultQueryOptions(options()))` 不会对闭包式 `enabled` 求值，因此 Solid 不会追踪 `props.open`。这三个组件常驻挂载且初始 `open={false}`，打开抽屉时不会触发请求。
2. **前端 RPC 调用与变更状态管理不统一。** `TriggersDialog.tsx` 的 `scheduleAction`、`webhookAction`（删除与切换）和 `watchAction` 跳过 `unwrap()` 直接返回 `Response`，非 2xx 会进入 `onSuccess` 并清空错误，第 160 行用 `if (result instanceof Response)` 打补丁。`ArtifactViewer.tsx` 与 `WorkspacePanel.tsx` 在已有类型化 `api` 客户端的情况下改用裸 `fetch()`。`Composer.tsx` 仅把 1 个接口写成 `createMutation`，其余 6 个接口手写 `try/catch/finally` 与 4 个 loading signal。
3. **WebSocket 推送接口割裂且缺乏类型约束。** `apps/server/src/http/ws.ts` 的 `emit()` 接收无类型 `Record<string, unknown>`，`broadcast()` 要求调用方自行查库填充 `seq`。8 处调用方被迫手写 `{ seq: ws.latestSeq(), ... } as ServerEvent`（7 处强转），每次流式分片都查询一次 SQLite `sqlite_sequence`。
4. **时钟注入、错误模型与清理机制各自为政。** `services/{idempotency,sessions,settings}.ts`、`http/ws.ts`、`tasks/service.ts`、`auth/owner.ts` 直接使用 `Date.now()`。已接收 `now` 的 `compaction.ts`、`pi-runtime.ts`、`watches.ts`、`background.ts`、`runtime-gate.ts` 仍在部分路径写死 `Date.now()`。`workspace/git.ts` 自定义了 `GitError`，`tasks/service.ts` 与 `staged-swap.ts` 抛出裸 `Error`。三张 SQLite 维护表中，`events` 定时清理，`rate_limit_hits` 写入时清理，`idempotency_keys` 的 `prune()` 建了索引但有 0 个生产调用方。
5. **协议、入口、UI 样式与语言分裂。** `packages/shared/src/protocol.ts` 中 `ModelSpecSchema.thinkingLevel` 与 `SessionSchema.thinkingLevel` 退化为 `z.string()`。`cli.ts` 与 `index.ts` 的默认 `DATA_DIR` 不一致，重启退出码 `75` 在 3 个文件分别硬编码。15 个前端弹窗分成 `bg-overlay`/`rounded-panel` 与 `bg-black/45`/`rounded-lg` 两套风格，且混用 `z-40` 与 `z-50`。20 处错误条分成两套样式。6 个组件全英文，5 个组件中英混排。
6. **临时技巧替代域建模。** `pip/index.ts` 通过线性扫描会话标题 `"PiP Assistant · " + key` 定位会话。`app.ts` 用最多 50 次 `setTimeout(2)` 等待任务退出 `queued`/`running`。`tasks/service.ts` 用内存 `Map` 记录任务时间，重启后重置。

### 复用方式

1. **子进程封装被 4 个模块绕开。** `apps/server/src/execution/run-process.ts`（438 行）的 `runProcess` 有 0 个生产调用方，`startProcess` 仅被 `background.ts` 调用 1 次。`github.ts`、`workspace/git.ts`、`agent/tools.ts`、`browser/cdp.ts` 各自调用 `node:child_process`。
2. **基础设施与共享类型跨文件复制。**
    - `SAVEPOINT pocket_host_tx` 在 `services/rate-limit.ts`、`http/ws.ts`、`artifacts/index.ts` 重复 5 次，共用同一静态 savepoint 名称，存在嵌套回滚冲突风险。
    - `parseModelSpec` 在 `pi-runtime.ts`、`compaction.ts`、`subagents.ts` 重复 3 次。
    - `describeError` 已在 `packages/shared/src/errors.ts` 导出，`apps/web/src/lib/errors.ts` 又重写了一份略有不同的实现。
    - `PipOverview` 在 `apps/server/src/pip/index.ts` 与 `apps/web/src/components/pip/PipDrawer.tsx` 各自声明。
    - `transcript_search` 与 `transcript_read` 工具定义同时存在于 `context/recall.ts`（0 个生产调用方）和 `agent/pi-runtime.ts`。
    - `models/limits.ts` 用两套并行解析器对同一组 HTTP 头解析 4 类限流规则两次。
    - `runtime/manager.ts` 的 `rejectSymlinks` 复制了 `staged-swap.ts` 的 `rejectSymlinksInTree`，安装流程连续遍历目录树 3 次。`workspace/worktrees.ts` 另写了边界不同的 `isWithin`。
    - 前端缺少 `Modal`、`Drawer` 与 `AlertBanner` 基础组件，71 处字符串 `queryKey` 散落在 19 个文件中。`App.tsx` 在每次 `message.appended` 后既 `setQueryData` 又立即 `invalidateQueries`。`sync.ts` 的重连列表漏掉 `memory`、`schedules`、`webhooks`、`watches`、`artifacts`、`pip`、`providers` 与 `usage`。
3. **嵌套单键限流门丢弃取消信号。** `apps/server/src/models/runtime-gate.ts` 的 `createRequestRuntime` 与 `createGatedModels` 在内层 `deps.limits.wait("${model.provider}/${model.id}", operation)` 中遗漏 `{ signal: options?.signal }`。外层门打开而模型级门关闭时，`AbortSignal` 不会中断等待。
4. **重复校验、容量错配与常驻定时器。** `routes.ts` 执行 `validateJson` 后，服务层仍重复 `safeParse` 16 次。`hooks.ts` 允许 256 KB webhook 载荷并校验令牌哈希 2 次，随后被 `inbox.ts` 的 64 KB 上限拒绝。`apps/web/src/lib/clock.ts` 在模块加载时启动永不停止的 1 秒 `setInterval`，但只有 `RunningBoard.tsx` 一个消费者。`db/migrations.ts` 在绿地项目中保留创建、修改并在 v16 删除 `durable_tasks` 与 `session_queue` 的迁移，且 `artifact_state` 漏掉了 `artifact_id` 外键级联删除。

## 尺度恰当的模块

以下模块虽然体量不小或极轻，但职责单一、调用关系清晰，无需过度拆改。

- `packages/shared/src/surfaces-expr.ts`（294 行）
- `packages/shared/src/fence.ts`、`packages/shared/src/binary.ts`、`packages/shared/src/errors.ts`
- `apps/server/src/http/errors.ts`、`apps/server/src/db/index.ts`
- `apps/server/src/context/transcript-text.ts`、`apps/web/src/lib/api.ts`

## 分阶段整改路线

### Wave 0 文档落地

- [x] 将架构审计结果与分阶段整改路线写入 `docs/architecture-audit.md` 并独立提交。

### Wave 1 修复审计暴露的正确性缺陷

- [x] 修复 `MemorySheet.tsx`、`PipDrawer.tsx`、`RuntimesPanel.tsx` 的 `enabled: () => props.open` 为 `enabled: props.open`。
- [x] 修复 `TriggersDialog.tsx` 中 `scheduleAction`、`webhookAction`、`watchAction` 遗漏 `unwrap()` 的问题并移除 `instanceof Response` 补丁。
- [x] 修复 `apps/server/src/models/runtime-gate.ts` 内层模型级 `limits.wait` 丢失 `AbortSignal` 的问题，并补充行为测试。
- [x] 修复 `apps/server/src/agent/pi-bridge.ts` 中 `ActiveRun.startedAt` 语义错误，删除只写不读的 `#livePrev`，复用 `agent/input-entry.ts` 的常量与解析函数。
- [x] 将 `apps/server/src/http/routes.ts` 的 `requiredQueueId` 重构为通用 `positiveIntParam`，修复版本参数报错文案错误。

### Wave 2 删除零调用方路由、别名、薄壳与死导出

- [x] 删除 `apps/server/src/http/routes.ts` 中经核验零调用方的重复别名路由。
- [x] 删除 6 行透传文件 `apps/server/src/orchestration/running-board.ts`，让 `GET /running` 直接调用 `deps.tasks.listActive()`，更新 `orchestration.test.ts` 的断言。
- [x] 删除各服务零调用方同义别名与死导出（`memory`、`pip`、`hooks`、`schedules`、`watches`、`surfaces`、`artifacts`、`runtime/manager`、`browser/service`、`agent/tools`、`models/limits`、`models/runtime`、`runtime/onnx-runtime`、`runtime/staged-swap`、`browser/{identity,urls,viewport}`、`automation/github` 及其模块级 `WeakMap`、`apps/web/src/lib/ws.ts` 的 `addBinaryListener`）。

### Wave 3 收敛核心共享原语

- [x] 在 `apps/server/src/db/index.ts` 新增 `withSavepoint()`（每次调用生成独立 savepoint 名称），替换全部 5 处 `SAVEPOINT pocket_host_tx`。
- [x] 收紧 `packages/shared/src/protocol.ts` 与 `apps/server/src/http/ws.ts` 的事件类型，新增 `broadcastEvent()` 内部加盖 `seq`，消除 8 处手动 `latestSeq()` 与 `as ServerEvent` 强转。
- [x] 删除重复的 `apps/web/src/lib/errors.ts`，统一使用 `@pi-pocket/shared` 的 `describeError`。将 `PipOverview` 收敛到 `@pi-pocket/shared`。
- [x] 抽取唯一 `parseModelSpec`，统一 `rejectSymlinksInTree` 为 `AppError("invalid", ...)` 并消除安装时重复遍历目录树。
- [x] 接入 `idempotency.prune()` 周期清理，修正 `tasks/service.ts` 抛 `AppError`，补齐 `watches`、`background`、`compaction`、`pi-runtime`、`runtime-gate` 的注入时钟漏用处，将硬编码围栏标签替换为 `@pi-pocket/shared` 常量。

### Wave 4 服务端边界解耦与大文件拆分

- [x] 解除 `MessageStore`、`PiBridge`、`PiRuntime` 三向循环与 `attach()` 二阶段初始化（`appendMessage`、`forkSession`、`historyToPiMessages` 迁至 `PiBridge` 并经 `TurnQueue` 暴露，移除 `MessageStore` 对 `SessionsService` 的依赖）。
- [x] 将会话删除审批中止与内存状态清理下沉到 `SessionsService.onBeforeRemove()`（`approvals.abortSession`、`bridge.detachSession`、`piRuntime.dropSession`）。抽离 `http/static.ts`，收敛 `app.ts` 四处临时目录清理，共享 `cli.ts` 的 `RESTART_EXIT_CODE` 并让 `parseCliArgs` 改为抛错。
- [x] 将 `http/routes.ts` 按子域拆分为 `routes/{shared,sessions,workspace,providers,automation,outputs,features}.ts`，通过链式 `.route()` 保持 `ApiRoutes` RPC 类型推断。
- [x] 抽离 `automation/schedule-parser.ts`、`context/compaction-format.ts`、`automation/watch-format.ts`，去重 `context/recall.ts` 与 `pi-runtime.ts` 的召回工具定义，合并 `models/limits.ts` 重复的 reset 时间戳解析，移除 `watches.ts` 中 `#checkLog` 死参数与双重 `target_json` 解析。
- [x] 已完成结构与决策项：`pip` 会话改用 `sessions.pip_user_id`（附部分唯一索引）替代标题前缀匹配；`db/migrations.ts` 按零向后兼容原则整合为单一 `initial-schema` 并为 `artifact_state` 补齐 `artifact_id` 级联删除外键；删除无生产调用方的 `runProcess` 包装函数。
- [x] 已确认保持现状：`OwnerAccessService` 维持本机免登录策略（`/api/*` 与 `/ws` 不校验 `pocket_owner=1` cookie）。
- [ ] 待后续评估：`github.ts` 与 `workspace/git.ts` 是否统一接入 `execution/run-process.ts` 的 `startProcess`。

### Wave 5 前端公共原语与同步收敛

- [x] 抽出统一 `Modal` 与 `AlertBanner` 基础组件，迁移 `TriggersDialog`、`BackgroundJobs`、`RuntimesPanel`、`FolderPicker`、`ArtifactViewer`、`MemorySheet`、`PipDrawer`、`RunningBoard`、`ApprovalCenter` 弹窗并删除 `WorkspaceDrawer.tsx`，统一错误条与 `z-index`。
- [x] 在 `lib/query-keys.ts` 集中管理 query key 与 `LIVE_QUERY_KEYS`，把 18 种 WS 事件分发迁移到 `lib/sync.ts`，补齐重连失效列表，消除 `message.appended` 重复刷新与 `ApprovalCard` 双重渲染。
- [x] 为 `/sessions/:id/file` 与 `/sessions/:id/changes/diff` 补齐 `validateQuery`，清理 `ArtifactViewer` 与 `WorkspacePanel` 的裸 `fetch()` 与重复 `.refetch()`。将 `lib/clock.ts` 改为引用计数按需启停。
- [x] 修复 `TriggersDialog` 与 `BrowserPanel` 中的 `p-1` `<Button>` 覆盖为 `size="icon-sm"`，并统一所改弹窗的关键英文标签为简洁中文。
- [x] 已完成收尾：`BranchPicker`、`BackgroundJobs`、`FolderPicker` 与 `PipDrawer` 兜底标题中文化，并完成 `Composer.tsx` 异步变更收敛到 `createMutation`。

### Wave 6 前端巨型组件拆分与全量验证

- [x] 拆分 `ProvidersDialog.tsx`（877 -> 443 行，抽出 `ProviderUsageTab.tsx`、`CustomProvidersSection.tsx`）、`Composer.tsx`（855 -> 648 行，抽出 `QueueDrawer.tsx` 并将 `stop`/`submit`/`new`/`withdraw`/`saveEdit`/`reorder` 统一收敛到 `createMutation`）、`TriggersDialog.tsx`（665 -> 100 行，抽出 `SchedulesTab.tsx`、`WebhooksTab.tsx`、`WatchesTab.tsx` 并完成中文化）、`WorkspacePanel.tsx`（669 -> 549 行，抽出 `WorktreesTab.tsx`）。
- [x] 拆分 `SurfaceCard.tsx`（490 -> 145 行，抽出 `SurfaceNode.tsx` 递归节点组件），修复并发编辑时 `setLocal({})` 覆盖输入的问题（仅清理已提交且值未变更的键）。
- [x] 运行完整 `pnpm format && pnpm build && pnpm check && pnpm lint && pnpm test`（22 个测试文件、110 条用例）与 `pnpm e2e`（4/4 通过）。提交后执行 `nix build path:.` 完成沙盒回归验证。
